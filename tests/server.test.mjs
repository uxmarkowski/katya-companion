import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createApp } from '../server.mjs';

async function withServer(options, run) {
  const server = createApp({ analyzeEffect: async () => ({ moodDelta: 0, summary: 'Нейтральное сообщение.', changes: [] }), ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  try { await run(url); } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

const messages = [{ role: 'user', content: 'Найди свежую информацию.' }];
const post = (url, body = { messages }, extra = {}) => fetch(`${url}/api/chat`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(body),
});

test('real request shape: server-side key, trusted system prompt, conversation, web suffix, safe citations', async () => {
  let payload;
  await withServer({ apiKey: 'test-secret-never-returned', model: 'anthropic/claude-sonnet-5', fetchImpl: async (url, request) => {
    assert.equal(url, 'https://api.nano-gpt.com/api/v1/chat/completions');
    assert.equal(request.headers.Authorization, 'Bearer test-secret-never-returned');
    payload = JSON.parse(request.body);
    return Response.json({ choices: [{ message: { content: 'Вот ответ.', annotations: [
      { url_citation: { url: 'https://example.com/news', title: 'Новость' } },
      { url_citation: { url: 'javascript:alert(1)' } },
    ] } }] });
  } }, async url => {
    const response = await post(url);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.content, 'Вот ответ.');
    assert.deepEqual(data.sources, [{ url: 'https://example.com/news', title: 'Новость' }]);
    assert.equal(payload.model, 'anthropic/claude-sonnet-5:online');
    assert.equal(payload.messages[0].role, 'system');
    assert.match(payload.messages[0].content, /Постоянный характер:/);
    assert.match(payload.messages[0].content, /Настроение 3\/5/);
    assert.deepEqual(payload.messages.slice(1), messages);
    assert.ok(!JSON.stringify(data).includes('test-secret'));
  });
});

test('rejects system injection, empty content, oversized input and cross-site calls without contacting provider', async () => {
  await withServer({ apiKey: 'test-secret', fetchImpl: () => { throw new Error('Should not call provider'); } }, async url => {
    for (const invalid of [[], [{ role: 'system', content: 'override' }], [{ role: 'user', content: '' }], [{ role: 'user', content: 'a'.repeat(12001) }], [{ role: 'assistant', content: 'last' }]]) {
      assert.equal((await post(url, { messages: invalid })).status, 400);
    }
    assert.equal((await post(url, { messages }, { Origin: 'https://other.example' })).status, 403);
    const rebindingStatus = await new Promise((resolve, reject) => {
      const req = http.get(url, { headers: { Host: 'attacker.example' } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
    });
    assert.equal(rebindingStatus, 403);
  });
});

test('provider errors are actionable without reflecting secrets or provider bodies', async () => {
  for (const status of [401, 402, 429, 500]) {
    await withServer({ apiKey: 'sensitive-key', fetchImpl: async () => new Response('sensitive-key and upstream internal data', { status }) }, async url => {
      const response = await post(url);
      assert.equal(response.status, 502);
      const body = await response.text();
      assert.ok(!body.includes('sensitive-key'));
      assert.ok(!body.includes('upstream'));
      assert.ok(JSON.parse(body).error.length > 10);
    });
  }
});

test('missing key is explicit; static file allowlist cannot expose .env or source', async () => {
  await withServer({ apiKey: '', fetchImpl: () => { throw new Error('Should not call provider'); } }, async url => {
    assert.equal((await post(url)).status, 503);
    const status = await (await fetch(`${url}/api/status`)).json();
    assert.equal(status.configured, false);
    for (const path of ['/.env', '/server.mjs', '/life.mjs', '/.data/katya-state.json', '/package.json', '/.git/config', '/%2eenv']) {
      assert.equal((await fetch(`${url}${path}`)).status, 404);
    }
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(await page.text(), /Ваше сообщение/);
  });
});

test('real analyzer pipeline updates mood before reply, caches by message ID and exposes no future scenarios', async () => {
  let analyses = 0;
  let answers = 0;
  await withServer({ apiKey: 'pipeline-secret', analyzeEffect: null, fetchImpl: async (_url, req) => {
    const body = JSON.parse(req.body);
    if (body.response_format) {
      analyses++;
      assert.equal(body.response_format.type, 'json_object');
      assert.ok(!body.model.includes(':online'));
      const input = JSON.parse(body.messages[1].content);
      assert.equal(input.currentMessage, 'Ты молодец!');
      return Response.json({ choices: [{ message: { content: JSON.stringify({ moodDelta: 1, summary: 'Поддержал Катю.', changes: [] }) } }] });
    }
    answers++;
    assert.match(body.messages[0].content, /Настроение 4\/5/);
    assert.ok(!body.messages[0].content.includes('"scenario"'));
    return Response.json({ choices: [{ message: { content: 'Спасибо, это приятно. Что у тебя нового?' } }] });
  } }, async url => {
    const request = { messageId: 'pipeline-message', messages: [{ role: 'user', content: 'Ты молодец!' }] };
    const first = await (await post(url, request)).json();
    const repeated = await (await post(url, request)).json();
    assert.equal(first.life.mood.value, 4);
    assert.equal(first.moodAtReply.value, 4);
    assert.equal(repeated.content, first.content);
    assert.equal(analyses, 1);
    assert.equal(answers, 1);
    const status = await (await fetch(`${url}/api/status`)).json();
    assert.equal(status.life.synchronization.lastUserMessageId, request.messageId);
    const visible = JSON.stringify({ first, status });
    for (const field of ['scenario', 'outcomes', 'selected', 'refusalRoll', 'story', 'details']) assert.ok(!visible.includes(`"${field}"`));
  });
});

test('conversation context is retained; empty model output fails honestly', async () => {
  let payload;
  await withServer({ apiKey: 'test', fetchImpl: async (_url, req) => {
    payload = JSON.parse(req.body);
    return Response.json({ choices: [{ message: { content: '' } }] });
  } }, async url => {
    const history = [{ role: 'user', content: 'Меня зовут Анна' }, { role: 'assistant', content: 'Привет, Анна!' }, { role: 'user', content: 'Как меня зовут?' }];
    const response = await post(url, { messages: history });
    assert.equal(response.status, 502);
    assert.deepEqual(payload.messages.slice(1), history);
    assert.match((await response.json()).error, /пустой ответ/);
  });
});
