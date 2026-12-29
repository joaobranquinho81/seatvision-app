'use strict';
const fs=require('node:fs'),path=require('node:path');

// Test-only profiling in a separate cold browser context. No GL calls are added
// to force synchronization. Wall times include CPU/driver wait, not GPU duration.
function install(){
 const groups=Object.create(null),wrapped=new Set(),missing=new Set(),contexts=new WeakSet(),restores=[],top=[];
 let stage='setup',enabled=true,sequence=0,overheadMs=0;
 const methods=['texImage2D','texSubImage2D','texImage3D','texSubImage3D','texStorage2D','texStorage3D','compressedTexImage2D','compressedTexSubImage2D','generateMipmap','bufferData','bufferSubData','compileShader','linkProgram','getShaderParameter','getProgramParameter','getShaderInfoLog','getProgramInfoLog','getActiveUniform','getActiveAttrib','getUniformLocation','getAttribLocation','useProgram','drawArrays','drawElements','drawArraysInstanced','drawElementsInstanced','clear','readPixels','finish','flush'];
 const upload=/^(texImage|texSubImage|compressedTex|texStorage)/;
 function describe(name,args){
  if(upload.test(name)){
   const value=args[args.length-1];
   if(value&&typeof value==='object'){
    const type=value.constructor?.name||'object';
    const source=value.currentSrc||value.src||'';
    const image=source?source.startsWith('data:')?'embedded-data':source.split('/').pop().split('?')[0]:'';
    return {type,width:value.naturalWidth||value.videoWidth||value.width||null,height:value.naturalHeight||value.videoHeight||value.height||null,bytes:value.byteLength??null,image,uploadWidth:ArrayBuffer.isView(value)&&args.length>=9?args[3]:null,uploadHeight:ArrayBuffer.isView(value)&&args.length>=9?args[4]:null};
   }
   return {type:'allocation/offset',width:args[3]??null,height:args[4]??null};
  }
  if(name==='bufferData'||name==='bufferSubData'){const a=args[name==='bufferData'?1:2];return {bytes:typeof a==='number'?a:a?.byteLength??null};}
  return null;
 }
 function attach(gl){
  if(!gl||contexts.has(gl))return;contexts.add(gl);
  for(const name of methods){
   const original=gl[name];if(typeof original!=='function')continue;
   const descriptor=Object.getOwnPropertyDescriptor(gl,name);
   function wrappedCall(...args){
    if(!enabled)return Reflect.apply(original,this,args);
    const activeStage=stage,t0=performance.now();
    try{return Reflect.apply(original,this,args);}
    finally{
     const t1=performance.now(),ms=t1-t0,key=activeStage+'|'+name;
     const group=groups[key]||(groups[key]={stage:activeStage,method:name,calls:0,totalMs:0,maxMs:0});
     group.calls++;group.totalMs+=ms;group.maxMs=Math.max(group.maxMs,ms);
     if(ms>=8||upload.test(name)&&activeStage==='first-render'){
      const row={stage:activeStage,method:name,ms,seq:++sequence,source:describe(name,args)};
      if(top.length<50||ms>top[top.length-1].ms){top.push(row);top.sort((a,b)=>b.ms-a.ms);if(top.length>50)top.pop();}
     }
     overheadMs+=performance.now()-t1;
    }
   }
   try{Object.defineProperty(gl,name,{value:wrappedCall,writable:true,configurable:true});if(gl[name]!==wrappedCall)throw Error('not installed');wrapped.add(name);restores.push(()=>{if(descriptor)Object.defineProperty(gl,name,descriptor);else delete gl[name];});}
   catch(e){missing.add(name);}
  }
 }
 const proto=HTMLCanvasElement.prototype, descriptor=Object.getOwnPropertyDescriptor(proto,'getContext'), original=proto.getContext;
 Object.defineProperty(proto,'getContext',{...descriptor,value:function(type,...args){const gl=Reflect.apply(original,this,[type,...args]);if(typeof type==='string'&&/^(webgl2?|experimental-webgl)$/.test(type))attach(gl);return gl;}});
 restores.push(()=>Object.defineProperty(proto,'getContext',descriptor));
 function stop(){if(!enabled)return;enabled=false;for(const restore of restores.reverse())try{restore();}catch{}}
 window.__f835Profile={
  setStage(s){stage=s;},
  stop,
  snapshot(){return {groups:Object.values(groups).sort((a,b)=>b.totalMs-a.totalMs),top,wrapped:[...wrapped].sort(),missing:[...missing].sort(),overheadMs,enabled,note:'CPU-side WebGL call wall time only. Unattributed time includes JS, browser work and possible graphics-driver stalls. No explicit GPU synchronization.'};}
 };
}

async function profileFirstRender(browser,profile,cfg,dir){
 let ctx,page,result;
 try{
  ctx=await browser.newContext({...profile.options,reducedMotion:'reduce'});
  page=await ctx.newPage();page.setDefaultTimeout(cfg.budgets.bootTimeoutMs);
  await page.addInitScript(install);
  await page.goto(cfg.baseURL+cfg.entry,{waitUntil:'domcontentloaded'});
  await page.locator(cfg.selectors.entry).waitFor({state:'visible'});
  await page.waitForFunction(()=>window.__f75QA?.snapshot().landingReadyMs!=null,null,{timeout:cfg.budgets.bootTimeoutMs});
  await page.evaluate(()=>{
   const qa=window.__f75QA,prof=window.__f835Profile,phase=qa.phase;
   qa.phase=function(name){
    const result=phase.apply(this,arguments);
    if(name==='engine-create-start')prof.setStage('engine-create');
    if(name==='engine-create-end')prof.setStage('post-engine');
    if(name==='first-render-start')prof.setStage('first-render');
    if(name==='first-render-end')prof.stop();
    return result;
   };
   prof.setStage('entry');
  });
  await page.locator(cfg.selectors.entry).click();
  await page.waitForFunction(()=>window.__f75QA?.snapshot().firstSeatDrawMs!=null||window.__wimbledonSceneFailed,null,{timeout:cfg.budgets.bootTimeoutMs});
  result=await page.evaluate(()=>{
   const s=window.__f75QA.snapshot(),p=window.__f835Profile.snapshot(),ph=s.phases;
   const renderMs=ph['first-render-end']-ph['first-render-start'];
   const first=p.groups.filter(g=>g.stage==='first-render');
   const measuredMs=first.reduce((a,g)=>a+g.totalMs,0);
   return {commit:s.commit,build:s.build,renderer:s.rendererInfo,firstDrawMs:s.firstSeatDrawMs,renderMs:Number.isFinite(renderMs)?renderMs:null,firstRenderMeasuredGlMs:measuredMs,unattributedMs:Number.isFinite(renderMs)?renderMs-measuredMs:null,phases:ph,profile:p};
  });
  const required=['texImage2D','generateMipmap','compileShader','linkProgram','drawElements'];
  result.status=result.firstDrawMs!==null&&result.renderMs!==null&&result.profile.enabled===false&&required.every(n=>result.profile.wrapped.includes(n))&&result.profile.groups.some(g=>g.stage==='first-render'&&g.method.startsWith('draw'))?'MEASURED':'INCOMPLETE';
  const phases=result.phases||{};
  const pairs=[
    ['audioSync','first-frame-tick-start','first-frame-audio-sync-end'],
    ['matchSlot','first-frame-audio-sync-end','first-frame-match-slot-ready'],
    ['scoreHud','first-frame-match-slot-ready','first-frame-score-hud-ready'],
    ['londonTime','first-frame-score-hud-ready','first-frame-london-time-ready'],
    ['courtClock','first-frame-london-time-ready','first-frame-court-clock-ready'],
    ['groundsClock','first-frame-court-clock-ready','first-frame-venue-clocks-ready'],
    ['boardLivePaint','board-live-paint-start','board-live-read-start'],
    ['boardLiveRead','board-live-read-start','board-live-copy-start'],
    ['boardLiveCopy','board-live-copy-start','board-live-end'],
    ['boardInitialPaint','board-initial-paint-start','board-initial-read-start'],
    ['boardInitialRead','board-initial-read-start','board-initial-copy-start'],
    ['boardInitialCopy','board-initial-copy-start','board-initial-end'],
    ['scoreboardTotal','first-frame-venue-clocks-ready','first-frame-scoreboard-ready'],
    ['crowdUmpire','first-frame-scoreboard-ready','first-frame-crowd-umpire-ready'],
    ['outerCourts','first-frame-crowd-umpire-ready','first-frame-outer-courts-ready'],
    ['ballKids','first-frame-outer-courts-ready','first-frame-ball-kids-ready'],
    ['audioTail','first-frame-ball-kids-ready','first-frame-audio-score-ready'],
    ['total','first-frame-tick-start','first-frame-audio-score-ready'],
    ['navigation','first-frame-audio-score-ready','first-frame-navigation-ready']
  ];
  result.firstFrame=Object.fromEntries(pairs.map(([name,start,end])=>[name,Number.isFinite(phases[start])&&Number.isFinite(phases[end])&&phases[end]>=phases[start]?phases[end]-phases[start]:null]));
  if(Object.values(result.firstFrame).some(v=>v===null))result.status='INCOMPLETE';
  // Finish normal seat readiness before touching live board in a disposable QA context.
  await page.waitForFunction(()=>{const s=window.__f75QA?.snapshot();return s&&(s.seatCompleteMs!==null||s.seatDegradedMs!==null);},null,{timeout:cfg.budgets.completeTimeoutMs}).catch(()=>{});
  result.readiness=await page.evaluate(()=>{const s=window.__f75QA.snapshot();return {completeMs:s.seatCompleteMs,combinedMs:s.combinedUsableMs,assets:s.spectatorAssets};});
  if(result.readiness.completeMs===null)result.status='INCOMPLETE';
  result.readbackComparison=await page.evaluate(()=>window.__f836CompareReadback?.()||null);
  if(!result.readbackComparison?.pass)result.status='INCOMPLETE';
  result.scoreboard=await page.evaluate(()=>window.__f835BoardProbe?.()||null);
  if(!result.scoreboard?.pass)result.status='INCOMPLETE';
 }catch(e){result={status:'INCOMPLETE',error:String(e)};}
 finally{await ctx?.close().catch(()=>{});}
 fs.writeFileSync(path.join(dir,'render-diagnosis.json'),JSON.stringify(result,null,2)+'\n');
 const first=result.profile?.groups.filter(g=>g.stage==='first-render')||[];
 const brief={status:result.status,scoreboard:result.scoreboard,firstFrame:result.firstFrame,readbackComparison:result.readbackComparison,readiness:result.readiness,commit:result.commit,renderer:result.renderer,firstDrawMs:result.firstDrawMs,renderMs:result.renderMs,measuredGlMs:result.firstRenderMeasuredGlMs,unattributedMs:result.unattributedMs,overheadMs:result.profile?.overheadMs,missing:result.profile?.missing,topGroups:first.slice(0,12),topCalls:result.profile?.top.filter(x=>x.stage==='first-render').slice(0,12),error:result.error};
 console.log(profile.name+' F83.6 RENDER DIAGNOSIS '+JSON.stringify(brief));
 return result.status;
}
module.exports={profileFirstRender};
