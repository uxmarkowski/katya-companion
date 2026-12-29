class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const SAFE_HEADERS = {
  'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer', 'Cache-Control':'no-store',
  'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};
const json = (body,status=200) => Response.json(body,{status,headers:SAFE_HEADERS});
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{8,120}$/.test(id);
async function readBody(request) {
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw new RequestError(415,'Ожидается JSON.');
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400,'Пустой запрос.');
  const chunks=[]; let bytes=0;
  for (;;) {
    const {value,done}=await reader.read(); if(done) break;
    bytes+=value.length;
    if(bytes>160000){await reader.cancel();throw new RequestError(413,'Сообщение слишком большое.');}
    chunks.push(value);
  }
  const data=new Uint8Array(bytes);let offset=0;
  for(const chunk of chunks){data.set(chunk,offset);offset+=chunk.length;}
  try{return JSON.parse(new TextDecoder().decode(data));}catch{throw new RequestError(400,'Не удалось прочитать сообщение.');}
}
async function ipScope(request,env) {
  // Trust only the header set by Cloudflare's edge, never X-Forwarded-For.
  let ip=request.headers.get('CF-Connecting-IP');
  if(!ip) throw new RequestError(503,'Не удалось определить подключение. Обновите страницу.');
  ip=ip.trim().toLowerCase(); if(ip.startsWith('::ffff:'))ip=ip.slice(7);
  const bytes=new TextEncoder().encode(`katya-ip-v1:${env.IP_HASH_SALT}:${ip}`);
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('');
}
async function lease(db,id) {
  const token=crypto.randomUUID();const now=Date.now();
  const row=await db.prepare(`INSERT INTO katya_sessions(id,lease_token,lease_until,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET lease_token=excluded.lease_token,lease_until=excluded.lease_until
    WHERE katya_sessions.lease_until < ? RETURNING payload`).bind(id,token,now+240000,now,now).first();
  return row ? {token,payload:row.payload} : null;
}
function stateStorage(db,id,lock) {
  return {
    async read(){return lock.payload?JSON.parse(lock.payload):null;},
    async write(state){
      const payload=JSON.stringify(state);
      const result=await db.prepare('UPDATE katya_sessions SET payload=?,updated_at=? WHERE id=? AND lease_token=? AND lease_until>=?').bind(payload,Date.now(),id,lock.token,Date.now()).run();
      if(result.meta.changes!==1)throw new RequestError(409,'Состояние уже обновляется. Повторите отправку.');
      lock.payload=payload;
    },
  };
}
async function reserveRequest(db,scope,env){
  const hour=Math.floor(Date.now()/3600000);const day=Math.floor(Date.now()/86400000);
  const buckets=[[`ip:${scope}:${hour}`,Number(env.MAX_MESSAGES_PER_IP_HOUR||20),(hour+1)*3600000],[`all:${day}`,Number(env.MAX_MESSAGES_PER_DAY||200),(day+1)*86400000]];
  for(const [bucket,max,expiry] of buckets){
    const row=await db.prepare('INSERT INTO katya_rate_limits(bucket,used,expires_at) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET used=used+1 WHERE used<? RETURNING used').bind(bucket,expiry,max).first();
    if(!row)throw new RequestError(429,'Лимит сообщений для публичного теста исчерпан. Попробуйте позже.');
  }
}
export default {
  async fetch(request,env,ctx){
    const url=new URL(request.url);
    try{
      const asset=SITE_ASSETS[url.pathname];
      if(asset && (request.method==='GET'||request.method==='HEAD')){
        const bytes=Uint8Array.from(atob(asset.bytes),x=>x.charCodeAt(0));
        return new Response(request.method==='HEAD'?null:bytes,{headers:{...SAFE_HEADERS,'Content-Type':asset.type}});
      }
      if(!['/api/status','/api/chat','/api/context/reset'].includes(url.pathname))return json({error:'Страница не найдена.'},404);
      if(!env.DB||!env.IP_HASH_SALT)throw new RequestError(503,'Сайт настраивается. Попробуйте чуть позже.');
      if(request.method!=='GET'&&request.method!=='POST')throw new RequestError(405,'Метод не поддерживается.');
      if(request.method==='POST'){
        const origin=request.headers.get('origin');
        if(origin&&origin!==url.origin)throw new RequestError(403,'Запрос с другого сайта отклонён.');
        if(request.headers.get('sec-fetch-site')==='cross-site')throw new RequestError(403,'Запрос с другого сайта отклонён.');
      }
      const scope=await ipScope(request,env);
      const lock=await lease(env.DB,scope);
      if(!lock){
        if(request.method==='GET'&&url.pathname==='/api/status'){
          const row=await env.DB.prepare('SELECT payload FROM katya_sessions WHERE id=?').bind(scope).first();
          if(row?.payload){
            const {engine,model}=createHostedEngine(env,null);engine.state=JSON.parse(row.payload);
            return json({configured:!!env.NANOGPT_API_KEY,model,webSearch:true,life:engine.publicSnapshot(),userContext:userSnapshot(engine.state.userMemory),profileScope:scope});
          }
        }
        throw new RequestError(429,'Катя ещё отвечает. Дождитесь ответа и повторите отправку.');
      }
      try{
        const {engine,queryNano,model}=createHostedEngine(env,stateStorage(env.DB,scope,lock));
        if(request.method==='GET'&&url.pathname==='/api/status')return json({configured:!!env.NANOGPT_API_KEY,model,webSearch:true,...await engine.getSessionStatus(),profileScope:scope});
        if(request.method!=='POST')throw new RequestError(405,'Метод не поддерживается.');
        const body=await readBody(request);
        if(body.contextVersion!==undefined&&(!Number.isInteger(body.contextVersion)||body.contextVersion<0))throw new RequestError(400,'Некорректная версия контекста.');
        if(url.pathname==='/api/context/reset'){
          if(!validId(body.resetId))throw new RequestError(400,'Некорректный идентификатор сброса.');
          return json({...await engine.resetContext(body),profileScope:scope});
        }
        if(!env.NANOGPT_API_KEY)throw new RequestError(503,'Диалог пока не подключён. Попробуйте позже.');
        const messages=validateMessages(body.messages);
        const messageId=body.messageId||crypto.randomUUID();
        if(!validId(messageId))throw new RequestError(400,'Некорректный идентификатор сообщения.');
        await engine.load(Date.now());
        if(!engine.state.inbox.some(m=>m.id===messageId))await reserveRequest(env.DB,scope,env);
        const result=await engine.respond({messageId,text:messages.at(-1).content,contextVersion:body.contextVersion},async(context,canonicalMessages)=>{
          const onlineModel=model.includes(':online')?model:`${model}:online`;
          const {data,message,content}=await queryNano({model:onlineModel,messages:[{role:'system',content:`${SYSTEM}\n\n${context}`},...canonicalMessages],max_tokens:2200,stream:false},AbortSignal.timeout(110000));
          return {content,sources:cleanSources(data,message),model};
        });
        return json({...result,profileScope:scope});
      }finally{
        await env.DB.prepare('UPDATE katya_sessions SET lease_token=NULL,lease_until=0 WHERE id=? AND lease_token=?').bind(scope,lock.token).run();
      }
    }catch(error){
      const timeout=['AbortError','TimeoutError'].includes(error.name);
      const message=timeout?'Ответ задерживается. Повторите отправку.':error instanceof RequestError||error instanceof LifeError?error.message:'Не удалось получить ответ. Попробуйте ещё раз.';
      return json({error:message},timeout?504:error.status||502);
    }
  },
};
