'use strict';
const fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto'), assert=require('node:assert/strict');
const {chromium,webkit}=require('playwright');
const {PNG}=require('pngjs');
const {profileFirstRender}=require('./render-profile.cjs');
const root=path.resolve(__dirname,'..'), cfg=JSON.parse(fs.readFileSync(path.join(root,'qa.config.json')));
const S=cfg.selectors,B=cfg.budgets,out=path.join(root,'qa-results');
// Record exactly what was tested. QA_APP_DIR selects the served folder for the integrity check (default: app).
const appDir=path.join(root,process.env.QA_APP_DIR||'app');
const COMMIT=process.env.COMMIT||process.env.GITHUB_SHA||(()=>{try{return require('node:child_process').execFileSync('git',['rev-parse','HEAD'],{cwd:root}).toString().trim()}catch{return null}})();
const tools={node:process.version,playwright:require('playwright/package.json').version,axeCore:require('axe-core/package.json').version,os:require('node:os').type()+' '+require('node:os').release()+' '+require('node:os').arch(),appDir:path.relative(root,appDir)||'.',baseURL:cfg.baseURL,browsers:{}};
fs.mkdirSync(out,{recursive:true});
const results=[];
const profiles=[
 {name:'iPhone16-WebKit-emulation',type:webkit,options:{viewport:{width:393,height:852},deviceScaleFactor:3,isMobile:true,hasTouch:true,locale:'en-GB',timezoneId:'Europe/London'}},
 {name:'Desktop-Chromium',type:chromium,launch:{args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']},options:{viewport:{width:1440,height:900},locale:'en-GB',timezoneId:'Europe/London'}}
];
const cases=[
 'Landing load and viewport','Analogue clock: local time and reduced-motion semantics','Runtime integrity and version','Seat first draw latency','Canvas nonblank WebGL','No JS errors or missing resources','Landscape and portrait layout','Tap target dimensions','Automated accessibility','Memory and DOM growth','Zoom plus minus and reset','Drag to look around','Change seat and map','Booking journey: seat, ticket, reopen, recommender, No.1','Sound control','Pause and resume','Ticket preview and official link','View 108 screenshot comparison','View 204 screenshot comparison','View 515 screenshot comparison','Clock normal motion: second hand, time zone, midnight rollover, resume','Live rally advances coherently with sound events (normal motion)'
];
const delay=(p,n=500)=>p.waitForTimeout(n);
const readClock=q=>q.evaluate(()=>{const ang=id=>{const m=/rotate\(([-\d.e]+)/.exec(document.querySelector(id)?.getAttribute('transform')||'');return m?+m[1]:null};const t=document.querySelector('#ldTime');const n=new Date();return {h:ang('#wc-hour'),m:ang('#wc-minute'),s:ang('#wc-second'),secondVisible:getComputedStyle(document.querySelector('#wc-second')).visibility!=='hidden',text:t?.textContent||'',reduce:matchMedia('(prefers-reduced-motion: reduce)').matches,local:{h:n.getHours(),m:n.getMinutes(),s:n.getSeconds()}}});
const angleNear=(v,e,tol)=>v!==null&&Math.abs((((v-e)%360)+540)%360-180)<=tol;
const two=n=>String(n).padStart(2,'0');
// A rally run is coherent when the point total never goes back or jumps, the score changes exactly when a point completes,
// the demo clock advances, both rally and between-point phases occur and at least two points complete.
function rallyCoherent(samples){
 const why=[];const tot=x=>x.pts?x.pts[0]+x.pts[1]:NaN;let completed=0;
 if(samples.length<3)why.push('too few samples');
 for(let i=1;i<samples.length;i++){const a=samples[i-1],b=samples[i],d=tot(b)-tot(a);
  if(!(d===0||d===1))why.push('point total jumped '+tot(a)+'->'+tot(b)+' at '+b.t+'s');
  const scoreChanged=(a.a+'|'+a.b)!==(b.a+'|'+b.b);
  if(d===1){completed++;if(!scoreChanged)why.push('point completed but score unchanged at '+b.t+'s');}
  if(d===0&&scoreChanged)why.push('score changed without a completed point at '+b.t+'s');}
 const secs=x=>{const m=/(\d+):(\d+)/.exec(x.clock||'');return m?+m[1]*60+ +m[2]:NaN};
 if(samples.length&&!(secs(samples[samples.length-1])>secs(samples[0])))why.push('demo clock did not advance');
 const phases=new Set(samples.map(x=>x.phase));if(!phases.has('Rally')||!phases.has('Between points'))why.push('phases seen: '+[...phases].join(', '));
 if(completed<2)why.push('only '+completed+' completed point(s)');
 return {ok:!why.length,completed,why};
}
// Diagnosis only: names why a rally run failed. It never turns a failure into a pass, and no threshold depends on it.
// The app adds at most 0.25 s of match time per frame, so every frame longer than 250 ms loses time, whatever the average frame rate.
// capLimit: the most the demo clock could advance over the run, from the recorded frame intervals (sum of min(250 ms, interval)) / wall time.
// suspended: the app says the match clock is stopped (pause, roof, rain, match end), or the page is hidden, lost its graphics context or the scene failed.
// starved: the demo clock ran below 0.9 of real time and the frame cap explains it (capLimit below 0.9 and within 0.1 of the observed ratio).
// incoherent: points or score moved in an impossible way. stalled: none of these, yet the rally did not progress.
const SUSPENDED_PHASES=['Paused','Roof moving','Rain delay','Match complete'];
function classifyRally(samples,verdict){
 const first=samples[0]||{},last=samples[samples.length-1]||{};
 const wall=Number.isFinite(last.wallMs-first.wallMs)?(last.wallMs-first.wallMs)/1000:(last.t-first.t)||0;
 const secs=x=>{const m=/(\d+):(\d+)/.exec(x.clock||'');return m?+m[1]*60+ +m[2]:NaN};
 const per=v=>wall>0&&Number.isFinite(v)?+(v/wall).toFixed(2):null;
 const fps=per(last.frames-first.frames),ratio=per(secs(last)-secs(first)),capLimit=per((last.capMs-first.capMs)/1000);
 // The first sample's interval covers loading before the measurement window, so it is left out.
 const maxGapMs=Math.max(0,...samples.slice(1).map(x=>x.gapMs||0));
 const reasons=[...new Set(samples.flatMap(x=>[SUSPENDED_PHASES.includes(x.phase)?'phase '+x.phase:null,x.live==='Match clock paused'?'live line: Match clock paused':null,x.hidden?'page hidden':null,x.ctxLost?'graphics context lost':null,x.sceneFailed?'scene failed':null]).filter(Boolean))];
 let kind;
 if(verdict.ok)kind='coherent';
 else if(reasons.length)kind='suspended';
 else if(ratio!==null&&capLimit!==null&&ratio<0.9&&capLimit<0.9&&ratio>=capLimit-0.1)kind='starved';
 else if(verdict.why.some(w=>/jumped|without a completed point|score unchanged/.test(w)))kind='incoherent';
 else kind='stalled';
 return {kind,reasons,fps,ratio,capLimit,maxGapMs};
}
function classifierSelfTest(){
 const run=(n,f)=>Array.from({length:n},(_,i)=>f(i));const clk=s=>'Demo elapsed '+Math.floor(s/60)+':'+two(s%60);
 const base=i=>({t:i*2,wallMs:i*2000,phase:i%2?'Rally':'Between points',a:'15',b:'0',pts:[1,0],clock:clk(i*2),frames:i*120,gapMs:17,capMs:i*2000,ctxLost:0,hidden:false,live:'',sceneFailed:false});
 const cases={
  coherent:run(6,i=>({...base(i),pts:[Math.floor(i/2),0],a:['0','15','30'][Math.floor(i/2)]})),
  'starved (0.5 fps)':run(6,i=>({...base(i),frames:i,gapMs:2000,capMs:i*250,clock:clk(Math.floor(i*0.25))})),
  'starved (4.5 fps, uneven frames)':run(6,i=>({...base(i),frames:i*9,gapMs:450,capMs:i*1620,clock:clk(Math.floor(i*2*0.81))})),
  stalled:run(6,i=>base(i)),
  'stalled (clock slow, frames fine)':run(6,i=>({...base(i),clock:clk(i)})),
  incoherent:run(6,i=>({...base(i),pts:[i*2,0]})),
  suspended:run(6,i=>({...base(i),phase:'Paused',live:'Match clock paused',clock:clk(0)}))};
 const bad=[];for(const [name,s] of Object.entries(cases)){const want=name.split(' ')[0],got=classifyRally(s,rallyCoherent(s)).kind;if(got!==want)bad.push(name+' classified as '+got)}
 return bad;
}
const snapshot=p=>p.evaluate(()=>window.__f75QA?.snapshot());
// Page errors and failed local requests for a page in its own context (the main context has its own listeners).
function watch(q){const w={errors:[],missing:[]};q.on('pageerror',e=>w.errors.push(String(e)));
 q.on('response',r=>{if(r.url().startsWith(cfg.baseURL)&&r.status()>=400)w.missing.push(r.status()+' '+r.url())});
 q.on('requestfailed',r=>{if(r.url().startsWith(cfg.baseURL)&&!/(ERR_ABORTED|cancelled|canceled)/i.test(r.failure()?.errorText||''))w.missing.push(r.url()+' '+r.failure()?.errorText)});return w;}
const check=(ok,msg)=>assert.ok(ok,msg);
const png=b=>PNG.sync.read(b);
function diff(a,b){
 a=png(a);b=png(b);check(a.width===b.width&&a.height===b.height,'Screenshot sizes differ');
 let n=0,m=0;for(let i=0;i<a.data.length;i+=16){m++;if(Math.max(...[0,1,2].map(j=>Math.abs(a.data[i+j]-b.data[i+j])))>24)n++}return n/m;
}
function varied(b){
 const p=png(b), colours=new Set();let lo=255,hi=0;
 for(let i=0;i<p.data.length;i+=68){const r=p.data[i],g=p.data[i+1],v=p.data[i+2];lo=Math.min(lo,r,g,v);hi=Math.max(hi,r,g,v);colours.add((r>>4)*256+(g>>4)*16+(v>>4));}
 return colours.size>=20&&hi-lo>=50;
}
function writeReport(){
 fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({version:cfg.version,commit:COMMIT,tools,expected:profiles.length*cases.length,results},null,2));
 const expected=profiles.length*cases.length,count=st=>results.filter(x=>x.status===st).length;
 const pass=count('PASS'),fail=count('FAIL'),blocked=count('BLOCKED'),other=results.length-pass-fail-blocked,missing=expected-results.length;
 const esc=x=>String(x).replace(/\|/g,'\\|').replace(/[\r\n]+/g,' ').slice(0,700);
 const lines=['# SEATVISION QA — '+cfg.version,'Commit: '+(COMMIT||'unknown')+' · tested folder: '+tools.appDir,'Tools: '+JSON.stringify(tools),'**'+pass+'/'+expected+' passed; '+fail+' failed; '+blocked+' blocked; '+missing+' missing'+(other?'; '+other+' other':'')+'.**','', '| Profile | Test | Result | Evidence |','|---|---|---|---|',...results.map(x=>'| '+[x.profile,x.test,x.status,x.detail].map(esc).join(' | ')+' |'),'','Physical iPhone GPU/FPS, real network loading, exact venue/roof accuracy, human visual quality, commercial rights: UNVERIFIED. Screenshot comparisons are diagnostic, not approved golden baselines.','',pass===expected&&results.length===expected?'READY FOR F77 — physical-device acceptance only.':'HOLD — investigate failures and missing checks before further features.'];
 const md=lines.join('\n')+'\n';fs.writeFileSync(path.join(out,'summary.md'),md);
}
async function run(profile){
 let browser,ctx,p,boot=false,errors=[],missing=[],entryStart=0,drawTime=null;
 const dir=path.join(out,profile.name);fs.mkdirSync(dir,{recursive:true});
 const loc=s=>p.locator(s);
 const shot=async name=>{const b=await loc(S.screen).screenshot({timeout:B.captureTimeoutMs});fs.writeFileSync(path.join(dir,name+'.png'),b);check(varied(b),'Canvas appears blank or nearly uniform');return b;};
 const state=async()=>{const s=await snapshot(p);check(s&&/^WebGL [12]$/.test(s.renderer)&&s.draws>0&&s.firstSeatDrawMs!==null,'No verified WebGL seat draw: '+JSON.stringify(s));return s;};
 async function enter(){
  if(boot)return;
  entryStart=Date.now();
  await p.waitForFunction(()=>window.__f75QA?.snapshot().landingReadyMs!==null&&window.__f75QA?.snapshot().landingReadyMs!==undefined,null,{timeout:B.bootTimeoutMs});
  await loc(S.entry).click();
  await p.waitForFunction(()=>document.querySelector('#landing').hidden&&(document.querySelector('#boot').hidden||window.__wimbledonSceneFailed),null,{timeout:B.bootTimeoutMs});
  boot=true;
  check(!await p.evaluate(()=>!!window.__wimbledonSceneFailed),'3D scene failed; fallback is not a pass');
  await p.waitForFunction(()=>{const s=window.__f75QA?.snapshot();return s?.firstSeatDrawMs!==null&&s?.firstSeatDrawMs!==undefined&&s.draws>0},null,{timeout:12000});
  drawTime=(await state()).firstSeatDrawMs;
 }
 async function ensure(){
  if(!boot)await enter();
  await state();
 }
 async function pause(){
  if(await loc(S.pause).getAttribute('aria-label')==='Pause rally')await loc(S.pause).click();
  await delay(p,400);
 }
 async function returnToCanvas(){
  await p.evaluate(()=>window.scrollTo(0,0));
  await loc(S.screen).scrollIntoViewIfNeeded();
  await delay(p,250);
 }
 async function seat(n){
  await loc(S.change).click();
  await loc(S.map).waitFor({state:'visible'});
  const x=loc(S.map+' [data-gangway="'+n+'"]');
  check(await x.count()===1,'Gangway '+n+' missing or duplicated');
  await x.evaluate(e=>e.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'}));
  if(profile.options.hasTouch)await x.evaluate(e=>{
   const r=e.getBoundingClientRect(), theatre=document.querySelector('#theatre').getBoundingClientRect();
   const top=Math.max(0,theatre.bottom)+12,bottom=innerHeight-12;
   if(bottom>top&& (r.top<top||r.bottom>bottom))window.scrollBy(0,(r.top+r.bottom-top-bottom)/2);
  });
  await delay(p,350);
  const point=await x.evaluate(e=>{
   const poly=e.querySelector('polygon'), r=poly.getBoundingClientRect();
   for(const y of [.5,.3,.7,.15,.85])for(const x of [.5,.3,.7,.15,.85]){
    const px=r.left+r.width*x,py=r.top+r.height*y;
    if(px<0||py<0||px>=innerWidth||py>=innerHeight)continue;
    if(document.elementFromPoint(px,py)?.closest('[data-gangway]')===e)return {x:px,y:py};
   }return null;
  });
  check(point,'Gangway '+n+' has no visible, hittable polygon point (map may be obstructed)');
  if(profile.options.hasTouch)await p.touchscreen.tap(point.x,point.y);else await p.mouse.click(point.x,point.y);
  await p.waitForFunction(n=>document.querySelector('#gangway')?.value===String(n)&&document.querySelector('#map [data-gangway="'+n+'"]')?.getAttribute('aria-pressed')==='true',n);
  check((await loc(S.seat).innerText()).includes(String(n)),'Seat label did not change to '+n);
  await returnToCanvas();
  await delay(p,850);
 }
 async function runCase(name,fn){
  const t=Date.now();let status='PASS',detail='';
  try{detail=String(await fn()??'Assertions passed');}catch(e){status='FAIL';detail=String(e.stack||e).slice(0,1600);try{await p?.screenshot({path:path.join(dir,'failure-'+(results.length+1)+'.png'),timeout:5000});}catch{}}
  results.push({profile:profile.name,test:name,status,detail,ms:Date.now()-t});console.log(profile.name,status,name,detail);writeReport();
 }
 try{
  browser=await profile.type.launch(profile.launch||{});tools.browsers[profile.name]=browser.version();
  ctx=await browser.newContext({...profile.options,reducedMotion:'reduce',acceptDownloads:true});
  p=await ctx.newPage();p.setDefaultTimeout(8000);p.setDefaultNavigationTimeout(30000);
  p.on('pageerror',e=>errors.push(String(e)));
  p.on('response',r=>{if(r.url().startsWith(cfg.baseURL)&&r.status()>=400)missing.push(r.status()+' '+r.url())});
  p.on('requestfailed',r=>{if(r.url().startsWith(cfg.baseURL)&&!/(ERR_ABORTED|cancelled|canceled)/i.test(r.failure()?.errorText||''))missing.push(r.url()+' '+r.failure()?.errorText)});
  let landingMs=null,navError=null;
  try{const t=Date.now();await p.goto(cfg.baseURL+cfg.entry,{waitUntil:'domcontentloaded'});await loc(S.entry).waitFor({state:'visible'});await p.locator('#landing img').first().evaluate(e=>e.decode());landingMs=Date.now()-t;}catch(e){navError=String(e);}
  await runCase(cases[0],async()=>{check(!navError,navError);check(landingMs<B.landingMs,'Landing '+landingMs+' ms exceeds '+B.landingMs);const a=await p.evaluate(()=>({w:innerWidth,sw:document.documentElement.scrollWidth,h:innerHeight,r:document.querySelector('#landing').getBoundingClientRect().height}));check(a.sw<=a.w+1&&a.r<=a.h+2,JSON.stringify(a));return landingMs+' ms; '+JSON.stringify(a)});
  await runCase(cases[1],async()=>{const a=await readClock(p);await delay(p,2100);const b=await readClock(p);check(b.reduce,'Profile is not in reduced motion');check(!b.secondVisible,'Reduced motion: second hand should be hidden');check(angleNear(b.h,((b.local.h%12)+b.local.m/60)*30,0.6)&&angleNear(b.m,b.local.m*6,0.6),'Hands do not show device local time: '+JSON.stringify(b));check(/^\d\d:\d\d:\d\d$/.test(b.text)&&b.text!==a.text,'Digital time did not advance: '+a.text+' -> '+b.text);return 'Reduced motion: second hand hidden by design; hour/minute hands match device local time; digital time '+a.text+' -> '+b.text});
  await runCase(cases[2],async()=>{const base=appDir;const man=JSON.parse(fs.readFileSync(path.join(base,cfg.runtimeManifest)));let n=0;for(const [f,v] of Object.entries(man)){const b=fs.readFileSync(path.join(base,f));check(b.length===v.bytes&&crypto.createHash('sha256').update(b).digest('hex')===v.sha256,'Manifest mismatch '+f);n++}check(fs.readFileSync(path.join(root,'VERSION'),'utf8').trim()===cfg.version,'VERSION mismatch');const id=await p.evaluate(()=>window.__svBuild);check(id?.version===cfg.version&&(!process.env.GITHUB_SHA||id.commit===process.env.GITHUB_SHA),'Build identity mismatch');return n+' manifest entries verified; build identity '+JSON.stringify(id)});
  await runCase(cases[3],async()=>{await enter();try{await p.waitForFunction(()=>{const s=window.__f75QA?.snapshot();return s&&(s.seatCompleteMs!==null||s.seatDegradedMs!==null)},null,{timeout:B.completeTimeoutMs});}catch{}const s=await snapshot(p);fs.writeFileSync(path.join(dir,'startup-profile.json'),JSON.stringify(s,null,2));const evidence=JSON.stringify({firstDraw:s.firstSeatDrawMs,landing:s.landingReadyMs,complete:s.seatCompleteMs,combined:s.combinedUsableMs,assets:s.spectatorAssets,renderer:s.rendererInfo,phases:s.phases});check(s.combinedUsableMs!==null&&s.combinedUsableMs<B.seatDrawMs,'Combined usable seat gate '+B.seatDrawMs+' ms: '+evidence);return evidence});
  await runCase(cases[4],async()=>{await ensure();await pause();const s=await state();await shot('initial-canvas');return s.renderer+', '+s.draws+' draws; nonuniform screenshot'});
  await runCase(cases[5],async()=>{await ensure();await delay(p,1200);check(!errors.length&&!missing.length,JSON.stringify({errors,missing}));return 'No observed page errors or failed local requests so far'});
  await runCase(cases[6],async()=>{await ensure();const orig=profile.options.viewport;try{await p.setViewportSize({width:orig.height,height:orig.width});await delay(p,600);for(const size of [null,orig]){if(size){await p.setViewportSize(size);await delay(p,600)}const a=await p.evaluate(()=>({w:innerWidth,sw:document.documentElement.scrollWidth,c:document.querySelector('#screen').getBoundingClientRect().toJSON()}));check(a.sw<=a.w+2&&a.c.width>0&&a.c.height>0,JSON.stringify(a));await shot(size?'portrait-restored':'rotated')}}finally{await p.setViewportSize(orig)}return 'Viewport swap and return; canvas remains nonblank'});
  await runCase(cases[7],async()=>{await ensure();await returnToCanvas();const bad=[];for(const s of [S.plus,S.minus,S.reset,S.change,S.ticket,'#explore',S.sound,S.pause]){const b=await loc(s).boundingBox(),v=p.viewportSize();const overlay=[S.plus,S.minus,S.reset,S.sound,S.pause].includes(s);if(!b||b.width<B.tapTargetPx||b.height<B.tapTargetPx||(overlay&&(b.x<0||b.y<0||b.x+b.width>v.width+1||b.y+b.height>v.height+1)))bad.push({selector:s,box:b,overlay})}check(!bad.length,JSON.stringify(bad));return 'Eight primary controls at least '+B.tapTargetPx+' CSS px; overlay controls fully inside viewport'});
  await runCase(cases[8],async()=>{await ensure();await p.addScriptTag({path:require.resolve('axe-core/axe.min.js')});const a=await p.evaluate(async()=>await axe.run({runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}}));fs.writeFileSync(path.join(dir,'axe.json'),JSON.stringify(a,null,2));check(!a.violations.length,JSON.stringify(a.violations.map(v=>({id:v.id,impact:v.impact,nodes:v.nodes.map(n=>n.target)}))));return 'No axe violations in tested rules'});
  await runCase(cases[9],async()=>{await ensure();const measure=()=>p.evaluate(()=>({dom:document.querySelectorAll('*').length,heap:performance.memory?.usedJSHeapSize??null}));const a=await measure();for(let i=0;i<4;i++){await loc(S.ticket).click({timeout:B.captureTimeoutMs});await loc(S.ticketDialog).waitFor({state:'visible',timeout:B.captureTimeoutMs});await loc(S.ticketClose).click();await loc(S.ticketDialog).waitFor({state:'hidden',timeout:B.captureTimeoutMs});await returnToCanvas();await loc(S.plus).click();await loc(S.reset).click();}await delay(p,500);const b=await measure();check(b.dom-a.dom<=B.domGrowthNodes,'DOM growth '+(b.dom-a.dom));if(a.heap!==null&&b.heap!==null)check(b.heap-a.heap<=B.heapGrowthBytes,'Heap growth '+(b.heap-a.heap));return JSON.stringify({before:a,after:b,heap:a.heap===null?'UNVERIFIED: unsupported API':'browser estimate only'})});
  await runCase(cases[10],async()=>{await ensure();await pause();await loc(S.reset).click();await delay(p);const a=await shot('zoom-base');await loc(S.plus).click();await delay(p);const b=await shot('zoom-in');await loc(S.minus).click();await delay(p);const c=await shot('zoom-out');await loc(S.reset).click();await delay(p);const d=await shot('zoom-reset');check(diff(a,b)>B.screenshotChangedFraction&&diff(b,c)>B.screenshotChangedFraction,'Zoom image unchanged');check(diff(a,d)<diff(a,b),'Reset did not restore closer view');return 'Visual differences confirm zoom and reset'});
  await runCase(cases[11],async()=>{await ensure();await returnToCanvas();await pause();await loc(S.reset).click();await delay(p);
   const b=await loc(S.screen).evaluate(e=>{
    const r=e.getBoundingClientRect();
    for(const y of [.48,.35,.6,.25,.7])for(const x of [.25,.4,.15,.5]){
     const a={x:r.left+r.width*x,y:r.top+r.height*y},b={x:a.x+r.width*.25,y:a.y+r.height*.07};
     if([a,b].every(q=>document.elementFromPoint(q.x,q.y)===e))return {a,b};
    }return null;
   });
   check(b,'No unobstructed drag path on canvas');
   await p.evaluate(()=>{window.__qaPointerEvidence=[];const e=document.querySelector('#screen');for(const type of ['pointerdown','pointermove','pointerup'])e.addEventListener(type,x=>{if(window.__qaPointerEvidence.length<100)window.__qaPointerEvidence.push({type:x.type,pointerType:x.pointerType,trusted:x.isTrusted})},{capture:true});});
   const a=await shot('drag-before');
   await p.mouse.move(b.a.x,b.a.y);await p.mouse.down();try{await p.mouse.move(b.b.x,b.b.y,{steps:12});}finally{await p.mouse.up();}
   await delay(p);const c=await shot('drag-after'),events=await p.evaluate(()=>window.__qaPointerEvidence);
   check(events.some(e=>e.type==='pointerdown'&&e.trusted)&&events.some(e=>e.type==='pointermove'&&e.trusted),'No trusted canvas pointer events: '+JSON.stringify(events));
   check(diff(a,c)>B.screenshotChangedFraction,'Drag did not visibly change view; events '+JSON.stringify(events));
   await loc(S.reset).click();return 'Trusted emulated mouse pointer drag changed view; physical touch drag UNVERIFIED (WebKit has no touch-move API)'});
  await runCase(cases[12],async()=>{await ensure();await seat(204);await seat(108);return 'Map selects two distinct gangways and updates seat label'});
  await runCase(cases[13],async()=>{await ensure();await seat(108);
   const card=async()=>({line:(await loc(S.seat).innerText()).trim(),price:(await loc('#price').innerText()).trim(),book:(await loc(S.ticket).innerText()).trim()});
   const ticket=async()=>{await loc(S.ticket).click({timeout:B.captureTimeoutMs});await loc(S.ticketDialog).waitFor({state:'visible',timeout:B.captureTimeoutMs});check((await loc(S.ticketDialog+' a').evaluateAll(es=>es.map(e=>e.href))).includes(cfg.officialTicketURL),'Official link absent from preview');await loc(S.ticketClose).click();await loc(S.ticketDialog).waitFor({state:'hidden',timeout:B.captureTimeoutMs});};
   const a=await card();check(/Gangway 108/.test(a.line)&&/£\d/.test(a.price),'Seat card incomplete: '+JSON.stringify(a));
   await ticket();const b=await card();check(/View sample/.test(b.book),'Sample ticket not saved: '+b.book);check(b.line===a.line&&b.price===a.price,'Card changed after ticket: '+JSON.stringify({a,b}));
   await ticket();
   const rec=loc('#f28Results [data-rec="0"]');check(await rec.count()===1,'No recommendation offered');await rec.scrollIntoViewIfNeeded();const want=(await rec.locator('b').innerText()).match(/Gangway (\d+) · Row ([A-Z]+)/);check(want,'Recommendation label unreadable');await rec.click();await p.waitForFunction(g=>document.querySelector('#gangway')?.value===g,want[1]);check((await loc(S.seat).innerText()).includes('Gangway '+want[1]+' · Row '+want[2]),'Recommendation did not land on '+want[0]);
   await loc('[data-court="no1"]').click();await p.waitForFunction(()=>/No\.1/.test(document.querySelector('#cardLevel')?.textContent||''),null,{timeout:15000});const n1=(await loc(S.seat).innerText()).trim();
   await loc('[data-court="cc"]').click();await p.waitForFunction(()=>/Centre Court/.test(document.querySelector('#cardLevel')?.textContent||''),null,{timeout:15000});await returnToCanvas();
   return JSON.stringify({seat:a.line,price:a.price,saved:b.book,reopened:true,recommended:want[0],no1:n1})});
  await runCase(cases[14],async()=>{await ensure();const a=await loc(S.sound).getAttribute('aria-pressed');await loc(S.sound).click();const b=await loc(S.sound).getAttribute('aria-pressed');await loc(S.sound).click();check(a!==b&&a===await loc(S.sound).getAttribute('aria-pressed'),'Sound state did not toggle');return 'Mute state toggles; audible quality UNVERIFIED'});
  await runCase(cases[15],async()=>{await ensure();const a=await loc(S.pause).getAttribute('aria-label');await loc(S.pause).click();const b=await loc(S.pause).getAttribute('aria-label');await loc(S.pause).click();check(a!==b&&a===await loc(S.pause).getAttribute('aria-label'),'Playback state did not toggle');return 'Playback control state toggles'});
  await runCase(cases[16],async()=>{await ensure();check(await loc(S.official).getAttribute('href')===cfg.officialTicketURL,'Wrong official URL');check(await loc(S.officialMap).getAttribute('href')===cfg.officialTicketURL,'Wrong map ticket URL');try{await loc(S.ticket).click({timeout:B.captureTimeoutMs});await loc(S.ticketDialog).waitFor({state:'visible',timeout:B.captureTimeoutMs});check((await loc(S.ticketDialog+' a').evaluateAll(es=>es.map(e=>e.href))).includes(cfg.officialTicketURL),'Official link absent from preview')}finally{if(await loc(S.ticketDialog).isVisible()){await loc(S.ticketClose).click({timeout:B.captureTimeoutMs});await loc(S.ticketDialog).waitFor({state:'hidden',timeout:B.captureTimeoutMs});}await returnToCanvas()}return 'Preview and official destination; no purchase attempted'});
  for(let i=0;i<cfg.views.length;i++){const n=cfg.views[i];await runCase(cases[17+i],async()=>{await ensure();if(await loc(S.ticketDialog).isVisible()){await loc(S.ticketClose).click({timeout:B.captureTimeoutMs});await loc(S.ticketDialog).waitFor({state:'hidden',timeout:B.captureTimeoutMs});}await pause();await seat(n===108?204:108);const a=await shot('reference-for-'+n);await seat(n);const b=await shot('view-'+n);const d=diff(a,b);check(d>B.screenshotChangedFraction,'Different seats have indistinguishable screenshots: '+d);return 'Different seat image '+(d*100).toFixed(2)+'% changed; no approved golden baseline'});}
  await runCase(cases[20],async()=>{const c2=await browser.newContext({...profile.options,timezoneId:'America/New_York',reducedMotion:'no-preference'});try{const q=await c2.newPage();const w=watch(q);
   // Fake clock also freezes animation frames, so the zone button is clicked with dispatchEvent (no actionability wait).
   await q.clock.install({time:new Date('2027-06-28T03:59:56Z')});
   await q.goto(cfg.baseURL+cfg.entry,{waitUntil:'domcontentloaded'});await q.locator('#ldTime').waitFor({state:'attached'});await q.clock.runFor(1000);
   const a=await readClock(q);check(!a.reduce&&a.secondVisible,'Normal motion: second hand not visible '+JSON.stringify(a));check(a.text.startsWith('23:59:'),'Not showing device local time (New York): '+a.text);
   await q.clock.runFor(4000);const b=await readClock(q);check(b.text.startsWith('00:00:'),'Midnight rollover failed: '+a.text+' -> '+b.text);
   const sec=b.local.s;check(angleNear(b.s,sec*6,9)&&angleNear(b.m,(b.local.m+sec/60)*6,1)&&angleNear(b.h,((b.local.h%12)+b.local.m/60+sec/3600)*30,1),'Hands wrong after rollover: '+JSON.stringify(b));check(a.s!==b.s,'Second hand did not move');
   await q.locator('#ldZone').dispatchEvent('click');await q.clock.runFor(600);const c=await readClock(q);check(c.text.startsWith('05:00:'),'Wimbledon time is not London time: '+c.text);await q.locator('#ldZone').dispatchEvent('click');await q.clock.runFor(600);
   await q.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'))});const h1=await readClock(q);await q.clock.runFor(10000);const h2=await readClock(q);check(h1.text===h2.text&&h1.h===h2.h&&h1.m===h2.m&&h1.s===h2.s,'Clock kept updating while the tab was hidden: '+h1.text+' -> '+h2.text);
   await q.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>false});document.dispatchEvent(new Event('visibilitychange'))});await q.clock.runFor(300);const r=await readClock(q);
   const want=two(r.local.h)+':'+two(r.local.m)+':'+two(r.local.s);check(r.text===want,'After resume shows '+r.text+', expected '+want);
   check(!w.errors.length&&!w.missing.length,'Page errors or failed local requests: '+JSON.stringify(w));
   return JSON.stringify({local:a.text+' -> '+b.text,london:c.text,hiddenFrozen:h1.text+' -> '+h2.text,resumed:r.text,pageErrors:0,failedRequests:0})}finally{await c2.close()}});
  await runCase(cases[21],async()=>{const c3=await browser.newContext({...profile.options,reducedMotion:'no-preference'});try{
   await c3.addInitScript(()=>{const A=window.__qaAudio={src:0,speech:0,ctx:[]};const st=AudioBufferSourceNode.prototype.start;AudioBufferSourceNode.prototype.start=function(...x){A.src++;return st.apply(this,x)};if(window.speechSynthesis){const sp=speechSynthesis.speak.bind(speechSynthesis);speechSynthesis.speak=u=>{A.speech++;return sp(u)}}const AC=window.AudioContext;if(AC){window.AudioContext=function(...x){const c=new AC(...x);A.ctx.push(c);return c};window.AudioContext.prototype=AC.prototype;}const F=window.__qaFrames={n:0,last:0,gap:0,cap:0,ctxLost:0};const tick=t=>{if(F.last){const d=t-F.last;if(d>F.gap)F.gap=d;F.cap+=Math.min(250,d)}F.last=t;F.n++;requestAnimationFrame(tick)};requestAnimationFrame(tick);document.addEventListener('webglcontextlost',()=>F.ctxLost++,true);});
   const q=await c3.newPage();const w=watch(q);await q.goto(cfg.baseURL+cfg.entry,{waitUntil:'domcontentloaded'});await q.locator(S.entry).click();
   await q.waitForFunction(()=>{const s=window.__f75QA?.snapshot();return s?.firstSeatDrawMs!==null&&s?.firstSeatDrawMs!==undefined},null,{timeout:B.bootTimeoutMs});
   check(await q.locator(S.pause).getAttribute('aria-label')==='Pause rally','Normal motion: rally did not start playing');
   await q.locator(S.sound).click();check(await q.locator(S.sound).getAttribute('aria-pressed')==='true','Sound did not turn on');
   const sample=t=>q.evaluate(t=>{const g=id=>(document.getElementById(id)?.textContent||'').replace(/\s+/g,' ').trim();const m=/Points (\d+) \/ (\d+)/.exec(g('f49StatsText'));const A=window.__qaAudio;const F=window.__qaFrames,gap=Math.round(F.gap);F.gap=0;return {t,phase:g('f48Phase'),a:g('f48ScoreA'),b:g('f48ScoreB'),pts:m?[+m[1],+m[2]]:null,clock:g('f59Clock'),src:A.src,speech:A.speech,ctx:A.ctx.map(c=>c.state),frames:F.n,gapMs:gap,capMs:Math.round(F.cap),wallMs:Math.round(performance.now()),ctxLost:F.ctxLost,hidden:document.hidden,live:g('f59Live'),sceneFailed:!!window.__wimbledonSceneFailed}},t);
   const samples=[];const t0=Date.now();
   while(Date.now()-t0<90000){samples.push(await sample(Math.round((Date.now()-t0)/1000)));if(rallyCoherent(samples).completed>=2&&samples.length>=3)break;await delay(q,2000);}
   const v=rallyCoherent(samples);fs.writeFileSync(path.join(dir,'live-rally-samples.json'),JSON.stringify(samples,null,1));
   const cls=classifyRally(samples,v);
   check(v.ok,'Rally not coherent ['+cls.kind+(cls.reasons.length?': '+cls.reasons.join(', '):'')+'; '+cls.fps+' fps, demo/wall '+cls.ratio+', frame-cap limit '+cls.capLimit+', longest frame '+cls.maxGapMs+' ms]: '+v.why.join('; ')+' · samples in live-rally-samples.json');
   const selfTest=classifierSelfTest();check(!selfTest.length,'Classifier self-test failed: '+selfTest.join('; '));
   const first=samples[0],last=samples[samples.length-1];check(last.ctx.includes('running')&&last.src>first.src,'No sound events during the rally: '+JSON.stringify({first,last}));
   const stuck=samples.map(x=>({...x,pts:samples[0].pts,a:samples[0].a,b:samples[0].b}));const backward=samples.map((x,i)=>({...x,pts:[Math.max(0,3-i),0]}));const silent=samples.map((x,i)=>i?{...x,a:samples[0].a,b:samples[0].b}:x);
   // Checker self-test: synthetic sequences derived from the recorded samples, not a broken app build.
   check(!rallyCoherent(stuck).ok&&!rallyCoherent(backward).ok&&!rallyCoherent(silent).ok,'Checker self-test: a synthetic broken sequence was accepted');
   await q.locator(S.pause).click();await delay(q,600);const p1=await sample(0);await delay(q,12000);const p2=await sample(12);
   check(JSON.stringify([p1.pts,p1.a,p1.b,p1.clock])===JSON.stringify([p2.pts,p2.a,p2.b,p2.clock]),'App control: paused rally still advanced '+JSON.stringify({p1,p2}));
   check(!w.errors.length&&!w.missing.length,'Page errors or failed local requests: '+JSON.stringify(w));
   return JSON.stringify({completedPoints:v.completed,seconds:last.t,diagnosis:{kind:cls.kind,fps:cls.fps,demoWallRatio:cls.ratio,frameCapLimit:cls.capLimit,longestFrameMs:cls.maxGapMs,contextLost:last.ctxLost,hiddenSeen:samples.some(x=>x.hidden),liveLine:last.live},classifierSelfTest:'7 synthetic runs classified correctly (coherent; starved at 0.5 fps and at 4.5 fps with uneven frames; stalled with and without a slow clock; incoherent; suspended)',score:last.a+' / '+last.b,stats:last.pts,audio:{bufferStarts:last.src-first.src,speechCalls:last.speech,context:last.ctx},checkerSelfTest:'3 synthetic sequences derived from the samples (score stuck, points backwards, scoreboard not updating) rejected; not a broken app build',appControl:'paused rally unchanged for 12 s',pageErrors:0,failedRequests:0,note:'Chromium audio events only: sound sources started and context running; audible output, sound-to-event sync and iOS behaviour UNVERIFIED'})}finally{await c3.close()}});
  if(errors.length||missing.length){const r=results.find(x=>x.profile===profile.name&&x.test===cases[5]);r.status='FAIL';r.detail=JSON.stringify({errors,missing}).slice(0,1600);writeReport();}
 }catch(e){
  const recorded=new Set(results.filter(x=>x.profile===profile.name).map(x=>x.test));
  for(const name of cases)if(!recorded.has(name))results.push({profile:profile.name,test:name,status:'BLOCKED',detail:'Browser/test infrastructure: '+String(e),ms:0});
  writeReport();
 }finally{await ctx?.close().catch(()=>{});if(browser&&drawTime!==null){try{await profileFirstRender(browser,profile,cfg,dir);}catch(e){console.error(profile.name+' F83.5 RENDER DIAGNOSIS INCOMPLETE '+String(e));}}await browser?.close().catch(()=>{});}
}
(async()=>{for(const p of profiles)await run(p);writeReport();if(results.length!==profiles.length*cases.length||results.some(x=>x.status!=='PASS'))process.exitCode=1;})().catch(e=>{console.error(e);writeReport();process.exitCode=1});
