import { chromium } from "@playwright/test";
import http from "node:http";
const html = `<!doctype html><body style="margin:0"><canvas id=a width=600 height=400></canvas></body>`;
const worker = `
let ctx, gl, early=false, pending=null, wantGl=false; const log=[];
const draw=()=>{ if(!pending) return; const m=pending; pending=null;
  if(gl){gl.clearColor(m.n/255,0,0,1);gl.clear(gl.COLOR_BUFFER_BIT);} else {ctx.fillStyle="rgb("+m.n+",0,0)";ctx.fillRect(0,0,600,400);}
  log.push([m.n,m.t,m.got,performance.timeOrigin+performance.now()]); };
let drawn=false;
const tick=()=>{ drawn=false; draw(); requestAnimationFrame(tick); };
onmessage=({data:m})=>{ if(m.canvas){ early=m.early; if(m.gl) gl=m.canvas.getContext("webgl2"); else ctx=m.canvas.getContext("2d"); if(m.loop) requestAnimationFrame(tick); return;}
 if(m.done){postMessage(log);return;}
 pending={...m,got:performance.timeOrigin+performance.now()};
 if(early){draw();} else if(!early) requestAnimationFrame(draw); };
`;
const srv = http.createServer((q,r)=>{ r.setHeader("Cross-Origin-Opener-Policy","same-origin"); r.setHeader("Cross-Origin-Embedder-Policy","require-corp");
 if(q.url==="/w.js"){r.setHeader("content-type","text/javascript");r.end(worker);} else {r.setHeader("content-type","text/html");r.end(html);} }).listen(0,"127.0.0.1");
await new Promise(r=>srv.once("listening",r));
const base=`http://127.0.0.1:${srv.address().port}/`;
const browser=await chromium.launch({channel:"chromium",args:["--use-gl=angle","--use-angle=swiftshader-webgl","--enable-unsafe-swiftshader","--enable-blink-features=ForceEagerMeasureMemory"]});
console.log(browser.version());
const med=v=>v.sort((a,b)=>a-b)[v.length>>1];
for (let rep=0;rep<3;rep++) for (const glm of [false,true]) for (const loop of [false,true]) for (const early of [false,true]) {
  const page=await browser.newPage(); await page.goto(base);
  await page.evaluate(({early,glm,loop})=>{ const c=document.getElementById("a"); const w=new Worker("/w.js"); window.w=w;
    const o=c.transferControlToOffscreen(); w.postMessage({canvas:o,early,gl:glm,loop},[o]);
    const probe=new OffscreenCanvas(1,1).getContext("2d",{willReadFrequently:true}); let n=0; const sent=new Map(); window.seen=[]; let last=0;
    addEventListener("pointermove",e=>{ n=n%250+1; sent.set(n,performance.timeOrigin+e.timeStamp); w.postMessage({n,t:performance.timeOrigin+e.timeStamp}); });
    const f=(ts)=>{ probe.drawImage(c,0,0,1,1,0,0,1,1); const v=probe.getImageData(0,0,1,1).data[0]; if(v!==last){ last=v; if(sent.has(v)) window.seen.push([v,performance.timeOrigin+performance.now()-sent.get(v)]);} requestAnimationFrame(f);}; requestAnimationFrame(f);
  },{early,glm,loop});
  const cdp=await page.context().newCDPSession(page);
  for(let i=0;i<120;i++){ void cdp.send("Input.dispatchMouseEvent",{type:"mouseMoved",x:10+i*3,y:50}); await new Promise(r=>setTimeout(r,33)); }
  const out=await page.evaluate(()=>new Promise(r=>{ w.onmessage=e=>r({log:e.data,seen}); w.postMessage({done:1}); }));
  console.log(JSON.stringify({gl:glm,loop,early,n:out.log.length,seen:out.seen.length,recv:med(out.log.map(l=>l[2]-l[1])).toFixed(1),draw:med(out.log.map(l=>l[3]-l[1])).toFixed(1),visible:med(out.seen.map(s=>s[1])).toFixed(1)}));
  await page.close();
}
// trace
const page=await browser.newPage(); await page.goto(base);
await browser.startTracing(page,{categories:["toplevel","disabled-by-default-devtools.timeline","blink.user_timing","disabled-by-default-v8.cpu_profiler___no"]});
await page.evaluate(async()=>{ performance.mark("bench-start"); const w=new Worker(URL.createObjectURL(new Blob(["onmessage=()=>{const e=performance.now()+200;while(performance.now()<e);postMessage(1)}"]))); w.postMessage(1); await new Promise(r=>w.onmessage=r); const e=performance.now()+150; while(performance.now()<e); await new Promise(r=>setTimeout(r,100)); performance.mark("bench-end"); });
const buf=await browser.stopTracing(); const tr=JSON.parse(buf.toString()); const ev=tr.traceEvents;
console.log("trace bytes",buf.length,"events",ev.length);
console.log(ev.filter(e=>e.name==="thread_name").map(e=>[e.pid,e.tid,e.args.name].join(":")).join(" | "));
const marks=ev.filter(e=>/bench-/.test(e.name)); console.log(JSON.stringify(marks));
const pid=marks[0]?.pid; const by={}; for(const e of ev) if(e.pid===pid&&e.ph==="X"){ const k=e.tid+"|"+e.cat+"|"+e.name; (by[k]??=[0,0,0])[0]++; by[k][1]+=e.dur??0; by[k][2]=Math.max(by[k][2],e.dur??0);} 
console.log(Object.entries(by).sort((a,b)=>b[1][1]-a[1][1]).slice(0,25).map(e=>e.join(" ")).join("\n"));
const mem=await page.evaluate(async()=>{ const c=new OffscreenCanvas(1000,1000); c.getContext("2d").fillRect(0,0,9,9); window.c=c; const r=await performance.measureUserAgentSpecificMemory(); return r;});
console.log(JSON.stringify(mem));
await browser.close(); srv.close();
