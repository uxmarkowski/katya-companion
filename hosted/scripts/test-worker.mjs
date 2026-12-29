import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

const database = new DatabaseSync(':memory:');
database.exec(await readFile(new URL('../drizzle/0000_katya_state.sql',import.meta.url),'utf8'));
const DB={prepare(sql){return {bind(...values){return {async first(){return database.prepare(sql).get(...values)||null;},async run(){return {meta:{changes:Number(database.prepare(sql).run(...values).changes)}};}};}};}};
const source=await readFile(new URL('../dist/server/index.js',import.meta.url),'utf8');
const worker=(await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)).default;
const env={DB,IP_HASH_SALT:'local-test-salt',NANOGPT_API_KEY:'fake-not-a-real-key',MAX_MESSAGES_PER_IP_HOUR:'2',MAX_MESSAGES_PER_DAY:'10'};
const request=(path,body,ip='203.0.113.1')=>new Request(`https://test.example${path}`,{method:body?'POST':'GET',headers:{'CF-Connecting-IP':ip,...body?{'Content-Type':'application/json','Origin':'https://test.example'}:{}},...body?{body:JSON.stringify(body)}:{}});
const invoke=async(path,body,ip)=>{const response=await worker.fetch(request(path,body,ip),env,{});return {status:response.status,body:await response.json()};};
const originalFetch=globalThis.fetch;let calls=0;
globalThis.fetch=async(url,options)=>{
  assert.equal(url,'https://api.nano-gpt.com/api/v1/chat/completions');calls++;
  const body=JSON.parse(options.body);let content;
  if(body.messages[0].content.startsWith('Ты отдельно извлекаешь'))content=JSON.stringify({upsert:[],forget:[],question:''});
  else if(body.response_format)content=JSON.stringify({moodDelta:0,summary:'Обычное сообщение.',changes:[]});
  else content='Привет!';
  return Response.json({choices:[{message:{content}}]});
};
try{
  const page=await worker.fetch(request('/'),env,{});assert.equal(page.status,200);assert.match(await page.text(),/Катя/);
  const image=await worker.fetch(request('/assets/katya-transparent.png'),env,{});assert.equal(image.status,200);assert.equal(image.headers.get('Content-Type'),'image/png');assert.ok((await image.arrayBuffer()).byteLength>100000);
  const initial=await invoke('/api/status');assert.equal(initial.status,200);assert.equal(initial.body.userContext.factCount,0);assert.equal(initial.body.life.plans.today.items.length,24);
  const first=await invoke('/api/chat',{messageId:'hosted-smoke-one',contextVersion:0,messages:[{role:'user',content:'Привет'}]});assert.equal(first.status,200);assert.match(first.body.content,/Привет/);assert.equal(calls,3);
  const cached=await invoke('/api/chat',{messageId:'hosted-smoke-one',contextVersion:0,messages:[{role:'user',content:'Привет'}]});assert.equal(cached.status,200);assert.equal(calls,3);
  const second=await invoke('/api/chat',{messageId:'hosted-smoke-two',contextVersion:0,messages:[{role:'user',content:'Привет ещё раз'}]});assert.equal(second.status,200);
  const limited=await invoke('/api/chat',{messageId:'hosted-smoke-three',contextVersion:0,messages:[{role:'user',content:'Привет'}]});assert.equal(limited.status,429);
  const another=await invoke('/api/status',null,'203.0.113.2');assert.notEqual(another.body.profileScope,initial.body.profileScope);assert.equal(another.body.userContext.factCount,0);
  const reset=await invoke('/api/context/reset',{resetId:'hosted-reset-test',contextVersion:0});assert.equal(reset.body.userContext.version,1);
  const otherAgain=await invoke('/api/status',null,'203.0.113.2');assert.equal(otherAgain.body.userContext.version,0);
  for(const path of ['/.env','/core/nano.js','/.data/katya-state.json'])assert.equal((await worker.fetch(request(path),env,{})).status,404);
  const serialized=JSON.stringify(first.body);for(const field of ['scenario','outcomes','refusalRoll'])assert.ok(!serialized.includes(`"${field}"`));
  const badOrigin=new Request('https://test.example/api/context/reset',{method:'POST',headers:{'Content-Type':'application/json','Origin':'https://other.example','CF-Connecting-IP':'203.0.113.1'},body:'{}'});assert.equal((await worker.fetch(badOrigin,env,{})).status,403);
  console.log('Hosted Worker checks passed: UI, transparent PNG, D1 persistence, IP isolation, API pipeline, cached retries, rate limits, reset and private routes.');
}finally{globalThis.fetch=originalFetch;database.close();}
