// One side of a run, started by run.mjs: node peer.mjs '<config JSON>'. It drives a stack through the interface below,
// writes down what happened and when, and sends that log back over IPC. It judges nothing: run.mjs does, the same way
// for every stack.
//
//   serve(cfg,on) -> {snapshot(tick,floats), event(n)}           to every player in the game
//   join(cfg,on)  -> {input(seq), event(n), via()}
//   on.snapshot(bytes) on.input(bytes) on.event(n) on.identity(id,resumed) on.player(id,resumed) on.status(text)
import {readFileSync} from 'node:fs';
import {now,every,world,readHeader} from './game.mjs';
const cfg=JSON.parse(process.argv[2]),[name,...rest]=cfg.stack.split(':'),variant=rest.join(':');
const stack=await import(`./stacks/${name}.mjs`);
const log={snapshots:[],inputs:[],sent:[],got:[],ids:[],status:[],wire:[],errors:[],counts:{snapshots:0,inputs:0}};
const keep=!cfg.countOnly, error=m=>{if(log.errors.length<20)log.errors.push(String(m).slice(0,200));};
const on={
 snapshot(data,h=readHeader(data)){log.counts.snapshots++;if(keep)log.snapshots.push([now(),h.sentAt]);},
 input(data,sentAt=readHeader(data).sentAt){log.counts.inputs++;if(keep)log.inputs.push([now(),sentAt]);},
 event(n){log.got.push([now(),n]);},
 identity(id,resumed){log.ids.push([now(),id,!!resumed]);},
 player(id,resumed){log.ids.push([now(),id,!!resumed]);},
 status(s){log.status.push([now(),s]);},error,
};
process.on('uncaughtException',e=>error('uncaught: '+(e.stack||e)));process.on('unhandledRejection',e=>error('unhandled: '+(e?.stack||e)));
const stops=[];
const events=api=>{let n=0;if(cfg.eventHz)stops.push(every(cfg.eventHz,()=>{const i=n++;log.sent.push([now(),i]);try{api.event(i);}catch(e){error(e.message);}}));};

if(cfg.role==='server'){
 const wire=()=>{const r=f=>Number(readFileSync(`/sys/class/net/${cfg.iface}/statistics/${f}_bytes`,'utf8'));log.wire.push([now(),r('tx'),r('rx')]);};
 const api=await stack.serve({variant,host:cfg.host,port:cfg.port,clients:cfg.clients},on);
 let tick=0;stops.push(every(cfg.hz,()=>{const t=tick++;try{api.snapshot(t,world(t));}catch(e){error(e.message);}}));
 if(cfg.iface)stops.push(every(10,wire));
 const joined=setInterval(()=>{if(log.ids.length){clearInterval(joined);events(api);}},5);
 let cpu,cpuAt,at0;
 process.on('message',m=>{
  if(m==='cpu-start'){cpu=process.cpuUsage();cpuAt=now();at0={...log.counts};}
  if(m==='cpu-stop'){const u=process.cpuUsage(cpu),ms=now()-cpuAt;log.cpu={percentOfCore:(u.user+u.system)/10/ms,userMs:u.user/1000,systemMs:u.system/1000,ms,inputs:log.counts.inputs-at0.inputs,rssMB:process.memoryUsage().rss/1048576};}
 });
 process.send('ready');
}else{
 const apis=[];
 for(let i=0;i<cfg.clients;i++){
  const api=await stack.join({variant,host:cfg.host,port:cfg.port},on);apis.push(api);
  let seq=0;stops.push(every(cfg.hz,()=>{try{api.input(seq++);}catch(e){error(e.message);}}));
 }
 events(apis[0]);
 log.via=()=>apis[0].via();log.viaStart=apis[0].via();
 process.on('message',m=>{if(m==='count-start')log.countFrom=[now(),log.counts.snapshots];if(m==='count-stop')log.countTo=[now(),log.counts.snapshots];});
 process.send('ready');
}
process.on('message',m=>{
 // Events stop first, so one still on its way at the end isn't counted as lost.
 if(m==='quiet'&&cfg.eventHz)stops.pop()();
 if(m==='stop'){for(const s of stops)s();process.send({log:{...log,viaEnd:log.via?.(),via:undefined}},()=>process.exit(0));}
});
