'use strict'
// Run via node tests/workspace-layout.cjs <exe> --agents [--native].
// Procedural test hair with twelve connected components and a known local edit.
const assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path')

function locks(changed){
 const p=[],uv=[],index=[]
 const rows=60,n=16
 for(let j=0;j<12;j++){
  const start=p.length/3,phi=(j-5.5)*0.235
  for(let r=0;r<=rows;r++){
   const t=r/rows
   const angle=phi+0.15*Math.sin(6*t+j*.27)
   const radius=.013+.086*Math.sin(Math.min(1,t*2.35)*Math.PI/2)+.019*t
   const width=.001+.014*Math.sin(.3+2.83*t)**.7
   const offset=changed&&j===5?.004*Math.sin(Math.PI*t)**2:0
   for(let i=0;i<n;i++){
    const a=i*Math.PI*2/n,normal=.010*Math.sin(a)*(.25+.75*Math.sin(Math.PI*t))
    p.push((radius+normal)*Math.sin(angle)+width*Math.cos(a)*Math.cos(angle)+offset,
      .13-(.297+.018*Math.cos(j*2.3))*t**1.5,
      (radius+normal)*Math.cos(angle)-width*Math.cos(a)*Math.sin(angle))
    uv.push((j%4+.06+i/n*.88)/4,(Math.floor(j/4)+.04+t*.92)/3)
    if(r){
     const l=start+(r-1)*n+i,k=start+(r-1)*n+(i+1)%n
     index.push(l,k,l+n,k,k+n,l+n)
    }
   }
  }
 }
 const arrays=[new Float32Array(p),new Float32Array(uv),new Uint32Array(index)]
 const bin=Buffer.concat(arrays.map(a=>Buffer.from(a.buffer)))
 let offset=0
 const bufferViews=arrays.map(a=>{const view={buffer:0,byteOffset:offset,byteLength:a.byteLength};offset+=a.byteLength;return view})
 const data={asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],nodes:[{name:'Fringe',mesh:0}],
  meshes:[{name:'Fringe',primitives:[{attributes:{POSITION:0,TEXCOORD_0:1},indices:2}]}],
  buffers:[{byteLength:bin.length}],bufferViews,
  accessors:[{bufferView:0,componentType:5126,type:'VEC3',count:p.length/3,min:[-.16,-.2,-.16],max:[.16,.13,.16]},
   {bufferView:1,componentType:5126,type:'VEC2',count:uv.length/2},{bufferView:2,componentType:5125,type:'SCALAR',count:index.length}]}
 const json=JSON.stringify(data)
 const text=Buffer.from(json.padEnd(4*Math.ceil(json.length/4)))
 const ints=(...n)=>Buffer.from(new Uint32Array(n).buffer)
 return Buffer.concat([ints(0x46546c67,2,28+text.length+bin.length,text.length,0x4e4f534a),text,ints(bin.length,0x004e4942),bin])
}
function seed(root){
 for(const changed of [false,true])fs.writeFileSync(path.join(root,'Models',changed?'Hair_v02.glb':'Hair_v01.glb'),locks(changed))
}
async function check(p,browser,root,screens){
 const errors=[]
 p.on('pageerror',e=>errors.push(e.message))
 p.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
 const call=(method,input={})=>p.evaluate(([k,data])=>window.PRISMD[k](data),[method,input])
 const shot=async name=>{if(screens)await p.screenshot({path:path.join(screens,name+'.png')})}
 const first='Hair_v01.glb',second='Hair_v02.glb'
 await p.waitForSelector('#viewA canvas:visible')
 await call('loadModel',{slot:'b',id:second})
 for(const slot of ['c','d'])await call('loadModel',{slot,id:first})
 await call('setLayout',{mode:'quad',open:['a','b','c','d'],linked:false})
 const bundles=await call('listBundles',{slot:'a'})
 assert.equal(bundles.total,13)
 for(const slot of ['a','c','d'])await call('listBundles',{slot})
 const mem=await call('getMemory')
 assert.equal(mem.contexts,4)
 assert(mem.sharedGeometryBytes>500000)
 console.log('identical CPU geometry bytes saved',mem.sharedGeometryBytes)
 await call('setDisplay',{slot:'a',mode:'bundles',view:'front'})
 await call('setDisplay',{slot:'c',mode:'uv'})
 await call('setDisplay',{slot:'d',mode:'clay',view:'frontLeft'})
 const pick={mode:'highlight',ids:['m1:b6'],triangle:5*60*16*2+410}
 for(const slot of ['c','d'])await call('selectParts',{slot,...pick})
 const selection=await call('getSelectedParts',{slot:'c'})
 assert.equal(selection.face.bundleId,pick.ids[0])
 const result=await call('compareChanges',{thresholdMm:.4})
 assert.equal(result.method,'vertices')
 assert(Math.abs(result.maxMm-4)<.005,JSON.stringify(result).slice(0,360))
 assert(result.changedVertices>0&&result.changedVertices<=61*16)
 await p.waitForSelector('#viewB .diffSummary')
 await p.waitForSelector('#viewC .meshUV:not([data-pending])')
 await shot('agent-comparison')
 await p.click('#memoryInfo')
 await shot('agent-memory')
 await p.keyboard.press('Escape')
 const before=await call('getLayout')
 await p.evaluate(()=>window.__prismFlush())
 assert.equal(JSON.parse(fs.readFileSync(path.join(root,'cache','ViewerState.json'))).panels.length,4)
 // Drop the reload-only cache. Validate the persisted project snapshot.
 await p.evaluate(()=>sessionStorage.clear())
 await p.reload()
 await p.waitForSelector('#viewD canvas:visible')
 await p.waitForSelector('#viewB .diffSummary')
 const after=await call('getLayout')
 assert.equal(after.layout.mode,'quad')
 assert.equal(after.linked,false)
 for(let i=0;i<4;i++){
  const old=before.panels[i],current=after.panels[i]
  assert.equal(current.id,old.id)
  assert.equal(current.mode,old.mode)
  assert.deepEqual(current.selection.ids,old.selection.ids)
  for(let j=0;j<3;j++)assert(Math.abs(current.camera.position[j]-old.camera.position[j])<1e-5)
 }
 assert.equal((await call('getSelectedParts',{slot:'d'})).face.triangle,pick.triangle)
 await call('compareChanges',{reset:true})
 await call('setLayout',{open:['a']})
 assert.equal((await call('getMemory')).contexts,1)
 await call('setLayout',{open:['a','b']})
 assert.equal((await call('getLayout')).panels[1].id,second)
 await p.click('#layoutToggle')
 await p.selectOption('#layoutTarget','B')
 await p.click('#layoutDetach')
 const pop=()=>browser.contexts().flatMap(c=>c.pages()).find(q=>!q.isClosed()&&q.url().endsWith('/panel.html'))
 await p.waitForFunction(()=>!document.querySelector('#viewB'))
 await p.evaluate(()=>window.__prismFlush())
 assert((await call('getLayout')).panels[1].window)
 if(process.env.PRISM_TEST_TRACE){
  p.on('console',m=>console.log('TEST trace',m.text().slice(0,320)))
  p.on('popup',child=>console.log('TEST popup',child.url()))
  await p.addInitScript(()=>{
   const open=window.open
   window.open=function(...args){
    const child=open.apply(window,args)
    console.log("requested window",...args,String(!!child))
    return child
   }
   sessionStorage && console.log('restored',JSON.stringify(JSON.parse(sessionStorage.getItem('savedViewer')||'null')?.panels?.[1]?.window))
   window.addEventListener('DOMContentLoaded',()=>new MutationObserver(()=>console.log('toast',document.querySelector('#toast')?.textContent)).observe(document.querySelector('#toast')||document.body,{childList:true}))
  })
 }
 await p.reload()
 await p.waitForSelector('#viewA canvas:visible')
 await p.waitForFunction(()=>document.querySelector('#repairMode').classList.contains('separated'),null,{timeout:13000})
 const popup=pop()
 assert(popup,'detached window restored')
 await popup.waitForSelector('#viewB canvas:visible')
 await popup.click('#dockPanel')
 await p.waitForSelector('#viewB canvas:visible')
 console.log('detached panel restored')
 assert.deepEqual(errors,[])
 console.log('agent comparison 4 mm, bidirectional face selection, saved view, data sharing and release OK')
}
module.exports={seed,check}
