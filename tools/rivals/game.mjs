// What every stack carries. The clock is CLOCK_MONOTONIC, which all processes on one machine share, so an age needs no
// clock sync.
export const now=()=>Number(process.hrtime.bigint())/1e6;
export const ENTITIES=30, SNAPSHOT_BYTES=500, INPUT_BYTES=24;

// 30 moving entities of four floats plus two match values: 122 floats, all different every tick.
export function world(tick){
 const f=new Float32Array(2+ENTITIES*4);
 for(let i=0;i<f.length;i++)f[i]=Math.sin(tick*0.05+i)*100;
 return f;
}
// 8 bytes sent-at, 4 bytes tick, 122 floats = 500 bytes.
export function packSnapshot(tick,floats,sentAt=now()){
 const b=new Uint8Array(SNAPSHOT_BYTES),v=new DataView(b.buffer);
 v.setFloat64(0,sentAt,true);v.setUint32(8,tick,true);
 for(let i=0;i<floats.length;i++)v.setFloat32(12+i*4,floats[i],true);
 return b;
}
export function packInput(seq,sentAt=now()){
 const b=new Uint8Array(INPUT_BYTES),v=new DataView(b.buffer);
 v.setFloat64(0,sentAt,true);v.setUint32(8,seq,true);v.setFloat32(12,Math.sin(seq/9),true);v.setFloat32(16,Math.cos(seq/9),true);v.setUint32(20,seq&7,true);
 return b;
}
// Any binary type a stack hands over (Buffer, ArrayBuffer, Uint8Array).
export function readHeader(data){
 const v=ArrayBuffer.isView(data)?new DataView(data.buffer,data.byteOffset,data.byteLength):new DataView(data);
 return {sentAt:v.getFloat64(0,true),tick:v.getUint32(8,true),bytes:v.byteLength};
}
// Runs fn at an exact average rate. setInterval(1000/30) would run at 30.3 Hz.
export function every(hz,fn){
 let next=now(),stopped=false;
 const step=()=>{if(stopped)return;const t=now();if(t-next>1000)next=t;while(next<=t){fn();next+=1000/hz;}setTimeout(step,Math.max(0,next-now()));};
 step();return()=>{stopped=true;};
}
