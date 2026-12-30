// Twinwire from this repository's dist, with its defaults (docs/API.md). Variants: rtc (WebRTC datagrams for states, the
// setup its README describes), ws (no node-datachannel: WebSocket only), ws-flush (ws, plus session.flush() after each
// snapshot, which docs/API.md offers to games that don't want to wait for the 60 Hz pump).
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {packSnapshot,packInput} from '../game.mjs';
const root=process.env.TWINWIRE_SDK_ROOT?path.resolve(process.env.TWINWIRE_SDK_ROOT):fileURLToPath(new URL('../../../',import.meta.url));
const load=file=>import(pathToFileURL(path.join(root,file)));

export async function serve({variant,host,port,clients},on){
 const {createGameServer,createNativeRtcFactory}=await load('dist/server/index.js');
 const rtc=variant==='rtc'?await createNativeRtcFactory({port:port+1}):undefined;
 // maxPerIp (32) only rises for the 50-client run, where every client shares one address.
 const server=await createGameServer({host,port,rtc,origins:[],allowMissingOrigin:true,maxPerIp:Math.max(32,clients),
  onError:e=>on.error(e.message),
  onSession(s,resumed){on.player(s.id,resumed);s.onState=m=>on.input(m.data);s.onEvent=e=>on.event(e.n);}});
 await server.listen();
 return {
  snapshot(tick,floats){const bytes=packSnapshot(tick,floats);for(const s of server.sessions.values()){if(!s.connected)continue;s.sendState(0,bytes);if(variant==='ws-flush')s.flush();}},
  event(n){for(const s of server.sessions.values())s.sendEvent({n});},
 };
}
export async function join({variant,host,port},on){
 const {GameClient}=await load('dist/client/index.js');
 if(variant==='rtc'){
  // The browser's RTCPeerConnection, from the same package the server uses.
  const file=createRequire(path.join(root,'package.json')).resolve('node-datachannel/polyfill').replace('/cjs/','/esm/').replace(/\.cjs$/,'.mjs');
  globalThis.RTCPeerConnection??=(await import(pathToFileURL(file))).RTCPeerConnection;
 }
 const c=new GameClient({url:`ws://${host}:${port}/connect`,room:'game',rtc:variant==='rtc'?{}:false});
 c.onSession=({id,resumed})=>on.identity(id,resumed);c.onStatus=s=>on.status(s);c.onTransport=t=>on.status('via '+t);
 c.onSessionLost=({reason})=>on.status('lost: '+reason);c.onError=e=>on.error(e.message);
 c.onState=s=>on.snapshot(s.data);c.onEvent=e=>on.event(e.n);
 c.connect();await c.whenOnline();
 for(let i=0;variant==='rtc'&&c.transport!=='rtc';i++){if(i>200)throw new Error('WebRTC never proved itself');await new Promise(r=>setTimeout(r,50));}
 return {input:seq=>c.sendState(0,packInput(seq)),event:n=>c.sendEvent({n}),via:()=>c.transport};
}
