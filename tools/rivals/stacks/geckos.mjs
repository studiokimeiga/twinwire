// geckos.io with its defaults (https://github.com/geckosio/geckos.io#readme): unordered, no retransmits,
// autoManageBuffering on, one UDP port. Snapshots and inputs are raw messages; events use {reliable:true}, which sends
// each message 10 times, 150 ms apart, and drops the copies on arrival. It has no session resume: after a lost
// connection an application can only open a new channel, which is what join() does here.
import {packSnapshot,packInput} from '../game.mjs';

export async function serve({port},on){
 const {default:geckos}=await import('@geckos.io/server');
 const io=geckos();
 io.onConnection(channel=>{
  channel.join('game');on.player(channel.id,false);
  channel.onRaw(data=>on.input(data));channel.on('event',e=>on.event(e.n));
 });
 io.listen(port);
 return {
  // Its raw messages want an ArrayBuffer or a view; a Node Buffer is a view.
  snapshot(tick,floats){io.raw.room('game').emit(packSnapshot(tick,floats).buffer);},
  event(n){io.room('game').emit('event',{n},{reliable:true});},
 };
}
export async function join({host,port},on){
 // geckos.io documents browser clients only; this is the WebRTC polyfill of the package its server depends on.
 const rtc=await import('node-datachannel/polyfill');
 globalThis.RTCPeerConnection??=rtc.RTCPeerConnection;globalThis.RTCSessionDescription??=rtc.RTCSessionDescription;
 const {default:geckos}=await import('@geckos.io/client');
 let channel;
 const open=()=>new Promise((resolve,reject)=>{
  const c=geckos({url:`http://${host}`,port});
  c.onConnect(error=>{
   if(error)return reject(new Error(error.message));
   channel=c;on.identity(c.id,false);on.status('online');
   c.onRaw(data=>on.snapshot(data));c.on('event',e=>on.event(e.n));
   c.onDisconnect(()=>{on.status('disconnected');retry();});
   resolve();
  });
 });
 const retry=()=>setTimeout(()=>open().catch(retry),1000);
 await open();
 return {input:seq=>channel.raw.emit(packInput(seq).buffer),event:n=>channel.emit('event',{n},{reliable:true}),via:()=>'rtc'};
}
