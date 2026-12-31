// Socket.IO, configured from its v4 docs:
//  - WebSocket only: https://socket.io/docs/v4/client-options/#transports
//  - connectionStateRecovery with the documented 2 minutes: https://socket.io/docs/v4/connection-state-recovery
//  - volatile for "the position of the characters in an online game": https://socket.io/docs/v4/emitting-events/#volatile-events
//  - client to server events with retries: 3, ackTimeout: 10000: https://socket.io/docs/v4/delivery-guarantees
//  - server to client events as plain room emits: recovery replays those, and never replays emits that carry an
//    acknowledgement (socket.io-adapter's SessionAwareAdapter.broadcast)
import {packSnapshot,packInput} from '../game.mjs';

export async function serve({host,port},on){
 const {Server}=await import('socket.io');
 const io=new Server({transports:['websocket'],connectionStateRecovery:{maxDisconnectionDuration:2*60*1000,skipMiddlewares:false}});
 io.on('connection',socket=>{
  if(!socket.recovered)socket.join('game');
  on.player(socket.id,socket.recovered);
  socket.on('input',data=>on.input(data));
  socket.on('event',(n,ack)=>{on.event(n);ack();});
 });
 io.listen(port,{host});
 return {
  snapshot(tick,floats){io.to('game').volatile.emit('snapshot',Buffer.from(packSnapshot(tick,floats).buffer));},
  event(n){io.to('game').emit('event',n);},
 };
}
export async function join({host,port},on){
 const {io}=await import('socket.io-client');
 const socket=io(`http://${host}:${port}`,{transports:['websocket'],retries:3,ackTimeout:10000,forceNew:true});
 socket.on('connect',()=>{on.identity(socket.id,socket.recovered);on.status('online');});
 socket.on('disconnect',reason=>on.status('disconnected: '+reason));
 socket.on('snapshot',data=>on.snapshot(data));socket.on('event',n=>on.event(n));
 await new Promise(r=>socket.once('connect',r));
 return {input:seq=>socket.volatile.emit('input',Buffer.from(packInput(seq).buffer)),event:n=>socket.emit('event',n),via:()=>socket.io.engine?.transport?.name};
}
