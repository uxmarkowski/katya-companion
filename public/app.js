import { katya } from '/persona.js';

const $ = selector => document.querySelector(selector);
const main = $('#main');
const form = $('#chat-form');
const input = $('#message-input');
const send = $('#send-button');
const messagesEl = $('#messages');
const panel = $('#panel');
const STORE = 'your-ai-conversations-v1';
const PREFS = 'your-ai-preferences-v1';
let chats = [];
let preferences = { saveHistory: true };
let current = { id: crypto.randomUUID(), messages: [], updatedAt: Date.now() };
let busy = false;
let failed = false;
let connection = { configured: false, model: '' };
let toastTimer;

try {
  const savedPrefs = JSON.parse(localStorage.getItem(PREFS) || '{}');
  if (typeof savedPrefs.saveHistory === 'boolean') preferences.saveHistory = savedPrefs.saveHistory;
  const saved = JSON.parse(localStorage.getItem(STORE) || '[]');
  if (preferences.saveHistory && Array.isArray(saved)) {
    chats = saved.filter(c => typeof c?.id === 'string' && Array.isArray(c.messages) && c.messages.length <= 40 &&
      Number.isFinite(c.updatedAt) && c.messages.every(m => m && ['user', 'assistant'].includes(m.role) &&
        typeof m.content === 'string' && m.content.length <= 12000)).slice(0, 30);
  }
} catch { /* The chat remains usable when browser storage is unavailable. */ }

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function notify(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4500);
}

function safeURL(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url : null;
  } catch { return null; }
}

function link(title, href) {
  const url = safeURL(href);
  if (!url) return document.createTextNode(title);
  const el = node('a', '', title);
  el.href = url.href;
  el.target = '_blank';
  el.rel = 'noopener noreferrer';
  return el;
}

// Render a small Markdown subset through DOM nodes. Model HTML is always plain text.
function inlineMarkdown(text, parent) {
  const pattern = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*|`([^`\n]+)`|(https?:\/\/[^\s<>]+)/g;
  let previous = 0;
  for (const match of text.matchAll(pattern)) {
    parent.append(document.createTextNode(text.slice(previous, match.index)));
    if (match[1]) parent.append(link(match[1], match[2]));
    else if (match[3]) parent.append(node('strong', '', match[3]));
    else if (match[4]) parent.append(node('code', '', match[4]));
    else {
      const clean = match[5].replace(/[.,;!?]+$/, '');
      parent.append(link(clean, clean), document.createTextNode(match[5].slice(clean.length)));
    }
    previous = match.index + match[0].length;
  }
  parent.append(document.createTextNode(text.slice(previous)));
}

function renderMarkdown(text, parent) {
  const blocks = text.split(/(```[^\n]*\n[\s\S]*?```)/g);
  for (const block of blocks) {
    if (block.startsWith('```')) {
      const pre = node('pre');
      pre.append(node('code', '', block.replace(/^```[^\n]*\n/, '').replace(/```$/, '')));
      parent.append(pre);
    } else inlineMarkdown(block.replace(/^#{1,4} +(.+)$/gm, '**$1**'), parent);
  }
}

function appendMessage(message) {
  const article = node('article', `message ${message.role}`);
  const label = node('div', 'message-label');
  if (message.role === 'assistant') label.append(icon('spark'));
  label.append(document.createTextNode(message.role === 'user' ? 'Вы' : 'Катя'));
  const content = node('div', 'message-content');
  if (message.role === 'assistant') renderMarkdown(message.content, content);
  else content.textContent = message.content;
  article.append(label, content);
  if (Array.isArray(message.sources) && message.sources.length) {
    const sources = node('div', 'sources');
    for (const source of message.sources.slice(0, 12)) {
      if (typeof source?.url !== 'string' || !safeURL(source.url)) continue;
      sources.append(link(source.title || new URL(source.url).hostname, source.url));
    }
    if (sources.childElementCount) article.append(sources);
  }
  messagesEl.append(article);
}

function scrollToEnd() { messagesEl.scrollTop = messagesEl.scrollHeight; }

function renderConversation() {
  const active = current.messages.length > 0;
  main.classList.toggle('chat-mode', active);
  $('#conversation').hidden = !active;
  messagesEl.replaceChildren();
  for (const message of current.messages) appendMessage(message);
  $('#retry').hidden = !failed;
  $('#suggestions').hidden = active;
  scrollToEnd();
}

function saveHistory() {
  if (!preferences.saveHistory || !current.messages.some(m => m.role === 'assistant')) return;
  const snapshot = {
    id: current.id,
    updatedAt: Date.now(),
    messages: structuredClone(current.messages),
  };
  chats = [snapshot, ...chats.filter(c => c.id !== current.id)].slice(0, 30);
  try { localStorage.setItem(STORE, JSON.stringify(chats)); }
  catch { notify('История не сохранилась: в браузере недостаточно места.'); }
}

function updateInput() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 135)}px`;
  send.disabled = busy || !connection.configured || !input.value.trim();
}

function updatePresence() {
  const presence = $('#presence');
  presence.classList.toggle('busy', busy);
  presence.classList.toggle('error', !connection.configured);
  $('#presence-text').textContent = busy ? 'Думаю над ответом…' : connection.configured ? 'Онлайн · Готова помочь' : 'Нужно подключить NanoGPT';
  send.setAttribute('aria-label', busy ? 'Ожидаем ответ' : 'Отправить сообщение');
  $('#new-chat').disabled = busy;
  updateInput();
}

function appendThinking() {
  const el = node('div', 'message assistant');
  el.id = 'thinking';
  el.setAttribute('aria-label', 'Помощница готовит ответ');
  const label = node('div', 'message-label', 'Катя');
  const dots = node('div', 'typing');
  dots.append(node('span'), node('span'), node('span'));
  el.append(label, dots, node('p', 'typing-label', 'Проверяю детали. Если нужно — загляну в интернет.'));
  messagesEl.append(el);
  scrollToEnd();
}

async function requestAnswer() {
  if (busy) return;
  busy = true;
  failed = false;
  $('#retry').hidden = true;
  messagesEl.querySelectorAll('.message.error').forEach(el => el.remove());
  updatePresence();
  appendThinking();
  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: current.messages.slice(-39).map(({ role, content }) => ({ role, content })) }),
      signal: AbortSignal.timeout(115000),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Не удалось получить ответ.');
    if (typeof result.content !== 'string' || !result.content.trim()) throw new Error('Получен пустой ответ. Повторите запрос.');
    const answer = { role: 'assistant', content: result.content, sources: result.sources || [] };
    current.messages.push(answer);
    // Keep requests and saved conversations within the local prototype's limits.
    if (current.messages.length > 38) current.messages = current.messages.slice(-38);
    saveHistory();
    $('#thinking')?.remove();
    appendMessage(answer);
  } catch (error) {
    $('#thinking')?.remove();
    const article = node('article', 'message error');
    const text = error.name === 'TimeoutError' ? 'Ответ задерживается. Попробуйте ещё раз.' :
      error instanceof TypeError ? 'Не удалось связаться с сервером. Проверьте, что он запущен, и повторите.' : error.message;
    article.append(node('div', 'message-content', text));
    messagesEl.append(article);
    failed = true;
    $('#retry').hidden = false;
  } finally {
    busy = false;
    updatePresence();
    scrollToEnd();
  }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text || busy) return;
  if (!connection.configured) { notify('Подключите NanoGPT в локальном файле .env.'); return; }
  if (failed && current.messages.at(-1)?.role === 'user') current.messages.pop();
  failed = false;
  current.messages.push({ role: 'user', content: text });
  input.value = '';
  renderConversation();
  updateInput();
  void requestAnswer();
});

input.addEventListener('input', updateInput);
input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && window.innerWidth > 620) {
    event.preventDefault();
    if (!send.disabled) form.requestSubmit();
  }
});
$('#retry').addEventListener('click', () => { if (!busy && failed) void requestAnswer(); });

function newChat() {
  if (busy) { notify('Дождитесь ответа — затем начнём новый разговор.'); return; }
  current = { id: crypto.randomUUID(), messages: [], updatedAt: Date.now() };
  failed = false;
  input.value = '';
  renderConversation();
  updateInput();
  if (panel.open) panel.close();
  input.focus();
}
$('#new-chat').addEventListener('click', newChat);
$('.brand').addEventListener('click', event => { event.preventDefault(); newChat(); });

document.querySelectorAll('[data-prompt]').forEach(button => {
  button.addEventListener('click', () => { input.value = button.dataset.prompt; updateInput(); input.focus(); });
});

function listPanel(items, numbered = false) {
  const list = node('ol', 'panel-list');
  items.forEach(([title, description], index) => {
    const li = node('li');
    if (numbered) li.append(node('span', 'step-number', `0${index + 1}`));
    li.append(node('h3', '', title), node('p', '', description));
    list.append(li);
  });
  return list;
}

function openPanel(type) {
  const content = $('#panel-content');
  content.replaceChildren();
  const titles = { how: 'Всё начинается с вопроса', features: 'Чем я могу помочь', characters: 'Катя и её близкие', history: 'Наши разговоры', settings: 'Ваше пространство', profile: 'Рада, что вы здесь', menu: 'Куда заглянем?' };
  $('#panel-title').textContent = titles[type] || 'Катя';

  if (type === 'how') {
    content.append(listPanel([
      ['Напишите, что вас волнует', 'Задайте вопрос, поделитесь идеей или попросите помочь с задачей. Можно начать с подсказки под персонажем.'],
      ['Разберёмся вместе', 'Я учту контекст разговора. Когда нужны свежие факты, могу искать в интернете и добавлять ссылки на источники.'],
      ['Продолжите в своём темпе', 'Уточняйте, спорьте, задавайте новые вопросы. Разговоры сохраняются в этом браузере, если история включена.'],
    ], true));
    const button = node('button', 'panel-primary', 'Давай попробуем');
    button.addEventListener('click', () => { panel.close(); input.focus(); });
    content.append(button);
  } else if (type === 'features') {
    content.append(listPanel([
      ['Искать и сравнивать', 'Найти свежую информацию, сопоставить варианты и собрать ответ со ссылками на источники.'],
      ['Объяснять простыми словами', 'Разобрать сложную тему, привести пример и ответить на уточнения.'],
      ['Придумывать и писать', 'Обсудить идею, составить план, отредактировать текст или помочь сформулировать мысль.'],
      ['Помнить нить разговора', 'Учитывать последние сообщения в текущем чате. История остаётся в вашем браузере; сообщения для ответа обрабатываются NanoGPT.'],
    ]));
    content.append(node('p', 'panel-note', 'В этом прототипе доступны диалог и веб-поиск. Действия в других приложениях пока не подключены.'));
  } else if (type === 'characters') {
    const card = node('div', 'character-preview');
    const img = document.createElement('img');
    img.src = '/assets/character.png'; img.alt = katya.name;
    const description = node('div');
    description.append(node('strong', '', katya.name), node('p', '', `${katya.age} лет · ${katya.occupation}`), node('span', 'selected-tag', '● Сейчас с вами'));
    card.append(img, description);
    content.append(card, node('p', 'character-bio', katya.bio));
    content.append(node('h3', 'circle-title', 'Люди, которые рядом'));
    content.append(listPanel(katya.circle.map(person => [
      `${person.name}, ${person.age} · ${person.role.toLowerCase()}`,
      person.bio,
    ])));
  } else if (type === 'history') {
    content.append(node('p', '', preferences.saveHistory ? 'Разговоры хранятся только в этом браузере.' : 'Сохранение истории выключено в настройках.'));
    const fresh = node('button', 'panel-primary', '+ Новый разговор');
    fresh.addEventListener('click', newChat);
    content.append(fresh);
    if (!chats.length) content.append(node('p', '', 'Здесь появится ваш первый разговор после ответа помощницы.'));
    const list = node('div', 'history-list');
    for (const chat of chats) {
      const row = node('div', 'history-row');
      const button = node('button', 'history-item');
      const body = node('div', 'history-item-main');
      body.append(node('strong', '', chat.messages.find(m => m.role === 'user')?.content.slice(0, 90) || 'Разговор'));
      const time = node('time', '', new Date(chat.updatedAt).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }));
      time.dateTime = new Date(chat.updatedAt).toISOString();
      body.append(time); button.append(body, node('span', '', '↗'));
      button.addEventListener('click', () => {
        if (busy) { notify('Дождитесь завершения ответа.'); return; }
        current = structuredClone(chat); failed = false; input.value = '';
        renderConversation(); updateInput(); panel.close(); input.focus();
      });
      const remove = node('button', 'history-delete', '×');
      remove.setAttribute('aria-label', 'Удалить разговор');
      remove.addEventListener('click', () => {
        chats = chats.filter(c => c.id !== chat.id);
        try { localStorage.setItem(STORE, JSON.stringify(chats)); } catch { /* Storage may be disabled. */ }
        openPanel('history');
      });
      row.append(button, remove); list.append(row);
    }
    content.append(list);
  } else if (type === 'settings') {
    const row = node('label', 'setting-row');
    const text = node('span');
    text.append(node('strong', '', 'Сохранять историю'), node('small', '', 'Только в этом браузере, до 30 разговоров.'));
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = preferences.saveHistory;
    checkbox.addEventListener('change', () => {
      preferences.saveHistory = checkbox.checked;
      try {
        localStorage.setItem(PREFS, JSON.stringify(preferences));
        if (!preferences.saveHistory) { chats = []; localStorage.removeItem(STORE); }
        else saveHistory();
      } catch { notify('Браузер не разрешает сохранить настройку.'); }
      notify(preferences.saveHistory ? 'История включена.' : 'История выключена. Сохранённые разговоры удалены.');
    });
    row.append(text, checkbox); content.append(row);
    const modelRow = node('div', 'setting-row');
    const model = node('span');
    model.append(node('strong', '', 'Модель'), node('small', '', connection.model || 'Не подключена'));
    modelRow.append(model, node('span', 'connection', connection.configured ? '● Подключена' : 'Не подключена'));
    content.append(modelRow, node('p', '', 'Поиск в интернете доступен помощнице автоматически, когда нужен для ответа. Стоимость ответов и поиска списывается с баланса NanoGPT.'));
  } else if (type === 'profile') {
    content.append(node('p', '', 'Это ваше личное пространство для разговоров, идей и вопросов. Для локального теста регистрация не нужна.'));
    content.append(node('p', '', 'История сохраняется на этом устройстве. При отправке сообщения текущий контекст передаётся NanoGPT для подготовки ответа.'));
    const button = node('button', 'panel-primary', 'Мои разговоры');
    button.addEventListener('click', () => openPanel('history')); content.append(button);
  } else if (type === 'menu') {
    const links = node('div', 'mobile-links');
    for (const [label, target] of [['Как это работает', 'how'], ['Возможности', 'features'], ['Персонажи', 'characters'], ['История', 'history'], ['Настройки', 'settings']]) {
      const button = node('button', '', label); button.addEventListener('click', () => openPanel(target)); links.append(button);
    }
    content.append(links);
  }
  if (!panel.open) panel.showModal();
}

document.querySelectorAll('[data-panel]').forEach(button => button.addEventListener('click', () => openPanel(button.dataset.panel)));
$('#close-panel').addEventListener('click', () => panel.close());
panel.addEventListener('click', event => {
  const rect = panel.getBoundingClientRect();
  if (event.target === panel && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) panel.close();
});

async function checkConnection() {
  try {
    const response = await fetch('/api/status');
    if (!response.ok) throw new Error();
    connection = await response.json();
    $('#composer-caption').textContent = connection.configured ? 'Ответы с источниками. Решения — за тобой.' : 'Для ответов нужен ключ NanoGPT в локальном .env.';
  } catch {
    connection = { configured: false, model: '' };
    $('#composer-caption').textContent = 'Сервер недоступен. Запустите прототип и обновите страницу.';
  }
  updatePresence();
}

updateInput();
void checkConnection();
