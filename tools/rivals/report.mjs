// Turns the JSON from run.mjs into markdown tables: node report.mjs [results.json]. Cells are the median of the
// repetitions, with the lowest and highest in brackets when they differ.
import {readFileSync} from 'node:fs';
const {meta,runs}=JSON.parse(readFileSync(process.argv[2]??new URL('results.json',import.meta.url),'utf8'));
const NAMES={'twinwire:rtc':'Twinwire, WebRTC','twinwire:ws':'Twinwire, WebSocket','twinwire:ws-flush':'Twinwire, WebSocket, `flush()`',socketio:'Socket.IO',
 'colyseus:state':'Colyseus, state sync','colyseus:messages':'Colyseus, raw messages',geckos:'geckos.io'};
const of=(scenario,stack)=>runs.filter(r=>r.scenario===scenario&&r.stack===stack);
const text=x=>Math.abs(x)>=100?String(Math.round(x)):String(Number(x.toFixed(1)));
const get=(r,path)=>path.split('.').reduce((o,k)=>o?.[k],r);
function cell(rows,path){
 const v=rows.map(r=>get(r,path)).filter(x=>x!=null).sort((a,b)=>a-b);
 if(!v.length)return '-';
 const mid=v.length%2?v[v.length>>1]:(v[v.length/2-1]+v[v.length/2])/2,[m,lo,hi]=[mid,v[0],v.at(-1)].map(text);
 return (lo===hi?m:`${m} (${lo}–${hi})`)+(v.length<rows.length?` [${rows.length-v.length} of ${rows.length} never]`:'');
}
const all=(rows,test)=>{const n=rows.filter(test).length;return n===rows.length?'yes':n?`${n} of ${rows.length} runs`:'no';};
// Totals over the repetitions, because a median would hide an event lost once.
function delivery(rows,dir){
 const sum=k=>rows.reduce((n,r)=>n+(r[dir]?.[k]??0),0);
 return `${sum('lost')} / ${sum('duplicated')} / ${sum('outOfOrder')} of ${sum('sent')}`;
}
function table(scenario,title,columns,note){
 const list=Object.keys(NAMES).filter(s=>of(scenario,s).length);if(!list.length)return;
 console.log(`\n### ${title}\n\n| Stack | ${Object.keys(columns).join(' | ')} |\n|---|${'---|'.repeat(Object.keys(columns).length)}`);
 for(const s of list){
  const rows=of(scenario,s),ok=rows.filter(r=>!r.failed);
  console.log(`| ${NAMES[s]}${ok.length<rows.length?` (${rows.length-ok.length} of ${rows.length} runs failed)`:''} | ${Object.values(columns).map(c=>ok.length?(typeof c==='string'?cell(ok,c):c(ok,s)):'-').join(' | ')} |`);
 }
 const reps=list.map(s=>of(scenario,s).length);
 console.log(`\n${Math.min(...reps)===Math.max(...reps)?reps[0]:Math.min(...reps)+' to '+Math.max(...reps)} repetitions per stack.${note?' '+note:''}`);
}
console.log(`${meta.date}, Twinwire commit \`${meta.commit?.slice(0,7)}\`, Node ${meta.node}, Linux ${meta.kernel}, ${meta.cores} × ${meta.cpu}, TCP ${meta.congestionControl}.\n`);
console.log(Object.entries(meta.versions).map(([n,v])=>`${n} ${v}`).join(', ')+'.');

table('healthy','1. Healthy link (20 Mbit/s)',{'Snapshots/s':'rate','Age p50, ms':'ageP50','Age p99, ms':'ageP99','Age max, ms':'ageMax','Down, kB/s':'downKBs','Up, kB/s':'upKBs'});
table('slow',`2. Slow link: during the 10 s at ${meta.slow}/s`,{'Snapshots/s':'during.rate','Age p50, ms':'during.ageP50','Age p99, ms':'during.ageP99','Age max, ms':'during.ageMax','On screen p50, ms':'during.viewP50','On screen p99, ms':'during.viewP99','Down, kB/s':'during.downKBs'},
 '"On screen" is the age of the newest snapshot received so far, sampled every 10 ms: it also counts the gaps between snapshots.');
table('slow','2. Slow link: the 10 s after it is restored',{'Fresh again after, ms':'after.fresh','Age p50, ms':'after.ageP50','Age p99, ms':'after.ageP99','Age max, ms':'after.ageMax','Same player':r=>all(r,x=>x.sameIdentity)},
 '"Fresh again" is the first snapshot under 100 ms old with no older one, and no gap of a second, after it.');
const events={'To client: lost / twice / out of order':(r,s)=>r[0].scenario==='cut'&&s.startsWith('colyseus')?'not provided (a)':delivery(r,'toClient'),'To server: lost / twice / out of order':r=>delivery(r,'toServer')};
table('freeze','3. Freeze: nothing moves for 5 s, then the backlog arrives',{'Same player':r=>all(r,x=>x.sameIdentity),'Fresh again after, ms':'after.fresh','Oldest snapshot, ms':'after.ageMax','Stale snapshots delivered':'after.stale',...events},'Events are totals over all repetitions.');
table('cut','4. Connection cut for 3 s',{'Same player':(r,s)=>all(r,x=>x.sameIdentity)+(s==='geckos'?' (b)':''),'Playing again after, ms':'after.playing',...events},
 'Events are totals over all repetitions. "Playing again" needs both a fresh snapshot at the client and a new input at the server, counted from the moment the network is back.\n\n'+
 '(a) A message to a client that is offline is discarded. After reconnecting it gets the full room state instead, so anything kept in the state is not lost.\n\n'+
 '(b) A joined geckos.io client has no TCP connection to lose. For it this was 3 s without UDP, which its WebRTC connection survived. Resuming a player whose WebRTC connection is gone is not provided: a new connection is a new channel with a new id.');
const cuts=[...new Set(runs.filter(r=>r.scenario==='sweep'&&r.outage).map(r=>Math.round(r.outage/500)/2))].sort((a,b)=>a-b);
table('sweep','4b. Playing again after cuts of other lengths, ms',{'All lengths':'after.playing',...Object.fromEntries(cuts.map(c=>[c+' s',r=>cell(r.filter(x=>Math.round(x.outage/500)/2===c),'after.playing')])),'Same player':r=>all(r,x=>x.sameIdentity)},`Spread evenly over the ${cuts.length} lengths.`);
table('cpu','5. Server CPU: 50 clients, 20 Hz, no shaping',{'CPU, % of one core':'percentOfCore','User, ms per s':r=>cell(r.map(x=>({v:x.userMs/10})),'v'),'System, ms per s':r=>cell(r.map(x=>({v:x.systemMs/10})),'v'),'Memory (RSS), MB':'rssMB','Snapshots/s per client':'snapshotsPerClient','Inputs/s per client':'inputsPerClient'});
const failed=runs.filter(r=>r.failed),errors=runs.filter(r=>r.errors);
if(failed.length||errors.length)console.log(`\nFailed runs: ${failed.map(r=>`${r.scenario} ${r.rep} ${r.stack} (${r.failed})`).join('; ')||'none'}. Runs with errors: ${errors.map(r=>`${r.scenario} ${r.rep} ${r.stack} (${r.errors[0]})`).join('; ')||'none'}.`);
