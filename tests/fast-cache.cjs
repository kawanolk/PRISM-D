const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
globalThis.crypto??=require('node:crypto').webcrypto

async function main(){
 const T=await import('three')
 const source=fs.readFileSync(path.join(__dirname,'../web/inspection-fast.js'))
 const {clearFastCache,createMonitor,readState}=await import('data:text/javascript;base64,'+source.toString('base64'))

 const geometry=new T.BoxGeometry(),{position}=geometry.attributes,count=position.count
 geometry.setAttribute('skinIndex',new T.BufferAttribute(new Uint16Array(count*4),4))
 geometry.setAttribute('skinWeight',new T.BufferAttribute(new Float32Array(count*4).map((_,i)=>i%4?0:1),4))
 const texture=new T.Texture({width:1,height:1})
 const material=new T.ShaderMaterial({uniforms:{rim:{value:new T.Vector3()},map:{value:texture}}})
 const original=new T.MeshStandardMaterial({map:texture})
 const mesh=new T.SkinnedMesh(geometry,material),bone=new T.Bone()
 mesh.userData.original=original
 mesh.add(bone)
 mesh.bind(new T.Skeleton([bone]))
 const root=new T.Group(),scene=new T.Scene(),light=new T.DirectionalLight()
 root.add(mesh)
 scene.add(root,light)

 let lost=false
 const context={isContextLost:()=>lost}
 const renderer={
  domElement:new EventTarget(),
  getContext:()=>context,
  capabilities:{precision:'highp',maxTextureSize:4096,maxSamples:4}
 }
 const lose=()=>renderer.domElement.dispatchEvent(new Event('webglcontextlost'))
 const sources=[{panel:{root,renderer,token:1},id:'a',name:'A',ready:true}]
 const base={kind:'compare',light:'normal',view:{yaw:0,pitch:0,focus:[0,0,0],span:1}}
 const read=()=>readState(base,sources,['digest'])

 // Returns "hit" or the reason why the step was not reused.
 const run=async(step=base,{hash=null,bypass=false,entry={}}={})=>{
  const monitor=createMonitor({bypass})
  const ticket=await monitor.begin(step,hash,()=>readState(step,sources,['digest']))
  await monitor.end(ticket,entry,10)
  const {cache}=monitor.summary()
  assert.deepEqual([cache.hits,cache.misses],ticket.hit?[1,0]:[0,1])
  return {result:ticket.hit?'hit':ticket.reason,value:ticket.hit,unstored:cache.unstored}
 }
 const expect=async(name,result,...args)=>assert.equal((await run(...args)).result,result,name)

 const entry={rows:[1]}
 await expect('first','new',base,{entry})
 assert.equal((await run()).value,entry)

 // Step settings and the reference image have their own entries.
 const reference={...base,reference:'data:image/png;base64,AAAA'}
 for(const [name,step,options] of [
  ['camera',{...base,view:{...base.view,yaw:10}}],
  ['light preset',{...base,light:'left'}],
  ['reference',reference,{hash:'one'}],
  ['reference hash',reference,{hash:'two'}]
 ]){
  await expect(name,'new',step,options)
  await expect(name,'hit',step,options)
 }
 await expect('missing hash','hash',reference)
 await expect('unchanged','hit')

 // Any change in the scene invalidates the result once.
 for(const [name,change] of [
  ['lighting',()=>{light.intensity=2}],
  ['light position',()=>{light.position.x=3}],
  ['pose',()=>{root.rotation.y=.5}],
  ['bone',()=>{bone.rotation.x=.5}],
  ['nested uniform',()=>{material.uniforms.rim.value.x=1}],
  ['original material',()=>{original.color.set('red')}],
  ['texture settings',()=>{texture.offset.x=.5}],
  ['texture image',()=>{texture.needsUpdate=true}],
  ['geometry buffer',()=>{position.setX(0,9);position.needsUpdate=true}]
 ]){
  const before=read()
  assert.equal(read(),before,name)
  change()
  assert.notEqual(read(),before,name)
  await expect(name,'changed')
  await expect(name,'hit')
 }

 // Bypass ignores the stored result and replaces it.
 const fresh={rows:[2]}
 await expect('bypass','bypass',base,{bypass:true,entry:fresh})
 assert.equal((await run()).value,fresh)

 assert.ok(clearFastCache()>0)
 await expect('cleared','new')
 await expect('stored again','hit')

 // Results are not reused or stored across a context loss.
 lost=true
 lose()
 const during=await run()
 assert.deepEqual([during.result,during.unstored],['renderer',1])
 lost=false
 await expect('restored','new')
 await expect('restored','hit')
 clearFastCache()
 const monitor=createMonitor(),ticket=await monitor.begin(base,null,read)
 lose()
 await monitor.end(ticket,{},10)
 assert.equal(monitor.summary().cache.unstored,1)
 await expect('lost while running','new')
 clearFastCache()
 console.log('fast-cache: ok')
}
main().catch(e=>{console.error(e);process.exitCode=1})
