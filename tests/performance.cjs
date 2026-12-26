'use strict'
// Usage: node tests/performance.cjs <PRISM-D-server[.exe]> <model.glb> <new-output-dir> [runs=3]
// CHROME_PATH selects the browser; otherwise the installed Chrome is used.
// PRISM_BENCH_QUERY adds one key=value pair to the page URL, for example preview=1.
// Every run uses a new data folder, server and Chrome profile. The output folder
// receives report.json and one screenshot per run, never the model.
const assert=require('node:assert/strict')
const {spawn}=require('node:child_process')
const {createHash}=require('node:crypto')
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')

const WAIT=30000,LOAD=180000
const IDLE_SECONDS=4,SPIN_SECONDS=5,REFRESH_SECONDS=1
const windows=process.platform==='win32'
const MODEL='benchmark.glb'
const log=(...a)=>console.log('[performance]',...a)
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const digest=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const MB=n=>n==null?'n/a':(n/1048576).toFixed(1)+' MB'
const round=n=>Math.round(n*100)/100

function within(promise,ms,label){
 let t
 return Promise.race([promise,new Promise((_,reject)=>{t=setTimeout(()=>reject(Error('timeout: '+label)),ms)})]).finally(()=>clearTimeout(t))
}

function median(values){
 const v=values.filter(Number.isFinite).sort((a,b)=>a-b),m=v.length>>1
 return v.length?round(v.length%2?v[m]:(v[m-1]+v[m])/2):null
}

// Messages from Node and Playwright can contain local paths.
const secrets=[]
function clean(error){
 let s=String(error?.message??error)
 for(const [value,label] of secrets){
  if(!value)continue
  for(const form of new Set([value,value.replaceAll('\\','/'),value.replaceAll('\\','\\\\')]))
   s=s.replace(new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'gi'),()=>label)
 }
 return s
}

// Undo steps of the current run, executed in reverse order on every exit path.
let undo=[],cleaning=null
const problems=[]
function cleanup(){
 return cleaning??=(async()=>{
  while(undo.length){
   try{await undo.pop()()}catch(e){problems.push('cleanup: '+clean(e))}
  }
 })().finally(()=>{cleaning=null})
}

// ---- server ----

async function startServer(binary,dataDir){
 const child=spawn(binary,['--no-open','--port','0','--idle-seconds','300','--data-dir',dataDir],{stdio:['ignore','pipe','pipe'],windowsHide:true})
 let base=null,output='',done=false
 const exited=new Promise(resolve=>{
  child.once('exit',code=>{done=true;resolve(code)})
  child.once('error',e=>{done=true;output+=e.message;resolve(null)})
 })
 undo.push(async()=>{
  if(done)return
  if(base){
   await fetch(new URL('/exit',base),{method:'POST',headers:{'X-Astra':'1'},signal:AbortSignal.timeout(5000)}).then(r=>r.body?.cancel(),()=>{})
   try{return await within(exited,10000,'server exit')}catch{}
  }
  child.kill('SIGKILL')
  await within(exited,10000,'server kill')
 })
 const url=new Promise((resolve,reject)=>{
  const read=chunk=>{
   if(base)return
   output+=chunk
   const m=/http:\/\/127\.0\.0\.1:\d+\//.exec(output)
   if(m)resolve(base=m[0])
  }
  child.stdout.setEncoding('utf8').on('data',read)
  child.stderr.setEncoding('utf8').on('data',read)
  exited.then(code=>reject(Error('server exited before it was ready ('+code+') '+output)))
 })
 return {base:await within(url,WAIT,'server startup'),pid:child.pid}
}

// ---- browser ----

async function startBrowser(){
 const {chromium}=require('playwright-core')
 const browser=await chromium.launch({
  headless:true,timeout:WAIT,
  ...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'}),
  // Playwright allows software WebGL by default. This benchmark must not use it.
  ignoreDefaultArgs:['--enable-unsafe-swiftshader'],
  args:[
   ...(windows?['--use-angle=d3d11']:[]),
   '--disable-background-networking','--no-proxy-server',
   // Block other hosts without request interception, which would slow every load.
   '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'
  ],
  handleSIGINT:false,handleSIGTERM:false,handleSIGHUP:false
 })
 // Never kill by process ID here: the ID may already belong to another program.
 undo.push(()=>within(browser.close(),15000,'browser close'))
 const cdp=await within(browser.newBrowserCDPSession(),WAIT,'browser CDP')
 const processes=async()=>(await within(cdp.send('SystemInfo.getProcessInfo'),WAIT,'process list')).processInfo
 return {browser,processes}
}

// Runs in the page before the app. Until one of its methods is called, it only forwards WebGL clears.
function pageTools(){
 // Keeps the library from opening the model by itself, so the click is a cold load.
 try{localStorage.setItem('astraBlank','1')}catch{return}
 const canvas=()=>document.querySelector('.A .stage canvas')
 // three.js clears the color of the canvas exactly once per render, before drawing.
 // Clears of render targets (such as the transmission pass) and other canvases do not count.
 let onRender=null
 const gl2=WebGL2RenderingContext.prototype,clear=gl2.clear
 gl2.clear=function(mask){
  if(onRender&&mask&this.COLOR_BUFFER_BIT&&this.canvas===canvas()&&this.getParameter(this.DRAW_FRAMEBUFFER_BINDING)===null)onRender(performance.now())
  return clear.call(this,mask)
 }
 function pixels(){
  const source=canvas(),w=200,h=Math.max(1,Math.round(w*source.height/source.width))
  const copy=document.createElement('canvas')
  copy.width=w;copy.height=h
  const context=copy.getContext('2d',{willReadFrequently:true})
  context.drawImage(source,0,0,w,h)
  const d=context.getImageData(0,0,w,h).data,colors=new Set()
  let covered=0,hash=2166136261
  for(let i=0;i<d.length;i+=4){
   for(let k=0;k<4;k++)hash=Math.imul(hash^d[i+k],16777619)
   if(d[i+3]<32)continue
   covered++
   colors.add((d[i]>>4)<<8|(d[i+1]>>4)<<4|d[i+2]>>4)
  }
  return {coverage:covered/(w*h),colors:colors.size,hash:hash>>>0}
 }
 // Resolves once a render of the model clicked next is verified to contain an image.
 // firstRenderMs is the start of that render. firstFrameMs is the end of its pixel
 // readback, which waits for the GPU, so a blank or unfinished frame never counts.
 function load(limit){
  return new Promise((resolve,reject)=>{
   let clicked=null,ready=null,last=null,gap=0,checking=false,done=false
   const armed=performance.now()
   const finish=(settle,value)=>{
    if(done)return
    done=true
    onRender=null
    removeEventListener('click',click,true)
    settle(value)
   }
   const click=e=>{
    if(!e.target.closest?.('.item'))return
    removeEventListener('click',click,true)
    clicked=last=performance.now()
   }
   addEventListener('click',click,true)
   const stats=()=>document.querySelector('.A .stats')?.textContent||''
   const visible=()=>{
    const c=canvas()
    return !!c&&!c.hidden&&c.getClientRects().length>0&&/三角形/.test(stats())
   }
   onRender=started=>{
    if(clicked===null||checking)return
    checking=true
    // The clear starts the render. This microtask runs right after the app's frame callback.
    queueMicrotask(()=>{
     checking=false
     if(done||!visible())return
     try{
      ready??=started
      const image=pixels(),now=performance.now()
      if(image.coverage<.002||image.colors<4)return
      gap=Math.max(gap,now-last)
      finish(resolve,{canvasReadyMs:ready-clicked,firstRenderMs:started-clicked,firstFrameMs:now-clicked,longestFrameGapMs:gap,coverage:image.coverage,colors:image.colors})
     }catch(e){finish(reject,e)}
    })
   }
   const tick=()=>{
    if(done)return
    const now=performance.now()
    if(now-armed>limit)return finish(reject,Error('model did not appear in time'))
    if(clicked!==null){
     gap=Math.max(gap,now-last);last=now
     if(/読込失敗|未取得|プレビュー画像のみ/.test(stats()))return finish(reject,Error('the viewer could not load the model'))
     if(ready===null&&visible())ready=now
    }
    requestAnimationFrame(tick)
   }
   requestAnimationFrame(tick)
  })
 }
 // Counts real renders of the model. A timer ends it, so it requests no frames itself.
 function frames(ms){
  return new Promise(resolve=>{
   const times=[],start=performance.now()
   onRender=now=>times.push(now)
   setTimeout(()=>{
    onRender=null
    const elapsed=performance.now()-start
    const gaps=times.slice(1).map((t,i)=>t-times[i]).sort((a,b)=>a-b)
    resolve({renders:times.length,fps:times.length*1000/elapsed,p95FrameMs:gaps[Math.floor((gaps.length-1)*.95)]??null,maxFrameMs:gaps.at(-1)??null})
   },ms)
  })
 }
 // Rate of animation frame callbacks, whether or not anything is drawn.
 function refresh(ms){
  return new Promise(resolve=>{
   let start=null,count=0
   const tick=now=>{
    if(start===null)start=now
    else count++
    if(now-start<ms)return requestAnimationFrame(tick)
    resolve(count*1000/(now-start))
   }
   requestAnimationFrame(tick)
  })
 }
 function details(){
  const values=Object.fromEntries([...document.querySelectorAll('.A .stats span')].map(s=>{
   const b=s.querySelector('b')
   return [s.textContent.slice(b.textContent.length),Number(b.textContent.replace(/[^0-9.]/g,''))]
  }))
  // Returns the app's own context, so no second one is created.
  const c=canvas(),gl=c.getContext('webgl2'),info=gl?.getExtension('WEBGL_debug_renderer_info')
  return {
   triangles:values['三角形'],textures:values['カラー画像'],bones:values['ボーン'],
   textured:!!document.querySelector('.A .modes button')?.classList.contains('on'),
   canvas:[c.width,c.height],
   renderer:gl?String(gl.getParameter(info?info.UNMASKED_RENDERER_WEBGL:gl.RENDERER)):null
  }
 }
 window.prismBench={pixels,load,frames,refresh,details}
}

// ---- Windows counters ----

// Scripts use single quotes only, so they survive command line quoting.
function powershell(script,ms){
 const exe=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
 const child=spawn(exe,['-NoProfile','-NonInteractive','-Command',script],{stdio:['ignore','pipe','pipe'],windowsHide:true})
 let out='',err='',running=true,signalReady
 const ready=new Promise(r=>{signalReady=r})
 const closed=new Promise(resolve=>{
  const end=()=>{running=false;signalReady();resolve()}
  child.once('close',end)
  child.once('error',e=>{err+=e.message;end()})
 })
 const kill=()=>{if(running)child.kill('SIGKILL')}
 undo.push(async()=>{if(running){kill();await within(closed,5000,'PowerShell exit')}})
 child.stdout.setEncoding('utf8').on('data',d=>{out+=d;if(/^ready\r?$/m.test(out))signalReady()})
 child.stderr.setEncoding('utf8').on('data',d=>{err+=d})
 const done=within(closed,ms,'PowerShell').finally(kill).then(()=>{
  const rows=out.split(/\r?\n/).filter(l=>/^[[{]/.test(l)).map(l=>JSON.parse(l))
  if(!rows.length)throw Error('PowerShell returned no data '+err.trim().slice(0,300))
  return rows
 })
 done.catch(()=>{})
 return {ready,done}
}

function kind(type){
 return /^gpu/i.test(type)?'gpu':/^(renderer|tab)$/i.test(type)?'renderer':/^browser$/i.test(type)?'browser':'other'
}

// Samples until the total private bytes vary by at most 2% over three seconds.
async function memory(processes,serverPid){
 if(!windows)return null
 let result
 for(let attempt=0;attempt<4;attempt++){
  const kinds=new Map([[serverPid,'server'],...(await processes()).map(p=>[p.id,kind(p.type)])])
  const samples=await powershell(`
$ids=${[...kinds.keys()].join(',')}
foreach($i in 1..4){
 if($i -gt 1){Start-Sleep -Milliseconds 1000}
 $rows=@(Get-Process -Id $ids -ErrorAction SilentlyContinue | Select-Object Id,PrivateMemorySize64,WorkingSet64)
 [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject $rows))
}`,WAIT).done
  const totals=samples.map(rows=>rows.reduce((n,r)=>n+r.PrivateMemorySize64,0))
  const spread=(Math.max(...totals)-Math.min(...totals))/Math.max(...totals)
  result={settled:spread<=.02,spreadPercent:round(spread*100),processes:samples.at(-1).length,privateBytes:{total:0},workingSetBytes:{total:0}}
  for(const row of samples.at(-1)){
   const k=kinds.get(row.Id)
   for(const [target,value] of [[result.privateBytes,row.PrivateMemorySize64],[result.workingSetBytes,row.WorkingSet64]]){
    target[k]=(target[k]||0)+value
    target.total+=value
   }
  }
  for(const k of ['server','browser','renderer','gpu'])assert(result.privateBytes[k]>0,'no memory reading for the '+k+' process')
  if(result.settled)break
 }
 return result
}

function gpuSampler(pid,count){
 const job=powershell(`
Import-Module Microsoft.PowerShell.Diagnostics
[Console]::Out.WriteLine('ready')
$rows=@()
$source='Get-Counter'
$sets=@()
try{$sets=@(Get-Counter -Counter '\\GPU Engine(*)\\Utilization Percentage','\\GPU Process Memory(*)\\Dedicated Usage' -SampleInterval 1 -MaxSamples ${count} -ErrorAction SilentlyContinue)}catch{}
foreach($set in $sets){
 $own=@($set.CounterSamples | Where-Object {$_.InstanceName -match '^pid_${pid}_'})
 $engine=@($own | Where-Object {$_.InstanceName -match 'engtype_3d'})
 $video=@($own | Where-Object {$_.InstanceName -notmatch 'engtype_'})
 $load=$null
 $bytes=$null
 if($engine.Count){$load=($engine | Measure-Object -Property CookedValue -Sum).Sum}
 if($video.Count){$bytes=($video | Measure-Object -Property CookedValue -Sum).Sum}
 $rows+=[pscustomobject]@{load=$load;vram=$bytes}
}
if(-not @($rows | Where-Object {$null -ne $_.load}).Count){
 $source='CIM'
 $rows=@()
 foreach($i in 0..${count}){
  $engine=@(Get-CimInstance -ClassName Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction SilentlyContinue | Where-Object {$_.Name -match '^pid_${pid}_.*engtype_3d'})
  $video=@(Get-CimInstance -ClassName Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -ErrorAction SilentlyContinue | Where-Object {$_.Name -match '^pid_${pid}_'})
  $load=$null
  $bytes=$null
  if($engine.Count){$load=($engine | Measure-Object -Property UtilizationPercentage -Sum).Sum}
  if($video.Count){$bytes=($video | Measure-Object -Property DedicatedUsage -Sum).Sum}
  if($i -gt 0){$rows+=[pscustomobject]@{load=$load;vram=$bytes}}
  Start-Sleep -Milliseconds 1000
 }
}
[Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 4 -InputObject @{source=$source;rows=@($rows)}))`,60000)
 const done=job.done.then(([{source,rows}])=>{
  const load=rows.map(r=>r.load).filter(Number.isFinite),vram=rows.map(r=>r.vram).filter(Number.isFinite)
  return {
   source,samples:load.length,
   average3dPercent:load.length?round(load.reduce((a,b)=>a+b,0)/load.length):null,
   max3dPercent:load.length?round(Math.max(...load)):null,
   dedicatedBytes:vram.length?Math.max(...vram):null,
   ...(load.length?{}:{unavailable:'no 3D engine counter for the GPU process'})
  }
 }).catch(e=>({average3dPercent:null,max3dPercent:null,dedicatedBytes:null,unavailable:clean(e)}))
 return {ready:job.ready,done}
}

// ---- one run ----

async function measure(files,number){
 const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'prism-performance-'))
 undo.push(()=>fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:10,retryDelay:300}))
 fs.mkdirSync(path.join(dataDir,'Models'))
 fs.copyFileSync(files.model,path.join(dataDir,'Models',MODEL))
 const server=await startServer(files.binary,dataDir)
 const {browser,processes}=await startBrowser()
 const page=await within(browser.newPage({viewport:{width:1380,height:850},deviceScaleFactor:1}),WAIT,'new page')
 page.setDefaultTimeout(WAIT)
 const origin=new URL(server.base).origin,errors=[],remote=[]
 page.on('pageerror',e=>errors.push(clean(e)))
 page.on('request',r=>{const u=new URL(r.url());if(/^(https?|wss?):$/.test(u.protocol)&&u.origin!==origin)remote.push(u.origin)})
 const cdp=await within(page.context().newCDPSession(page),WAIT,'page CDP')
 const http=new Set()
 let bytes=0
 cdp.on('Network.requestWillBeSent',e=>{if(/^https?:/.test(e.request.url))http.add(e.requestId)})
 cdp.on('Network.loadingFinished',e=>{if(http.delete(e.requestId))bytes+=e.encodedDataLength})
 await within(cdp.send('Network.enable'),WAIT,'network events')
 await page.addInitScript(pageTools)

 const call=(name,arg,ms=WAIT)=>within(page.evaluate(([n,a])=>window.prismBench[n](a),[name,arg]),ms,name)
 const listed=async()=>{
  // The app sets this attribute at the end of its startup.
  await page.waitForSelector('nav button[data-filter="all"][aria-pressed="true"]')
  await page.waitForSelector(`.item[title*="${MODEL}"]`)
  assert.equal(await page.locator('.A .stage canvas:visible').count(),0,'a model opened before the click')
 }
 const open=async()=>{
  const loading=call('load',LOAD,LOAD+WAIT)
  loading.catch(()=>{})
  await page.locator(`.item[title*="${MODEL}"] b`).first().click()
  const timing=await loading
  for(const k of Object.keys(timing))timing[k]=k==='coverage'?Math.round(timing[k]*1e4)/1e4:round(timing[k])
  const shown=await call('details')
  assert(shown.triangles>0,'no triangles displayed')
  assert(shown.textures>0&&shown.textured,'the model is not displayed with textures')
  assert(shown.renderer,'WebGL renderer unknown')
  assert.doesNotMatch(shown.renderer,/swiftshader|llvmpipe|softpipe|software|basic render/i,'hardware WebGL is required')
  await sleep(300) // Lets the last network events arrive.
  return {timing,shown}
 }

 const target=new URL(server.base)
 if(files.query)target.search=files.query
 const response=await page.goto(target.href)
 assert(response?.ok(),'the page did not load')
 await listed()
 await sleep(300)
 const pageBytes=bytes
 const cold=await open()
 const modelBytes=bytes-pageBytes
 const screenshot=`run-${number}.png`
 await page.screenshot({path:path.join(files.output,screenshot)})

 // No counter tool runs during the load. From here on they run in their own process.
 const stable=await memory(processes,server.pid)
 const gpuPid=(await processes()).find(p=>kind(p.type)==='gpu')?.id
 assert(gpuPid,'Chrome has no GPU process')
 const observe=async seconds=>{
  const sampler=windows?gpuSampler(gpuPid,seconds):null
  await sampler?.ready
  const [frames,gpu]=await Promise.all([call('frames',seconds*1000,seconds*1000+WAIT),sampler?.done??null])
  for(const k of Object.keys(frames))if(frames[k]!==null)frames[k]=round(frames[k])
  return {...frames,gpu}
 }
 const displayRefreshHz=round(await call('refresh',REFRESH_SECONDS*1000))
 const spinning=()=>page.locator('#spin').evaluate(e=>e.classList.contains('on'))
 assert.equal(await spinning(),false,'rotation is off at first')
 const still=await call('pixels')
 const idle=await observe(IDLE_SECONDS)
 assert.equal((await call('pixels')).hash,still.hash,'the idle image changed')
 await page.click('#spin')
 assert.equal(await spinning(),true,'rotation switched on')
 const rotation=await observe(SPIN_SECONDS)
 assert(rotation.renders>1,'the model was not rendered during rotation')
 const turned=await call('pixels')
 assert.notEqual(turned.hash,still.hash,'the model did not rotate')
 await page.click('#spin')
 assert.equal(await spinning(),false,'rotation switched off')
 await sleep(200)
 const stopped=await call('pixels')
 await sleep(500)
 assert.equal((await call('pixels')).hash,stopped.hash,'the model kept rotating')
 const afterRotation=await memory(processes,server.pid)

 // Repeat in the same Chrome after a page reload. Selecting the open model again does nothing.
 const beforeReload=bytes
 await page.reload()
 await listed()
 const again=await open()
 assert.deepEqual(errors,[],'page errors')
 assert.deepEqual(remote,[],'requests outside localhost')
 return {
  run:number,browser:browser.version(),display:cold.shown,screenshot,
  load:cold.timing,reload:again.timing,
  networkBytes:{page:pageBytes,modelLoad:modelBytes,reloadTotal:bytes-beforeReload},
  displayRefreshHz,idle,rotation,memory:{stable,afterRotation}
 }
}

function summarize(runs){
 const m=pick=>median(runs.map(r=>{try{return pick(r)}catch{return null}}))
 return {
  firstFrameMs:m(r=>r.load.firstFrameMs),reloadFirstFrameMs:m(r=>r.reload.firstFrameMs),
  displayRefreshHz:m(r=>r.displayRefreshHz),
  idleFps:m(r=>r.idle.fps),idleP95FrameMs:m(r=>r.idle.p95FrameMs),
  rotationFps:m(r=>r.rotation.fps),rotationP95FrameMs:m(r=>r.rotation.p95FrameMs),
  idleGpu3dPercent:m(r=>r.idle.gpu.average3dPercent),rotationGpu3dPercent:m(r=>r.rotation.gpu.average3dPercent),
  dedicatedVramBytes:m(r=>r.rotation.gpu.dedicatedBytes),
  privateBytesStable:m(r=>r.memory.stable.privateBytes.total),privateBytesAfterRotation:m(r=>r.memory.afterRotation.privateBytes.total),
  serverPrivateBytes:m(r=>r.memory.stable.privateBytes.server),
  networkBytes:m(r=>r.networkBytes.page+r.networkBytes.modelLoad)
 }
}

async function main(){
 const [binaryArg,modelArg,outputArg,runsArg='3',...rest]=process.argv.slice(2)
 const count=Number(runsArg)
 if(!outputArg||rest.length||!Number.isInteger(count)||count<1||count>20){
  console.error('usage: node tests/performance.cjs <PRISM-D-server[.exe]> <model.glb> <new-output-dir> [runs 1-20, default 3]')
  process.exitCode=2
  return
 }
 const query=process.env.PRISM_BENCH_QUERY||null
 if(query&&!/^[\w.-]{1,64}=[\w.-]{1,64}$/.test(query)){
  console.error('PRISM_BENCH_QUERY must be one key=value pair of letters, digits, ".", "_" or "-", without "?"')
  process.exitCode=2
  return
 }
 const files={binary:path.resolve(binaryArg),model:path.resolve(modelArg),output:path.resolve(outputArg),query}
 // The longest paths come first so that a shorter one cannot split them.
 secrets.push(...[[files.binary,'<binary>'],[files.model,'<model>'],[files.output,'<output>'],[process.env.CHROME_PATH,'<chrome>'],[path.join(__dirname,'..'),'<project>'],[os.tmpdir(),'<temp>'],[os.homedir(),'<home>']].sort((a,b)=>(b[0]?.length||0)-(a[0]?.length||0)))
 assert(fs.statSync(files.binary).isFile(),'the binary is not a file')
 assert(fs.statSync(files.model).isFile()&&/\.glb$/i.test(files.model),'the model must be a .glb file')
 assert(!fs.existsSync(files.output),'the output folder already exists')
 fs.mkdirSync(path.dirname(files.output),{recursive:true})
 fs.mkdirSync(files.output)

 const report={
  date:new Date().toISOString(),status:'running',
  system:{platform:process.platform,release:os.release(),cpu:os.cpus()[0]?.model.trim(),memoryBytes:os.totalmem(),node:process.version},
  binary:{bytes:fs.statSync(files.binary).size,sha256:digest(files.binary)},
  model:{bytes:fs.statSync(files.model).size,sha256:digest(files.model)},
  settings:{runs:count,viewport:[1380,850],query,refreshSeconds:REFRESH_SECONDS,idleSeconds:IDLE_SECONDS,rotationSeconds:SPIN_SECONDS},
  summary:null,runs:[]
 }
 const save=()=>{
  report.summary=report.runs.length?summarize(report.runs):null
  if(problems.length)report.problems=problems
  fs.writeFileSync(path.join(files.output,'report.json'),JSON.stringify(report,null,1)+'\n')
 }
 let stopping=false
 for(const [signal,code] of [['SIGINT',130],['SIGTERM',143]])process.on(signal,()=>{
  if(stopping)return
  stopping=true
  cleanup().finally(()=>{
   report.status='interrupted'
   try{save()}finally{process.exit(code)}
  })
 })
 try{
  for(let i=1;i<=count&&!stopping;i++){
   log(`run ${i}/${count}`)
   let result
   try{result=await measure(files,i)}finally{await cleanup()}
   report.runs.push(result)
   save()
   const {load,reload,idle,rotation,memory:mem}=result
   log(` first frame ${load.firstFrameMs} ms, after reload ${reload.firstFrameMs} ms`)
   log(` display ${result.displayRefreshHz} Hz, idle ${idle.fps} renders/s / GPU ${idle.gpu?.average3dPercent??'n/a'}%, rotation ${rotation.fps} renders/s / GPU ${rotation.gpu?.average3dPercent??'n/a'}%`)
   log(` private memory ${MB(mem.stable?.privateBytes.total)}, after rotation ${MB(mem.afterRotation?.privateBytes.total)}`)
  }
  report.status=problems.length?'completed with cleanup problems':'ok'
 }catch(e){
  if(stopping)return
  report.status='failed'
  report.error=clean(e)
 }
 if(stopping)return
 save()
 const s=report.summary
 if(s){
  log('renderer',report.runs[0].display.renderer)
  log(`median of ${report.runs.length} run(s)`)
  console.table({
   'click to first frame (ms)':s.firstFrameMs,'after page reload (ms)':s.reloadFirstFrameMs,
   'display refresh (Hz)':s.displayRefreshHz,
   'idle renders/s':s.idleFps,'idle p95 render gap (ms)':s.idleP95FrameMs??'n/a',
   'rotation renders/s':s.rotationFps,'rotation p95 render gap (ms)':s.rotationP95FrameMs,
   'idle GPU 3D (%)':s.idleGpu3dPercent,'rotation GPU 3D (%)':s.rotationGpu3dPercent,
   'dedicated VRAM':MB(s.dedicatedVramBytes),'private memory, stable':MB(s.privateBytesStable),
   'private memory, after rotation':MB(s.privateBytesAfterRotation),'server private memory':MB(s.serverPrivateBytes),
   'network, first load':MB(s.networkBytes)
  })
 }
 for(const p of problems)console.error('[performance]',p)
 if(report.error)console.error('[performance] failed:',report.error)
 log('report.json: '+report.status)
 if(report.status!=='ok')process.exitCode=1
}

main().catch(e=>{console.error('[performance]',clean(e));process.exitCode=1})
