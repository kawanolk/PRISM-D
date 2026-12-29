'use strict'

// Windows interactive session with WebView2. No browser driver or npm packages.
// node tests/desktop.cjs path/to/PRISM-D.exe
const assert=require('node:assert/strict')
const {spawn,execFileSync}=require('node:child_process')
const fs=require('node:fs')
const net=require('node:net')
const os=require('node:os')
const path=require('node:path')
const readline=require('node:readline')
const {setTimeout:delay}=require('node:timers/promises')

const id='試作 v1/Triangle.glb'
const protocol='2025-11-25'
const prefix='PRISM-D desktop '
const temp=path.resolve(os.tmpdir())
const live=new Set()

function triangle(){
 const positions=Buffer.from(new Float32Array([-1,-1,0,1,-1,0,0,1,0,0,0,1,0,0.5,1]).buffer)
 const text=JSON.stringify({
  asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],nodes:[{name:'Panel',mesh:0}],
  meshes:[{name:'Panel',primitives:[{attributes:{POSITION:0,TEXCOORD_0:1},material:0}]}],
  materials:[{name:'Blue',doubleSided:true,pbrMetallicRoughness:{baseColorFactor:[.14,.28,.9,1]}}],
  buffers:[{byteLength:positions.length}],bufferViews:[{buffer:0,byteLength:36},{buffer:0,byteOffset:36,byteLength:24}],
  accessors:[{bufferView:0,componentType:5126,count:3,type:'VEC3',min:[-1,-1,0],max:[1,1,0]},{bufferView:1,componentType:5126,count:3,type:"VEC2"}]
 })
 const json=Buffer.from(text.padEnd(Math.ceil(text.length/4)*4))
 const words=(...values)=>Buffer.from(new Uint32Array(values).buffer)
 return Buffer.concat([words(0x46546c67,2,28+json.length+positions.length,json.length,0x4e4f534a),
  json,words(positions.length,0x004e4942),positions])
}

function within(promise,ms,label){
 let timer
 const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Timed out waiting for '+label)),ms)})
 return Promise.race([promise,timeout]).finally(()=>clearTimeout(timer))
}

function launch(exe,args){
 const child=spawn(exe,args,{stdio:'pipe',windowsHide:true})
 live.add(child)
 let diagnostic=''
 child.stderr.setEncoding('utf8').on('data',s=>{diagnostic=(diagnostic+s).slice(-4096)})
 child.stdin.on('error',e=>{diagnostic+=String(e)})
 const exited=new Promise(resolve=>{
  child.once('error',e=>{diagnostic+=String(e)})
  child.once('close',code=>{live.delete(child);resolve(code)})
 })
 const lines=readline.createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
 return {
  child,exited,
  async next(label,ms){
   const {value,done}=await within(lines.next(),ms,label)
   assert(!done,'No response for '+label+'\n'+diagnostic)
   return value
  },
  async checkExit(){
   const code=await within(exited,20000,'process '+child.pid+' to exit')
   assert.equal(code,0,diagnostic)
  }
 }
}

// Never select a process by name or by the port it happens to be using.
function forceClose(child){
 if(!child.pid||child.exitCode!==null||child.signalCode!==null)return
 try{
  execFileSync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore',timeout:10000})
 }catch{child.kill()}
}

function checkNoBrowser(child){
 // Only inspect children of this test's MCP process, not existing user apps.
 assert.equal(child.exitCode,null)
 const command='Get-CimInstance Win32_Process -Filter "ParentProcessId = '+child.pid+'" -ErrorAction Stop | ForEach-Object { $_.Name }'
 const names=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],
  {windowsHide:true,encoding:'utf8',timeout:15000})
 assert.doesNotMatch(names,/msedge|webview|chrome|firefox|rundll32|brave|opera/i,'MCP started a browser')
}

async function mcp(exe,dir,test){
 const proc=launch(exe,['--mcp','--data-dir',dir])
 let seq=0
 const send=msg=>proc.child.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n')
 async function rpc(method,params,label=method,ms=30000){
  const id=++seq
  send({id,method,params})
  const reply=JSON.parse(await proc.next(label,ms))
  assert.equal(reply.jsonrpc,'2.0')
  assert.equal(reply.id,id)
  assert(!reply.error,label+' '+JSON.stringify(reply.error))
  return reply.result
 }
 async function call(name,args={},ms=30000){
  console.log('[MCP]',name)
  const result=await rpc('tools/call',{name,arguments:args},name,ms)
  const text=result.content[0].text
  assert(!result.isError,name+' '+text.slice(0,500))
  // Arrays such as listParts use an extra wrapper in structuredContent.
  const value=JSON.parse(text)
  if(result.content[1]?.type==='image')value.preview=result.content[1]
  return value
 }
 try{
  const init=await rpc('initialize',{protocolVersion:protocol,capabilities:{},clientInfo:{name:'desktop-test',version:'1'}})
  assert.equal(init.protocolVersion,protocol)
  assert.equal(init.serverInfo.name,'prism-d')
  send({method:'notifications/initialized',params:{}})
  const names=(await rpc('tools/list',{})).tools.map(t=>t.name)
  assert.equal(names.length,32)
  for(const name of ['status','get_review_criteria','list_models','model_info','load_model','list_parts','get_camera','propose_library','inspect']){
   assert(names.includes('prism_'+name),name)
  }
  await test(call)
  checkNoBrowser(proc.child)
  proc.child.stdin.end()
  await proc.checkExit()
 }catch(e){
  console.error('MCP request failed',e)
  throw e
 }finally{
  if(live.has(proc.child)){
   proc.child.stdin.end()
   await within(proc.exited,3000,'MCP shutdown').catch(()=>forceClose(proc.child))
   await within(proc.exited,5000,'MCP exit')
  }
 }
}

function post(base,route,body){
 return fetch(new URL(route,base),{
  method:'POST',headers:{'X-Astra':'1','Content-Type':'application/json'},
  body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(8000)
 })
}

async function checkClosed(base){
 await new Promise((resolve,reject)=>{
  const socket=net.connect(Number(new URL(base).port),'127.0.0.1')
  socket.once('error',e=>e.code==='ECONNREFUSED'?resolve():reject(e))
  socket.once('connect',()=>{socket.destroy();reject(Error('Still listening at '+base))})
  socket.setTimeout(5000,()=>socket.destroy(Error('Port check timed out')))
 })
}

async function desktop(exe,dir){
 const app=launch(exe,['--data-dir',dir,'--port','0'])
 let base,info
 try{
  base=await app.next('desktop URL',30000)
  assert.match(base,/^http:\/\/127\.0\.0\.1:\d+\/$/)
  console.log('[desktop] WebView2',base)
  await mcp(exe,dir,async call=>{
   const deadline=Date.now()+90000
   for(;;){
    assert.equal(app.child.exitCode,null,'desktop exited before WebView2 was ready')
    const status=await call('prism_status',{},Math.max(1,deadline-Date.now()))
    if(status.connected&&status.ready){
     assert.equal(status.project,'')
     assert.equal(status.connectionSetup,true,'desktop MCP settings are available')
     break
    }
    assert(Date.now()<deadline,'WebView2 did not become ready '+JSON.stringify(status))
    await delay(400)
   }
   const other=launch(exe,['--data-dir',dir])
   await other.checkExit()
   const cli=(method,params={})=>JSON.parse(execFileSync(exe,
    ['--data-dir',dir,'--api',method,'--json',JSON.stringify(params)],{windowsHide:true,encoding:'utf8',timeout:12000}))
   assert.equal(cli('status').ready,true)
   await call('prism_set_review_character',{character:'検査用',criteria:['リボンの重なり','髪']})
   assert.equal((await call('prism_list_review_characters')).characters[0].name,'検査用')
   const brief=await call('prism_review_brief',{character:'検査用'})
   assert.equal(brief.criteria.length,14)
   assert.doesNotMatch(brief.instruction,/90点|合格条件|判定専任/)
   assert.match((await call('prism_review_brief',{role:'judge'})).instruction,/90点以上/)
   {
   const report=brief.template
   Object.assign(report,{version:'r1',firstLook:'輪郭に違和感なし',note:'全身は自然'})
   for(const key in report.scores)report.scores[key]=90
   for(const key in report.views)report.views[key]='実物を確認'
   assert((await call('prism_judge_review',{character:'検査用',report})).passed)
   report.issues=[{severity:'S2',detail:'近接で隙間'}]
   assert.equal(cli('judgeReview',{character:'検査用',report}).passed,false)
   }
   assert.equal(cli('modelInfo',{id}).triangles,1)
   const denied=await post(base,'/desktop',{method:'status'})
   await denied.text()
   assert.equal(denied.status,403,'desktop endpoint requires a session key')
   const page=await call('prism_list_models')
   assert.equal(page.total,1)
   assert.equal(page.hasMore,false)
   assert.equal(page.models[0].id,id)
   info=await call('prism_model_info',{id})
   assert.equal(info.format,'GLB')
   assert.equal(info.vertices,3)
   assert.equal(info.triangles,1)
   assert.deepEqual(info.materialNames,['Blue'])
   assert.equal((await call('prism_load_model',{slot:'b',id})).id,id)
   const parts=await call('prism_list_parts',{slot:'b'})
   assert(parts.some(p=>p.materials.includes('Blue')))
   const memory=await call('prism_get_memory')
   assert.equal(memory.contexts,2)
   assert(memory.sharedGeometryBytes>0,JSON.stringify(memory))
   console.log('shared buffers',memory.sharedGeometryBytes)
   const tree=await call('prism_list_bundles',{slot:'a'})
   assert(tree.items.some(row=>row.id==='m1:b1'))
   const selected=await call('prism_select_parts',{slot:'a',mode:'solo',ids:['m1:b1'],triangle:0})
   assert.equal(selected.face.indices.length,3)
   const uv=await call('prism_set_display',{slot:'a',mode:'uvChecker',checkerRepeat:2,uvChannel:'uv'})
   assert.equal(uv.mode,'uvChecker')
   assert.equal(uv.selection.channel,'uv')
   assert.equal(uv.selection.checkerRepeat,2)
   assert.equal((await call('prism_get_selected_parts',{slot:'a'})).face.meshId,'m1')
   await call('prism_set_display',{slot:'a',mode:'triangle',view:'frontLeft'})
   assert.equal((await call('prism_get_layout')).panels[0].mode,'triangle')
   await call('prism_select_parts',{slot:'a',mode:'reset'})
   await call('prism_load_model',{slot:'c',id})
   const state=await call('prism_set_layout',{mode:'split',height:45,open:['a','b','c'],bottom:'c'})
   assert.equal(state.layout.bottom,'C')
   assert.equal(state.panels[2].id,id)
   await call('prism_set_layout',{mode:'strip',open:['a','b','reference']})
   assert.equal((await call('prism_get_memory')).contexts,2)
   const diff=await call('prism_compare_changes',{show:true})
   assert.equal(diff.maxMm,0)
   assert.equal(diff.changedVertices,0)
   await call('prism_compare_changes',{reset:true})
   await call('prism_set_display',{slot:'a',mode:'clay',view:'front'})
   const capture=await call('prism_capture_view',{slot:'a',size:320})
   assert.equal(capture.preview.mimeType,'image/png')
   const bytes=Buffer.from(capture.preview.data,'base64')
   assert(bytes.length>50)
   const save=await post(base,'/review',{action:'save',comment:'試験記録',marks:[{tool:'seam',anchor:{panel:'A'},edge:{action:'markSeam',vertices:[1,2]}}],
    panels:[{id,name:'試験',letter:'A',sha256:selected.sha256}],image:'data:image/png;base64,'+capture.preview.data})
   const note=await save.json()
   assert(note.id)
   assert.equal((await call('prism_get_annotations',{modelId:id})).annotations[0].id,note.id)
   const full=await call('prism_get_annotations',{id:note.id,includeImage:true})
   assert.equal(full.preview.data,capture.preview.data)
   assert.equal(full.comment,'試験記録')
   assert.equal((await call('prism_get_selected_edges',{id:note.id})).marks[0].edge.action,'markSeam')
   const tags=await post(base,'/workspace',{action:'tags',id,tags:['確認中']})
   assert.equal(await tags.json(),true)
   assert.deepEqual((await call('prism_get_tags',{id})).tags,['確認中'])
   const ref=await fetch(new URL('/import',base),{method:'POST',headers:{'X-Astra':'1','X-Astra-File':'ref.png','X-Astra-Model':encodeURIComponent(id),'X-Astra-View':'left'},body:bytes})
   assert.equal((await ref.json()).name,'ref.png')
   assert.equal((await call('prism_get_reference',{id,view:'left',includeImage:true})).preview.data,capture.preview.data)
   const camera=await call('prism_get_camera')
   assert(Number.isFinite(camera.yaw)&&Number.isFinite(camera.pitch)&&camera.span>0)
   const moved=await call('prism_set_camera',{yaw:25,pitch:5})
   assert(Math.abs(moved.yaw-25)<.01)
   assert(Math.abs(cli('getCamera').yaw-25)<.01)
   const plan=await call('prism_propose_library',{request:'比較用の形状'})
   assert(plan.prompt.includes(id)&&plan.prompt.includes('比較用の形状'))
   const report=await call('prism_inspect',{kind:'mesh'},130000)
   assert.equal(report.models.a.id,id)
   assert.equal(report.steps[0].step.kind,'mesh')
   assert.equal(report.steps[0].data.rows[0].triangles,1)
   assert(!JSON.stringify(report).includes('data:image/'),'inline images in MCP report')
   const task=await call('prism_submit',{steps:[{kind:'mesh'}]})
   let result
   for(let tries=0;tries<50;tries++){
    result=await call('prism_results',{id:task.id})
    if(!['running','queued'].includes(result.state))break
    await delay(100)
   }
   assert.equal(result.state,'completed',result.detail)
   assert.equal(result.report.steps[0].data.rows[0].triangles,1)
   assert.equal((await call('prism_cancel',{id:task.id})).state,'completed','cancel is safe after completion')
   console.log('[desktop] MCP, model metadata, WebView2 parts, camera, proposal and mesh inspection OK')
  })
  const exit=await post(base,'/exit')
  assert.equal(exit.status,200)
  assert.equal(await exit.json(),true)
  await app.checkExit()
  await checkClosed(base)
  assert(!fs.existsSync(path.join(dir,'astra-server.json')),'stale session file')
  console.log('[desktop] application exited and port closed')
  return info
 }finally{
  if(live.has(app.child)){
   if(/^http:\/\/127\.0\.0\.1:\d+\/$/.test(base)&&app.child.exitCode===null){
    await post(base,'/exit').then(res=>res.text()).catch(()=>{})
   }
   await within(app.exited,7000,'desktop shutdown').catch(()=>forceClose(app.child))
   await within(app.exited,10000,'desktop exit')
  }
 }
}

async function managed(exe,dir){
 const infoFile=path.join(dir,'astra-server.json')
 const origin=()=> 'http://127.0.0.1:'+JSON.parse(fs.readFileSync(infoFile)).port+'/'
 await mcp(exe,dir,async call=>{
  await call('prism_load_model',{slot:'b',id},90000)
  const first=origin()
  console.log('[desktop] AI launched',first)
  assert.equal((await call('prism_status')).managed,true)
  const report=await call('prism_inspect',{kind:'mesh'},130000)
  assert.equal(report.models.b.id,id)
  await checkClosed(first)
  assert.equal((await call('prism_status')).connected,false)
  const task=await call('prism_submit',{steps:[{kind:'mesh'}]},90000)
  const second=origin()
  console.log('[desktop] AI relaunched',second)
  for(let tries=0;tries<150&&fs.existsSync(infoFile);tries++)await delay(100)
  assert(!fs.existsSync(infoFile),'finished job closes even without polling')
  let result
  for(let tries=0;tries<60;tries++){
   result=await call('prism_results',{id:task.id})
   if(result.state==='completed')break
   await delay(100)
  }
  assert.equal(result.state,'completed')
  await checkClosed(second)
  assert(!fs.existsSync(infoFile))
 })
 let abandoned
 await mcp(exe,dir,async call=>{
  await call('prism_load_model',{slot:'a',id},90000)
  abandoned=origin()
 })
 await checkClosed(abandoned)
 let base
 try{
  await mcp(exe,dir,async call=>{
   await call('prism_load_model',{slot:'a',id},90000)
   base=origin()
   console.log('[desktop] taking over',base)
   assert.equal(await call('prism_present'),true)
   const user=launch(exe,['--data-dir',dir])
   await user.checkExit()
   assert.equal((await call('prism_status')).managed,false)
   await call('prism_inspect',{kind:'mesh'},130000)
   assert.equal((await call('prism_status')).ready,true)
  })
  assert.equal(origin(),base)
 }finally{
  if(base&&fs.existsSync(infoFile)&&origin()===base){
   await post(base,'/exit').then(r=>r.text())
   for(let i=0;i<100&&fs.existsSync(infoFile);i++)await delay(100)
   await checkClosed(base)
  }
 }
 console.log('[desktop] managed inspections and manual takeover OK')
}

async function main(){
 assert.equal(process.platform,'win32','requires Windows WebView2')
 assert(process.argv[2],'node tests/desktop.cjs path/to/PRISM-D.exe')
 const exe=path.resolve(process.argv[2])
 assert(fs.statSync(exe).isFile())
 const dir=fs.mkdtempSync(path.join(temp,prefix))
 try{
  const file=path.join(dir,'Models',id)
  fs.mkdirSync(path.dirname(file),{recursive:true})
  const bytes=triangle()
  fs.writeFileSync(file,bytes)
  const info=await desktop(exe,dir)
  await mcp(exe,dir,async call=>{
   const status=await call('prism_status')
   assert.equal(status.connected,false)
   assert.equal(status.ready,false)
   const rubric=await call('prism_get_review_criteria')
   assert.deepEqual(rubric,require('../web/rubric.json'))
   assert.equal(rubric.defaultProfile,'character')
   assert.equal((await call('prism_review_brief',{character:'検査用'})).criteria.length,14)
   assert.deepEqual(rubric.profiles.views.criteria,['正面','左45°','右45°','左横','右横'])
   assert.equal(new Set(rubric.profiles.character.criteria).size,11)
   assert.equal(rubric.pass.minimum,90)
   assert.equal(rubric.pass.maximum,100)
   assert.equal(rubric.pass.critical,0)
   assert.equal(rubric.pass.unchecked,0)
   assert.equal(Object.values(rubric.historical.weights).reduce((a,b)=>a+b,0),100)
   const offline=await call('prism_model_info',{id})
   assert.equal(offline.triangles,info.triangles)
   assert.equal((await call('prism_get_selected_edges')).marks[0].edge.vertices.length,2)
   assert.deepEqual((await call('prism_get_tags')).counts,{'確認中':1})
  })
  assert(!fs.existsSync(path.join(dir,'astra-server.json')),'MCP started a server')
  assert.deepEqual(fs.readFileSync(file),bytes)
  console.log('[desktop] offline MCP metadata OK, no browser or server')
  await managed(exe,dir)
 }finally{
  for(const child of live)forceClose(child)
  assert.equal(path.dirname(path.resolve(dir)),temp)
  assert(path.basename(dir).startsWith(prefix))
  fs.rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:100})
 }
}

process.once('exit',()=>{for(const child of live)forceClose(child)})
module.exports={mcp,checkClosed}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
