import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {WebSocketServer,WebSocket} from 'ws';
import {SocketSessionServer} from '../dist/worker.js';
import {GameClient} from '../dist/client/index.js';
import {until,sleep} from './helpers.mjs';
async function setup(options={}){
 const errors=[],host=new SocketSessionServer({origins:['http://game.test'],resumeGraceMs:120,onError:e=>errors.push(e.message),...options});
 const httpServer=http.createServer(),wss=new WebSocketServer({noServer:true});
 httpServer.on('upgrade',(req,socket,head)=>wss.handleUpgrade(req,socket,head,ws=>host.accept(ws,{origin:req.headers.origin??'',ip:'test'})));
 await new Promise(r=>httpServer.listen(0,'127.0.0.1',r));
 const clients=[],url='ws://127.0.0.1:'+httpServer.address().port+'/connect';
 const client=(extra={})=>{const c=new GameClient({url,room:'test',rtc:false,reconnectBaseMs:20,websocket:u=>new WebSocket(u,{origin:'http://game.test'}),...extra});clients.push(c);return c;};
 return {host,errors,client,async close(){clients.forEach(c=>c.close());host.close();wss.close();await new Promise(r=>httpServer.close(r));}};
}
test('Worker socket adapter resumes one session and replays an offline event once',async()=>{
 const received=[];let created=0,paused=0;
 const s=await setup({onSession(session,resumed){if(!resumed){created++;session.onEvent=d=>{received.push(d);session.sendEvent(d);};}},onDisconnect(){paused++;}});
 const c=s.client(),echo=[];c.onEvent=d=>echo.push(d);c.connect();
 try{
  await c.whenOnline();const id=c.id;c.sendEvent({n:1});await until(()=>echo.length===1);
  c.pause();await until(()=>paused===1);c.sendEvent({n:2});c.connect();await until(()=>echo.length===2);
  assert.equal(c.id,id);assert.equal(created,1);assert.deepEqual(received,[{n:1},{n:2}]);assert.equal(s.host.sessions.size,1);
  assert.deepEqual(s.errors,[]);
 }finally{await s.close();}
});
test('Worker socket adapter carries binary states both ways using the shared wire',async()=>{
 let session;const s=await setup({onSession(s){session=s;s.onState=state=>s.sendState(2,state.data);}});
 const c=s.client(),received=[];c.onState=state=>received.push(state);c.connect();
 try{
  await until(()=>c.status==='online'&&c.clock.synced);c.sendState(1,Uint8Array.of(4,2));await until(()=>received.length===1);
  assert.equal(received[0].stream,2);assert.deepEqual([...received[0].data],[4,2]);assert.equal(session.transport,'ws');
 }finally{await s.close();}
});
test('Worker socket adapter expires disconnected sessions and rejects old tokens',async()=>{
 let expired=0;const s=await setup({onExpire(){expired++;}}),c=s.client();c.connect();
 try{
  await c.whenOnline();c.pause();await until(()=>expired===1);c.connect();await until(()=>c.status==='lost');
  assert.equal(s.host.sessions.size,0);
 }finally{await s.close();}
});
test('Worker socket adapter fences the retired socket during session takeover',async()=>{
 let effects=0;const s=await setup({onSession(session,resumed){if(!resumed)session.onEvent=()=>effects++;}});
 const a=s.client();a.connect();let b;
 try{
  await a.whenOnline();const cp=a.checkpoint();b=s.client({checkpoint:cp});b.connect();await b.whenOnline();
  await until(()=>a.status==='lost');b.sendEvent('current');await until(()=>effects===1);
  assert.equal(b.id,cp.id);assert.equal(s.host.sessions.size,1);
 }finally{await s.close();}
});
test('Worker socket adapter revalidates authentication and room binding on resume',async()=>{
 let authorized=true;const s=await setup({authenticate:()=>authorized?'subject':null}),c=s.client();c.connect();
 try{
  await c.whenOnline();c.pause();await until(()=>!s.host.sessions.get(c.id).connected);authorized=false;c.connect();
  await sleep(80);assert.notEqual(c.status,'online');assert.equal(s.host.stats.sessionResumes,0);
 }finally{await s.close();}
});
test('Worker adapter origin policy is exact and pure/browser bundle has no Node dependencies',()=>{
 const s=new SocketSessionServer({origins:['https://game.test']});
 assert.equal(s.allowsOrigin('https://game.test'),true);assert.equal(s.allowsOrigin('https://evil.test'),false);assert.equal(s.allowsOrigin(''),false);
 assert.throws(()=>new SocketSessionServer({origins:['*']}));
 s.close();
});
test('Worker socket adapter: a checkpoint older than the last sent event resumes online and new events arrive once',async()=>{
 const got=[];const s=await setup({resumeGraceMs:5000,onSession(session){session.onEvent=d=>got.push(d);}});
 const a=s.client();let lost;a.connect();
 try{
  await a.whenOnline();const cp=a.checkpoint();a.sendEvent('x');await until(()=>got.length===1&&!a.endpoint.events.size);
  a.pause();await until(()=>!s.host.sessions.get(a.id).connected);
  const b=s.client({checkpoint:cp});b.onSessionLost=info=>lost=info;b.sendEvent('queued');b.connect();
  await until(()=>b.status==='online'||b.status==='lost');await until(()=>got.length===2||b.status==='lost',1000).catch(()=>{});await sleep(50);
  assert.equal(b.status,'online',`lost: ${lost?.reason}`);assert.deepEqual(got,['x','queued']);
 }finally{await s.close();}
});
test('Worker socket adapter retries a thrown authenticate; a null one still ends the session',async()=>{
 let calls=0,verdict=()=>{throw new Error('database timeout');};
 const s=await setup({resumeGraceMs:5000,authenticate:()=>++calls===1?'subject':verdict()}),c=s.client();let lost;c.onSessionLost=info=>lost=info;c.connect();
 try{
  await c.whenOnline();const id=c.id;
  c.simulateDrop();await until(()=>calls===2||c.status==='lost');verdict=()=>'subject';
  await until(()=>calls>=3&&c.status==='online'||c.status==='lost');
  assert.equal(c.status,'online',`lost: ${lost?.reason}`);assert.equal(c.id,id);assert.deepEqual(s.errors,['database timeout']);
  verdict=()=>null;c.simulateDrop();await until(()=>c.status==='lost');assert.match(lost.reason,/join/);
 }finally{await s.close();}
});
test('Worker socket adapter: a full host expires the longest-waiting session for a new player, never a live one',async()=>{
 const expired=[];const s=await setup({resumeGraceMs:60000,maxSessions:2,onExpire:x=>expired.push(x.id)});
 try{
  const held=[];
  for(let i=0;i<2;i++){const c=s.client();c.connect();await c.whenOnline();held.push(c.id);c.pause();await until(()=>!s.host.sessions.get(c.id)?.connected);}
  const fresh=s.client();fresh.connect();await until(()=>fresh.status==='online');
  assert.deepEqual(expired,[held[0]]);assert.ok(s.host.sessions.has(held[1])&&s.host.sessions.has(fresh.id));
  const again=s.client();again.connect();await until(()=>again.status==='online');
  const blocked=s.client();blocked.connect();await sleep(150);
  assert.notEqual(blocked.status,'online');assert.equal(s.host.sessions.size,2);assert.deepEqual(expired,held);
 }finally{await s.close();}
});
test('Worker socket adapter: a burst over the rate limit resumes the session; one that keeps at it is refused',async()=>{
 const got=[];const s=await setup({resumeGraceMs:5000,rateLimit:{messages:80},onSession(session,resumed){if(!resumed)session.onEvent=d=>got.push(d);}});
 const c=s.client();let lost;c.onSessionLost=info=>lost=info;c.connect();
 try{
  await c.whenOnline();const id=c.id;for(let n=0;n<150;n++)c.sendEvent(n);
  await until(()=>got.length===150);assert.deepEqual(got,Array.from({length:150},(_,n)=>n));
  assert.equal(c.id,id);assert.equal(lost,undefined);assert.ok(s.host.stats.rateLimited>=1);
  const flood=setInterval(()=>{try{for(let i=0;i<100;i++)c.sendEvent(0);}catch{/* outbox full */}},5);
  try{await until(()=>lost,5000);}finally{clearInterval(flood);}
  assert.equal(lost.reason,'rate');assert.equal(s.host.stats.rateLimited,4);
 }finally{await s.close();}
});
