// Colyseus over its default WebSocket transport. Variants:
//  - state: what its docs lead with. The world is schema state (https://docs.colyseus.io/state) and inputs go through
//    defineInput()/room.input() (https://docs.colyseus.io/netcode/server-input). Float fields are float32, as
//    https://docs.colyseus.io/state/optimization advises.
//  - messages: the same 500 bytes as every other stack, with broadcastBytes()/sendBytes() (https://docs.colyseus.io/room).
// Both call allowReconnection() in onDrop() (https://docs.colyseus.io/room/reconnection) and use the SDK's automatic
// reconnection. Events are room messages. maxEnqueuedMessages rises from 10 to 100, the documented setting for keeping
// what a client sends while it is offline (https://docs.colyseus.io/sdk/connection): 3 s of events would overflow 10.
import {packSnapshot,packInput,readHeader,now,ENTITIES} from '../game.mjs';

export async function serve({variant,host,port},on){
 const {defineServer,defineRoom,Room}=await import('@colyseus/core');
 const {WebSocketTransport}=await import('@colyseus/ws-transport');
 const {schema,t}=await import('@colyseus/schema');
 const Entity=schema({x:t.float32(),y:t.float32(),z:t.float32(),yaw:t.float32()},'Entity');
 const World=schema({sentAt:t.float64(),tick:t.uint32(),clock:t.float32(),zone:t.float32(),entities:t.array(Entity)},'World');
 const Input=schema({sentAt:t.float64(),seq:t.uint32(),x:t.float32(),y:t.float32(),buttons:t.uint32()},'Input');
 let room;
 class Game extends Room {
  patchRate=null; // patches go out with each tick (snapshot() below) instead of waiting for a second timer
  messages={event:(client,n)=>on.event(n)};
  onCreate(){
   room=this;
   if(variant==='state'){
    this.state=new World();for(let i=0;i<ENTITIES;i++)this.state.entities.push(new Entity());
    // sanitize runs on every frame as it arrives, so it sees the arrival time a per-tick read would hide.
    this.inputs=this.defineInput(Input,{bufferMaxSize:64,sanitize:f=>on.input(null,f.sentAt)});
   }else this.onMessageBytes('input',(client,data)=>on.input(data));
  }
  onJoin(client){on.player(client.sessionId,false);}
  onDrop(client){this.allowReconnection(client,30);}
  onReconnect(client){on.player(client.sessionId,true);}
 }
 const server=defineServer({greet:false,transport:new WebSocketTransport(),rooms:{game:defineRoom(Game)}});
 await server.listen(port,host);
 return {
  snapshot(tick,f){
   if(!room)return;
   if(variant==='messages')return room.broadcastBytes('snapshot',packSnapshot(tick,f));
   for(const client of room.clients)room.inputs.get(client.sessionId).drain();
   const s=room.state;s.tick=tick;s.clock=f[0];s.zone=f[1];
   for(let i=0;i<ENTITIES;i++){const e=s.entities[i],o=2+i*4;e.x=f[o];e.y=f[o+1];e.z=f[o+2];e.yaw=f[o+3];}
   s.sentAt=now();room.broadcastPatch();
  },
  event(n){room?.broadcast('event',n);},
 };
}
export async function join({variant,host,port},on){
 const {Client}=await import('@colyseus/sdk');
 const room=await new Client(`http://${host}:${port}`).joinOrCreate('game');
 room.reconnection.maxEnqueuedMessages=100;
 on.identity(room.sessionId,false);on.status('online');
 room.onDrop(code=>on.status('dropped: '+code));
 room.onReconnect(()=>{on.identity(room.sessionId,true);on.status('online');});
 room.onLeave(code=>on.status('left: '+code));
 // Without a code it is only a retry that found the server unreachable.
 room.onError((code,message)=>{if(code!==undefined)on.error(code+' '+message);});
 room.onMessage('event',n=>on.event(n));
 let input;
 if(variant==='state'){
  room.onStateChange(s=>{if(s.sentAt)on.snapshot(null,{sentAt:s.sentAt,tick:s.tick});});
  const handle=room.input();
  input=seq=>{const h=readInput(packInput(seq));Object.assign(handle.data,h);handle.send();};
 }else{
  room.onMessage('snapshot',data=>on.snapshot(data));
  // Old inputs are worth nothing after a reconnect, and would push events out of the offline queue.
  input=seq=>{if(!room.reconnection.isReconnecting)room.sendBytes('input',packInput(seq));};
 }
 return {input,event:n=>room.send('event',n),via:()=>'ws'};
}
function readInput(b){const v=new DataView(b.buffer);return {sentAt:readHeader(b).sentAt,seq:v.getUint32(8,true),x:v.getFloat32(12,true),y:v.getFloat32(16,true),buttons:v.getUint32(20,true)};}
