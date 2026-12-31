// Runs every stack through every scenario and writes the numbers as JSON: sudo node run.mjs (see README.md).
import {spawn,execFileSync} from 'node:child_process';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {now} from './game.mjs';
const here=fileURLToPath(new URL('.',import.meta.url));
const option=(name,value)=>{const i=process.argv.indexOf('--'+name);return i<0?value:process.argv[i+1];};
const STACKS=['twinwire:rtc','twinwire:ws','socketio','colyseus:state','colyseus:messages','geckos'];
// Times in ms from the start of measuring. warm-up: Colyseus only reconnects a room that has been up for 5 s.
const SCENARIOS={
 healthy:{warm:3000,length:15000,stacks:[...STACKS,'twinwire:ws-flush']},
 slow:{warm:3000,from:5000,to:15000,length:27000},
 freeze:{warm:3000,from:3000,to:8000,length:18000,eventHz:5},
 cut:{warm:6500,from:2000,to:5000,length:19000,eventHz:5},
 // The same cut at other lengths, one per repetition: how soon a client is back depends on where its retries fall.
 sweep:{warm:6500,from:2000,cuts:[1500,2000,2500,3500,4000,5000],eventHz:5},
 cpu:{warm:4000,length:10000,clients:50,processes:2,hz:20},
};
const DEFAULT_REPS=5;
const only=option('only','healthy,slow,freeze,cut,sweep,cpu').split(','),reps=Number(option('reps',0)),parallel=Number(option('parallel',2)),
 stacks=option('stacks','')?.split(',').filter(Boolean),out=option('out',here+'results.json'),cc=option('cc','cubic'),slow=option('slow','96kbit'),verbose=process.argv.includes('--verbose');
if(process.getuid?.())throw new Error('Network namespaces need root');

const sleep=ms=>new Promise(r=>setTimeout(r,ms)), until=t=>sleep(Math.max(0,t-now()));
const sh=(cmd,...args)=>execFileSync(cmd,args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const HOST='10.77.0.1',PORT=8787,FAST='20mbit';

// Two namespaces joined by a cable, shaped the same way in both directions.
function network(slot){
 const [s,c]=['s','c'].map(x=>`rivals${process.pid}-${slot}${x}`),ends=[[s,'vs','10.77.0.1'],[c,'vc','10.77.0.2']];
 const each=fn=>{for(const e of ends)fn(...e);};
 const inNs=(ns,...args)=>sh('ip','netns','exec',ns,...args);
 const tbf=(verb,rate,burst,limit)=>each((ns,dev)=>inNs(ns,'tc','qdisc',verb,'dev',dev,'root','tbf','rate',rate,'burst',burst,'limit',limit));
 // tbf sleeps until the queued packet's old departure time. A packet sent after a rate change makes it look again.
 const kick=()=>{inNs(s,'bash','-c','echo >/dev/udp/10.77.0.2/9');inNs(c,'bash','-c','echo >/dev/udp/10.77.0.1/9');};
 const remove=()=>each(ns=>{try{sh('ip','netns','del',ns);}catch{}});
 try{
 each(ns=>sh('ip','netns','add',ns));
 sh('ip','link','add','vs','netns',s,'type','veth','peer','name','vc','netns',c);
 each((ns,dev,ip)=>{
  inNs(ns,'ip','addr','add',ip+'/24','dev',dev);inNs(ns,'ip','link','set','lo','up');inNs(ns,'ip','link','set',dev,'up');
  // Hosts differ in their default congestion control, so it is set here. Cubic is what an unconfigured Linux uses.
  inNs(ns,'ip','route','change','10.77.0.0/24','dev',dev,'congctl',cc);
  // TCP is answered with a reset and UDP vanishes, while CUT is hooked up. Resets themselves must get through.
  inNs(ns,'iptables','-N','CUT');inNs(ns,'iptables','-A','CUT','-p','tcp','--tcp-flags','RST','RST','-j','ACCEPT');
  inNs(ns,'iptables','-A','CUT','-p','tcp','-j','REJECT','--reject-with','tcp-reset');inNs(ns,'iptables','-A','CUT','-p','udp','-j','DROP');
 });
 tbf('add',FAST,'3k','30k');
 }catch(e){remove();throw e;}
 return {
  server:s,client:c,
  slow:()=>tbf('change',slow,'3k','30k'),
  freeze:()=>tbf('change','100bit','1600','10mb'), // the lowest rate and burst tbf takes; up to 1600 bytes still slip out
  fast:()=>{tbf('change',FAST,'3k','30k');kick();},
  thaw:()=>{tbf('change',FAST,'3k','10mb');kick();},
  cut:()=>each(ns=>inNs(ns,'iptables','-I','INPUT','-j','CUT')),
  uncut:()=>each(ns=>inNs(ns,'iptables','-D','INPUT','-j','CUT')),
  remove,
 };
}
const children=new Set(),nets=new Set();
process.on('exit',()=>{for(const p of children)p.kill('SIGKILL');for(const n of nets)n.remove();});
for(const s of ['SIGINT','SIGTERM'])process.on(s,()=>process.exit(1));

function peer(ns,config){
 const args=[here+'peer.mjs',JSON.stringify(config)],env={...process.env,NODE_ENV:'production'};
 const p=ns?spawn('ip',['netns','exec',ns,process.execPath,...args],{env,stdio:['ignore',verbose?'inherit':'ignore','inherit','ipc']})
  :spawn(process.execPath,args,{env,stdio:['ignore',verbose?'inherit':'ignore','inherit','ipc']});
 children.add(p);p.once('exit',()=>children.delete(p));
 const wait=match=>new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(new Error(config.role+' timed out')),30000);
  p.on('message',m=>{if(match(m)){clearTimeout(timer);resolve(m);}});p.once('exit',code=>{clearTimeout(timer);reject(new Error(`${config.role} exited (${code})`));});
 });
 const ready=wait(m=>m==='ready');
 return {ready,tell:m=>p.connected&&p.send(m),finish:async()=>{const done=wait(m=>m.log);p.send('stop');return (await done).log;},kill:()=>p.kill('SIGKILL')};
}

// --- measuring: the same code for every stack ---
const round=(x,d=1)=>x==null||!Number.isFinite(x)?null:Number(x.toFixed(d));
const quantile=(a,p)=>{if(!a.length)return null;const s=[...a].sort((x,y)=>x-y);return s[Math.min(s.length-1,Math.floor(s.length*p))];};
const FRESH=100; // ms
function window(snapshots,wire,from,to){
 const got=snapshots.filter(([at])=>at>=from&&at<to),ages=got.map(([at,sent])=>at-sent),seconds=(to-from)/1000;
 // What is on screen: the age of the newest snapshot received so far, sampled every 10 ms. Arrival ages alone flatter a
 // stack that delivers few snapshots.
 const view=[];let i=0,newest=-Infinity;
 for(let t=from;t<to;t+=10){while(i<snapshots.length&&snapshots[i][0]<=t)newest=Math.max(newest,snapshots[i++][1]);if(newest>0)view.push(t-newest);}
 const sample=t=>wire.findLast(x=>x[0]<=t),a=sample(from),b=sample(to),s=(b[0]-a[0])/1000;
 return {rate:round(got.length/seconds),ageP50:round(quantile(ages,.5)),ageP99:round(quantile(ages,.99)),ageMax:round(quantile(ages,1)),
  viewP50:round(quantile(view,.5)),viewP99:round(quantile(view,.99)),viewMax:round(quantile(view,1)),downKBs:round((b[1]-a[1])/1000/s,2),upKBs:round((b[2]-a[2])/1000/s,2)};
}
// When the player sees the present again for good: the first fresh snapshot after the last stale one or gap.
function freshAfter(snapshots,from,to){
 let since=null,last=from;
 for(const [at,sent] of snapshots){if(at<from||at>=to)continue;if(at-sent>FRESH||(since!==null&&at-last>1000))since=null;else since??=at;last=at;}
 return since===null?null:round(since-from,0);
}
function events(sent,got,outage){
 const seen=new Set(),lost=[];let duplicated=0,outOfOrder=0,max=-1;
 for(const [,n] of got){if(seen.has(n))duplicated++;else{if(n<max)outOfOrder++;seen.add(n);max=Math.max(max,n);}}
 for(const [at,n] of sent)if(!seen.has(n))lost.push(at);
 const during=t=>t>=outage[0]&&t<outage[1];
 const counts={sent:sent.length,sentInOutage:sent.filter(([t])=>during(t)).length,lost:lost.length,lostInOutage:lost.filter(during).length,duplicated,outOfOrder};
 return Object.fromEntries(Object.entries(counts).filter(([,n])=>n)); // most are 0, and the JSON is kept in the repository
}
function measure(scenario,def,t0,marks,server,client){
 const [from,to]=marks,end=t0+def.length,s=client.snapshots,w=server.wire;
 const errors=[...server.errors.map(e=>'server: '+e),...client.errors.map(e=>'client: '+e)];
 const base={via:[client.viaStart,client.viaEnd].join('>'),errors:errors.length?errors.slice(0,4):undefined};
 if(scenario==='healthy')return {...base,...window(s,w,t0,end)};
 const id=client.ids[0][1],lastBefore=at=>client.ids.filter(x=>x[0]<=at).at(-1)[1];
 const identity={reconnects:client.ids.filter(([at])=>at>t0).length,sameIdentity:lastBefore(end)===id&&server.ids.every(x=>x[1]===id)};
 const status=client.status.filter(([at])=>at>=t0).map(([at,x])=>[round((at-t0)/1000,2),x]).slice(0,12);
 const after={fresh:freshAfter(s,to,end)};
 if(scenario==='slow')return {...base,...identity,status,during:window(s,w,from,to),after:{...window(s,w,to,to+10000),...after}};
 const input=server.inputs.find(([,sent])=>sent>=to),inputAfter=input?round(input[0]-to,0):null;
 const playing=after.fresh==null||inputAfter==null?null:Math.max(after.fresh,inputAfter),outage=round(to-from,0);
 const delivery={toClient:events(server.sent,client.got,marks),toServer:events(client.sent,server.got,marks)};
 if(scenario==='sweep')return {...base,...identity,outage,after:{playing},...delivery};
 const stale=s.filter(([at,sent])=>at>=to&&at-sent>FRESH).length;
 return {...base,...identity,status,outage,after:{...window(s,w,to,to+8000),...after,input:inputAfter,playing,stale},...delivery};
}

async function shaped(scenario,def,stack,slot,rep){
 if(def.cuts){const cut=def.cuts[(rep-1)%def.cuts.length];def={...def,to:def.from+cut,length:def.from+cut+11000};}
 const net=network(slot);nets.add(net);const peers=[];
 try{
  const common={stack,port:PORT,host:HOST,hz:30,eventHz:def.eventHz??0,clients:1};
  const server=peer(net.server,{...common,role:'server',iface:'vs'});peers.push(server);await server.ready;
  const client=peer(net.client,{...common,role:'client'});peers.push(client);await client.ready;
  const t0=now()+def.warm,marks=[null,null];
  if(def.from){
   const [start,stop]={slow:[net.slow,net.fast],freeze:[net.freeze,net.thaw],cut:[net.cut,net.uncut],sweep:[net.cut,net.uncut]}[scenario];
   // Both ends take a few ms to change; "during" starts when the change is in place and "after" when it is gone.
   await until(t0+def.from);start();marks[0]=now();
   await until(t0+def.to);if(def.eventHz&&scenario!=='freeze'){stop();marks[1]=now();}else{marks[1]=now();stop();}
  }
  await until(t0+def.length-3000);server.tell('quiet');client.tell('quiet');
  await until(t0+def.length);
  const [a,b]=await Promise.all([server.finish(),client.finish()]);
  return measure(scenario,def,t0,marks,a,b);
 }finally{for(const p of peers)p.kill();net.remove();nets.delete(net);}
}
async function cpu(def,stack){
 const peers=[],common={stack,port:PORT,host:'127.0.0.1',hz:def.hz,countOnly:true};
 try{
  const server=peer(null,{...common,role:'server',clients:def.clients});peers.push(server);await server.ready;
  const clients=Array.from({length:def.processes},()=>peer(null,{...common,role:'client',clients:def.clients/def.processes}));peers.push(...clients);
  await Promise.all(clients.map(c=>c.ready));await sleep(def.warm);
  const all=[server,...clients];
  server.tell('cpu-start');for(const c of clients)c.tell('count-start');await sleep(def.length);
  server.tell('cpu-stop');for(const c of clients)c.tell('count-stop');await sleep(200);
  const [s,...cs]=await Promise.all(all.map(p=>p.finish())),errors=[s,...cs].flatMap(x=>x.errors);
  const rate=cs.reduce((n,c)=>n+(c.countTo[1]-c.countFrom[1])/((c.countTo[0]-c.countFrom[0])/1000),0)/def.clients;
  return {percentOfCore:round(s.cpu.percentOfCore),userMs:round(s.cpu.userMs,0),systemMs:round(s.cpu.systemMs,0),rssMB:round(s.cpu.rssMB,0),
   snapshotsPerClient:round(rate),inputsPerClient:round(s.cpu.inputs/(s.cpu.ms/1000)/def.clients),via:cs[0].viaEnd,errors:errors.length?errors.slice(0,4):undefined};
 }finally{for(const p of peers)p.kill();}
}

const commit=()=>{try{return sh('git','-C',here,'rev-parse','HEAD');}catch{return null;}};
const json=file=>JSON.parse(readFileSync(file,'utf8')),other=process.env.TWINWIRE_SDK_ROOT,root=path.resolve(other??here+'../..'),installed=name=>json(`${here}node_modules/${name}/package.json`).version;
const rtc=createRequire(root+'/package.json').resolve('node-datachannel').replace(/(.*node-datachannel).*/,'$1/package.json');
const versions={twinwire:json(root+'/package.json').version,'node-datachannel (Twinwire)':json(rtc).version,
 ...Object.fromEntries([...Object.keys(json(here+'package.json').dependencies),'node-datachannel'].map(n=>[n==='node-datachannel'?n+' (geckos.io)':n,installed(n)]))};
const meta={date:new Date().toISOString().slice(0,10),commit:other?null:commit(),versions,node:process.version,kernel:os.release(),cpu:os.cpus()[0].model,cores:os.cpus().length,congestionControl:cc,slow};
// --out an existing file adds to it, so a long matrix can run in pieces.
const result=existsSync(out)?json(out):{meta,runs:[]};
for(const k of ['commit','congestionControl','slow'])if(result.meta[k]!==meta[k])throw new Error(`${out} was measured with another ${k}: use another --out`);
for(const scenario of only){
 const def=SCENARIOS[scenario];if(!def)throw new Error('No scenario '+scenario);
 const list=(def.stacks??STACKS).filter(s=>!stacks.length||stacks.includes(s)),queue=[];
 const done=Math.max(0,...result.runs.filter(r=>r.scenario===scenario).map(r=>r.rep));
 // Every repetition starts one stack further on, so none always runs first or beside the same neighbour.
 const count=reps||def.cuts?.length||DEFAULT_REPS;
 for(let rep=done+1;rep<=done+count;rep++)for(let i=0;i<list.length;i++)queue.push({rep,stack:list[(i+rep)%list.length]});
 const worker=async slot=>{
  for(let job;job=queue.shift();){
   const load=round(os.loadavg()[0],2);let r;
   try{r=scenario==='cpu'?await cpu(def,job.stack):await shaped(scenario,def,job.stack,slot,job.rep);}catch(e){r={failed:e.message};}
   result.runs.push({scenario,...job,load,...r});writeFileSync(out,JSON.stringify(result));
   console.log(scenario,job.rep,job.stack,JSON.stringify(r));
  }
 };
 await Promise.all(Array.from({length:scenario==='cpu'?1:parallel},(_,i)=>worker(i)));
}
process.exit(0);
