'use strict'
// node tests/bridge-mcp.cjs <PRISM-D.exe> <blender.exe> <Angelo.exe>
const {mcp,checkClosed}=require('./desktop.cjs')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {execFileSync}=require('node:child_process')
const assert=require('node:assert/strict')
const [exe,blender,angelo]=process.argv.slice(2).map(s=>path.resolve(s))
const engines={blender,angelo}

function blenderFixture(action,file){
 const script=path.join(__dirname,'bridge_fixture.py')
 return execFileSync(blender,['--background','--factory-startup','--disable-autoexec','--python-exit-code','2','--python',script,'--',action,file],
   {encoding:'utf8',windowsHide:true,timeout:90000})
}
async function test(){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'prism-mcp-bridge-'))
 let base
 try{
  fs.mkdirSync(path.join(root,'Models'))
  const source='元データ.blend',id='review.glb'
  const initial=path.join(root,source)
  blenderFixture('create',initial)
  const original=fs.readFileSync(initial)
  process.env.BLENDER_EXE=engines.blender
  process.env.ANGELO_EXE=engines.angelo
  await mcp(exe,root,async call=>{
   const run=(engine,operation,options={})=>call('prism_bridge',{engine,operation,source,id,...options},130000)
   const status=await call('prism_status')
   assert.deepEqual(status.engines,{blender:true,angelo:true})
   const ready=await run('blender','export')
   assert.equal(ready.objects[0].objectName,'Collar')
   await call('prism_load_model',{slot:'a',id},90000)
   base='http://127.0.0.1:'+JSON.parse(fs.readFileSync(path.join(root,'astra-server.json'))).port+'/'
   console.log('Bridge session',base)
   await call('prism_select_parts',{slot:'a',ids:['m1'],mode:'highlight',triangle:1})
   const selection=await call('prism_get_selected_parts',{slot:'a'})
   assert.equal(selection.sha256,ready.sha256)
   assert.deepEqual(selection.face.source.vertices,[0,2,3])
   const mapped=await run('angelo','resolve',{selection,slot:'a'})
   assert.equal(mapped.actions[0].quad,true)
   assert.equal(mapped.actions[0].index,0)
   const payload={id,sha256:selection.sha256,sourceSelection:[
    {meshId:'m1',kind:'edge',index:0,action:'markSeam'},
    {meshId:'m1',kind:'edge',index:1,action:'markSharp'}]}
   const result=await run('angelo','apply',{selection:payload,out:'marked.blend'})
   assert.equal(result.saved,'marked.blend')
   const line=blenderFixture('check',path.join(root,result.saved)).split(/\r?\n/).find(s=>s.startsWith('BRIDGE_CHECK '))
   const check=JSON.parse(line.slice(13))
   assert.deepEqual(check.Collar.sharp,[1])
   assert.deepEqual(check.Collar.seams,[0])
   const capture=await call('prism_capture_view',{slot:'a',size:192})
   const mark={tool:'seam',edge:{mesh:'Collar',path:[0,0],vertices:[3,0],triangle:1,positions:[[-1,1,0],[-1,-1,0]],action:'markSeam'},anchor:{panel:'A'}}
   const packet={action:'save',comment:'縫い目',panels:[{name:'Collar',type:'model',id,sha256:ready.sha256,letter:'A'}],marks:[mark],image:'data:image/png;base64,'+capture.preview.data}
   const note=await fetch(base+'review',{method:'POST',headers:{'X-Astra':'1'},body:JSON.stringify(packet)}).then(r=>r.json())
   const edges=await call('prism_get_selected_edges',{id:note.id})
   assert.equal(edges.marks.length,1)
   const resolved=await run('blender','resolve',{slot:'a',reviewId:note.id})
   assert.equal(resolved.actions[0].kind,'edge')
   assert.equal(resolved.actions[0].index,0)
   assert.deepEqual(fs.readFileSync(initial),original)
   console.log('MCP: Blender export → PRISM selection → Angelo resolve/apply → Blender verified; saved note resolved')
  })
  await checkClosed(base)
 }finally{
  assert(path.dirname(root)===path.resolve(os.tmpdir())&&path.basename(root).startsWith('prism-mcp-bridge-'))
  fs.rmSync(root,{recursive:true,force:true,maxRetries:30,retryDelay:150})
 }
}
test().catch(error=>{console.error(error);process.exitCode=1})
