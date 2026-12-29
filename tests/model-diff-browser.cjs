'use strict'
// node --test tests/model-diff-browser.cjs
const {test}=require('node:test')
const assert=require('node:assert/strict')
const path=require('node:path')
const {chromium}=require('playwright-core')

async function fixture(t){
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,
  args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist']})
 t.after(()=>browser.close())
 const page=await browser.newPage()
 const errors=[]
 page.on('pageerror',e=>errors.push(String(e)))
 page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
 await page.route('**/*',route=>{
  const file=new URL(route.request().url()).pathname.slice(1)
  if (!file) return route.fulfill({contentType:'text/html',body:
   '<meta charset="utf-8"><script type="importmap">{"imports":{"three":"/three.module.js","three/addons/":"/node_modules/three/examples/jsm/"}}</script>'+
   '<link rel="stylesheet" href="/model-diff.css"><style>.stage{position:relative;width:380px;height:380px}</style>'+
   '<div id="bar"><button id="save"></button></div>'})
  if (file.startsWith('node_modules/three/examples/jsm/')||file==='vendor/three-vrm/three-vrm.module.js'){
   assert(!file.includes('..'))
   return route.fulfill({path:path.join(__dirname,'..',file)})
  }
  assert.match(file,/^[a-z0-9.-]+\.(js|css)$/)
  const root=file.startsWith('three.')?'node_modules/three/build':'web'
  return route.fulfill({path:path.join(__dirname,'..',root,file)})
 })
 await page.goto('https://prism.test/')
 await page.evaluate(async()=>{
  const T=await import('three')
  const {setupModelDiff}=await import('/model-diff.js')
  const {meshDisplay}=await import('/mesh-display.js')
  const panel=name=>{
   const root=new T.Group(),scene=new T.Scene(),cam=new T.OrthographicCamera(-1,1,1,-1,.1,20)
   cam.position.z=4
   scene.add(root,new T.AmbientLight(0xffffff,3))
   const geometry=new T.PlaneGeometry(1.7,1.7)
   geometry.setAttribute('skinIndex',new T.BufferAttribute(new Uint16Array(16),4))
   geometry.setAttribute('skinWeight',new T.BufferAttribute(Float32Array.from({length:16},(_,i)=>i%4===0?1:0),4))
   const mesh=new T.SkinnedMesh(geometry,new T.MeshStandardMaterial({color:0x00cc22}))
   const bone=new T.Bone()
   bone.name='Root'
   mesh.add(bone)
   mesh.bind(new T.Skeleton([bone]))
   mesh.name='Body'
   mesh.userData.original=mesh.material
   root.add(mesh)
   const el=document.createElement('section')
   el.innerHTML='<div class="stage"></div><div class="stats"><b></b></div>'
   document.body.append(el)
   const r=new T.WebGLRenderer({preserveDrawingBuffer:true})
   r.setSize(380,380)
   const stage=el.querySelector('.stage')
   stage.append(r.domElement)
   const buttons=Array.from({length:10},()=>document.createElement('button'))
   const clay=new T.MeshBasicMaterial()
   const p={root,scene,cam,mesh,r,el,stage,a:{id:name,ext:'GLB'},stats:el.querySelector('.stats'),buttons,clay,
    orbit:{target:new T.Vector3()},wire:new T.MeshBasicMaterial({wireframe:true}),
    mode(i,options){p.clearModelDiff?.();p.current=i;if(!p.display.show(i,options))mesh.material=i===1?clay:mesh.userData.original;p.display.applySelection()},
    count(){r.render(scene,cam);return r.info.memory.textures},
    pixel(x,y){r.render(scene,cam);const gl=r.getContext(),out=new Uint8Array(4);gl.readPixels(x,y,1,1,gl.RGBA,gl.UNSIGNED_BYTE,out);return [...out]}}
   p.display=meshDisplay(p,{toast:text=>{throw Error(text)}})
   p.display.loaded()
   p.mode(0)
   return p
  }
  window.a=panel('a')
  window.b=panel('b')
  b.mesh.geometry.attributes.position.setZ(1,.01)
  window.diff=setupModelDiff({panels:[a,b],bar:document.querySelector('#bar'),toast:text=>console.error(text)})
 })
 return {page,errors}
}

test('UV checker renders actual coordinates, keeps selections, restores state and releases temporary textures',async t=>{
 const {page,errors}=await fixture(t)
 const result=await page.evaluate(async()=>{
  const T=await import('three')
  const {geometry:g,userData:{original}}=b.mesh
  b.display.clear()
  const uv1=g.attributes.uv.clone()
  for(let i=0;i<uv1.count;i++)uv1.setX(i,1-uv1.getX(i))
  g.setAttribute('uv1',uv1)
  const plain=new T.Mesh(new T.PlaneGeometry(.05,.05),new T.MeshBasicMaterial())
  plain.geometry.deleteAttribute('uv')
  plain.userData.original=plain.material
  b.root.add(plain)
  b.display.loaded()
  await b.display.listBundles({})
  const base=b.count(),bytes=b.display.memoryBytes()
  b.mode(9)
  const grid=b.mesh.material, atlas=grid.map.image
  const pixel=b.pixel(112,112)
  const singleMap=b.count()===base+1 && b.display.memoryBytes()>bytes
  const plainPink=plain.material.color.getHex()===0xe88eb0
  await b.display.selectParts({mode:'highlight',ids:['m1'],triangle:0})
  const [ch,repeats]=b.stage.querySelectorAll('.uvCheckerTools select')
  ch.value='uv1'
  ch.dispatchEvent(new Event('change'))
  const face=b.display.getSelectedParts().face
  await b.display.selectParts({mode:'reset'})
  const flipped=b.pixel(112,112)
  await b.display.selectParts({mode:'hide',ids:['m1']})
  const hidden=b.mesh.material
  repeats.value='4'
  repeats.dispatchEvent(new Event('change'))
  const stillHidden=!hidden.visible && b.mesh.material===hidden
  await b.display.selectParts({mode:'reset'})
  const tiled=b.pixel(112,112)
  const settings=b.display.snapshot()
  const reused=b.mesh.material===grid && grid.map.repeat.x===4 && grid.map.channel===1 && b.count()===base+1
  b.mode(8)
  const flat=b.display.uv.channel
  const released=b.mesh.material===original && plain.material===plain.userData.original &&
   atlas.width===1 && !b.stage.querySelector('.uvCheckerTools') && b.count()===base
  b.mode(9,b.display.checkerOptions({uvChannel:'uv',checkerRepeat:1}))
  await b.display.restore(settings)
  const restored=b.mesh.material.map.channel===1 && b.mesh.material.map.repeat.x===4
  b.display.clear()
  const clean=b.mesh.material===original && b.count()===base && !b.stage.querySelector('.uvCheckerTools')
  g.deleteAttribute('uv')
  g.deleteAttribute('uv1')
  b.display.loaded()
  return {pixel,flipped,tiled,singleMap,plainPink,flat,released,reused,restored,clean,
   stillHidden,disabled:b.buttons[9].disabled,selected:face.channel}
 })
 assert.notDeepEqual(result.pixel,result.flipped)
 assert.notDeepEqual(result.flipped,result.tiled)
 assert.equal(result.flat,'uv1')
 assert.equal(result.selected,'uv1')
 for(const key of ['singleMap','plainPink','released','reused','restored','clean','disabled','stillHidden'])assert.equal(result[key],true,key)
 assert.deepEqual(errors,[])
})

test('WebGL heat, display restoration, threshold and surface fallback',async t=>{
 const {page,errors}=await fixture(t)
 const base=await page.evaluate(()=>b.count())
 const report=await page.evaluate(()=>diff.compare())
 assert.equal(report.changedVertices,1)
 assert(await page.locator('.diffSummary').isVisible())
 const pixels=await page.evaluate(()=>[b.pixel(320,320),b.pixel(64,64)])
 assert.deepEqual(errors,[])
 assert(pixels[0][0]>pixels[0][2]&&pixels[1][0]<pixels[1][2],JSON.stringify(pixels))
 assert.equal(await page.evaluate(()=>b.count()),base+1)
 assert.equal(await page.evaluate(()=>b.diffBytes),2*(4+24))
 await page.click('.diffSummary summary')
 await page.fill('#diffThreshold','100')
 await page.click('.diffSummary form button')
 await page.waitForFunction(()=>diff.snapshot()?.thresholdMm===100)
 assert(await page.getByRole('spinbutton',{name:'変位の閾値（mm）'}).evaluate(el=>el===document.activeElement))
 assert((await page.locator('#diffStatus').textContent()).includes('100 mm'))
 await page.keyboard.press('Escape')
 assert.equal(await page.locator('.diffSummary').evaluate(el=>el.open),false)
 await page.keyboard.press('Enter')
 assert.equal(await page.evaluate(()=>b.count()),base)
 await page.click('#diffClear')
 assert.equal(await page.evaluate(()=>document.activeElement.id),'diffOpen')
 assert.equal(await page.evaluate(()=>b.current),0)
 assert.equal(await page.evaluate(()=>b.diffBytes),undefined)
 await page.evaluate(async()=>{
  await b.display.selectParts({mode:'highlight',ids:['m1']})
  await diff.compare()
  await diff.clear()
 })
 await page.waitForFunction(()=>b.display.snapshot().ids.includes('m1'))
 const rotated=await page.evaluate(async()=>{
  await b.display.selectParts({mode:'hide',ids:['m1']})
  b.root.rotation.z=Math.PI/2
  const report=await diff.compare()
  const high=b.pixel(60,320)
  const cleared=await diff.compare({reset:true})
  b.root.rotation.z=0
  return {high,max:report.maxMm,vertex:report.worst.vertex,cleared}
 })
 assert(rotated.high[0]>rotated.high[2],'peak follows the rotated model even after a previous hidden selection')
 assert.equal(rotated.max,report.maxMm)
 assert.equal(rotated.vertex,report.worst.vertex)
 assert.deepEqual(rotated.cleared,{show:false})
 await page.waitForFunction(()=>b.display.snapshot().mode==='hide')
 await page.evaluate(async()=>{
  await diff.compare()
  await b.display.selectParts({mode:'solo',ids:['m1']})
 })
 assert.deepEqual(await page.evaluate(()=>[diff.snapshot(),b.current,b.display.snapshot().mode]),[null,0,'solo'])
 const transfers=await page.evaluate(async()=>{
  await b.display.selectParts({mode:'reset'})
  const {getSuite}=await import('/inspection.js')
  const calls=[]
  const post=Worker.prototype.postMessage
  Worker.prototype.postMessage=function(message,transfer=[]){
   const bytes=transfer.reduce((n,buffer)=>n+buffer.byteLength,0)
   post.call(this,message,transfer)
   if (['surface','mesh'].includes(message.kind))
    calls.push({kind:message.kind,bytes,count:transfer.length,detached:transfer.every(buffer=>!buffer.byteLength)})
  }
  try {
   const suite=getSuite([a,b])
   const report=await suite.runInspectionSet({steps:[{kind:'surface',samples:64,size:256},{kind:'mesh',size:256}]})
   const alive=[a,b].every(p=>{
    const geometry=p.mesh.geometry
    return [geometry.index,...Object.values(geometry.attributes)].every(attr=>attr.array.buffer.byteLength>0)
   })
   return {alive,calls,triangles:report.steps[1].data.rows[0].triangles,
    max:report.steps[0].data.before.maxMm}
  } finally {
   Worker.prototype.postMessage=post
  }
 })
 assert.deepEqual(transfers.calls,[
  {kind:'surface',bytes:464,count:10,detached:true},
  {kind:'mesh',bytes:0,count:0,detached:true}
 ])
 assert.equal(transfers.alive,true)
 assert.equal(transfers.triangles,2)
 assert(transfers.max>9)
 const fallback=await page.evaluate(async()=>{
  await b.display.selectParts({mode:'reset'})
  a.mesh.geometry=a.mesh.geometry.toNonIndexed()
  return await diff.compare()
 })
 assert.equal(fallback.method,'surface',JSON.stringify(fallback.notes))
 assert(fallback.surface.bToA.maxMm>9)
 await page.evaluate(()=>{b.count();b.clearModelDiff()})
 assert.equal(await page.evaluate(()=>diff.snapshot()),null)
 assert.equal(await page.evaluate(()=>b.count()),base)
 assert.deepEqual(errors,[])
})
