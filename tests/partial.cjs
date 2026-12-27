const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
globalThis.crypto??=require('node:crypto').webcrypto

async function main(){
 const T=await import('three')
 const source=fs.readFileSync(path.join(__dirname,'../web/textures.js'))
 const {ownedImages,imagePlugin,changedRanges,reuseGeometry,reuseTextures}=await import('data:text/javascript;base64,'+source.toString('base64'))
 const count=1000
 const geometry=(change=()=>{})=>{
  const g=new T.BufferGeometry(),position=new Float32Array(count*3).map((_,i)=>i%7)
  change(position)
  g.setAttribute('position',new T.BufferAttribute(position,3))
  g.setAttribute('uv',new T.BufferAttribute(new Float32Array(count*2),2))
  g.setIndex(new T.BufferAttribute(new Uint16Array(count*3).map((_,i)=>i%count),1))
  return g
 }
 const scene=(...meshes)=>{const g=new T.Group();g.add(...meshes);return g}
 const mesh=(g,material)=>new T.Mesh(g,material)

 // Ranges
 assert.deepEqual(changedRanges(new Uint8Array(9),new Uint8Array(9)),[])
 const scattered=new Uint8Array(10000).map((_,i)=>i%100===0?1:0)
 assert.deepEqual(changedRanges(new Uint8Array(10000),scattered),[[0,9901]])

 // Only the changed values are copied, and the old geometry survives.
 {
  const old=geometry(),next=geometry(p=>{p[4]=50;p[2500]=9})
  old.computeBoundingBox();old.computeBoundingSphere()
  let disposed=0
  old.addEventListener('dispose',()=>disposed++)
  const a=mesh(old),b=mesh(next)
  assert.deepEqual(reuseGeometry(scene(a),scene(b)),{geometries:1,buffers:1,bytes:8})
  assert.equal(b.geometry,old)
  assert.equal(a.geometry,next)
  a.geometry.dispose()
  assert.equal(disposed,0)
  const {position,uv}=old.attributes
  assert.deepEqual(position.updateRanges.map(r=>[r.start,r.count]),[[4,1],[2500,1]])
  assert.deepEqual(position.array,next.attributes.position.array)
  assert.equal(position.version,1)
  assert.equal(uv.version,0)
  assert.equal(old.boundingBox.max.y,50)
  assert.ok(old.boundingSphere.containsPoint(new T.Vector3().fromBufferAttribute(position,1)))
 }

 // Anything that is not a plain match keeps the new geometry.
 const rejected=(name,a,b)=>{
  const before=b.children.map(m=>m.geometry)
  assert.equal(reuseGeometry(a,b).geometries,0,name)
  assert.deepEqual(b.children.map(m=>m.geometry.uuid),before.map(g=>g.uuid),name)
 }
 const shared=geometry()
 rejected('shared geometry',scene(mesh(shared),mesh(shared)),scene(mesh(geometry()),mesh(geometry())))
 const first=geometry(),second=geometry()
 second.setAttribute('position',first.attributes.position)
 rejected('shared attribute',scene(mesh(first),mesh(second)),scene(mesh(geometry()),mesh(geometry())))
 rejected('skin',scene(new T.SkinnedMesh(geometry())),scene(new T.SkinnedMesh(geometry())))
 rejected('instances',scene(new T.InstancedMesh(geometry(),undefined,2)),scene(new T.InstancedMesh(geometry(),undefined,2)))
 const morph=()=>{const g=geometry();g.morphAttributes.position=[g.attributes.position.clone()];return g}
 rejected('morph',scene(mesh(morph())),scene(mesh(morph())))
 rejected('shared attribute in the new model',scene(mesh(geometry()),mesh(geometry())),scene(mesh(first),mesh(second)))
 const reindexed=geometry()
 reindexed.index.array[0]=5
 rejected('index values',scene(mesh(geometry())),scene(mesh(reindexed)))

 // Skinned meshes reuse the geometry only, never the skeleton.
 const skinned=({bone='hip',weight=1,inverse=0,move=0}={})=>{
  const g=geometry(p=>{p[4]+=move})
  g.setAttribute('skinIndex',new T.BufferAttribute(new Uint16Array(count*4),4))
  g.setAttribute('skinWeight',new T.BufferAttribute(new Float32Array(count*4).map((_,i)=>i%4?0:weight),4))
  const m=new T.SkinnedMesh(g),joint=new T.Bone()
  joint.name=bone
  m.add(joint)
  m.bind(new T.Skeleton([joint],[new T.Matrix4().makeTranslation(inverse,0,0)]),new T.Matrix4())
  return m
 }
 {
  const a=skinned(),b=skinned({move:50}),own=b.skeleton,kept=a.geometry
  assert.deepEqual(reuseGeometry(scene(a),scene(b)),{geometries:1,buffers:1,bytes:4})
  assert.equal(b.geometry,kept)
  assert.equal(b.skeleton,own)
  assert.notEqual(b.skeleton,a.skeleton)
  b.computeBoundingBox()
  assert.deepEqual([kept.boundingBox.max.y,b.boundingBox.max.y],[54,54])
 }
 for(const change of [{bone:'knee'},{weight:.5},{inverse:1}])rejected('skin '+JSON.stringify(change),scene(skinned()),scene(skinned(change)))
 const morphed=()=>{const m=skinned();m.geometry.morphAttributes.position=[m.geometry.attributes.position.clone()];return m}
 rejected('skinned morph',scene(morphed()),scene(morphed()))

 const interleaved=()=>{
  const g=geometry()
  g.setAttribute('position',new T.InterleavedBufferAttribute(new T.InterleavedBuffer(new Float32Array(count*3),3),3,0))
  return g
 }
 rejected('interleaved',scene(mesh(interleaved())),scene(mesh(interleaved())))
 const grouped=geometry()
 grouped.addGroup(0,3,0)
 rejected('groups',scene(mesh(geometry())),scene(mesh(grouped)))
 const unindexed=geometry()
 unindexed.setIndex(null)
 rejected('index',scene(mesh(geometry())),scene(mesh(unindexed)))
 const named=mesh(geometry())
 named.name='other'
 rejected('path',scene(mesh(geometry())),scene(named))

 // Identical images keep the uploaded source; ownership moves with it.
 const decode=async(images,data,side=1)=>{
  const bitmap={width:side,height:side,closed:0,close(){this.closed++}}
  const loader={isImageBitmapLoader:true,manager:{},load(url,done){done(bitmap)}}
  imagePlugin(images,false)({textureLoader:loader})
  await new Promise(done=>loader.load('data:image/png;base64,'+data,done))
  return bitmap
 }
 const from=ownedImages(),to=ownedImages()
 const [same,gone]=[await decode(from,'AAAA'),await decode(from,'BBBB')]
 const [copy,fresh]=[await decode(to,'AAAA'),await decode(to,'CCCC')]
 const textured=bitmap=>mesh(geometry(),new T.MeshBasicMaterial({map:new T.Texture(bitmap)}))
 const oldRoot=scene(textured(same),textured(gone)),newRoot=scene(textured(copy),textured(fresh))
 const started=[]
 const renderer={
  getContext:()=>({isContextLost:()=>false}),
  properties:{get:()=>({__webglTexture:{}})},
  initTexture:t=>started.push(t)
 }
 const digests=await Promise.all([from.digests(),to.digests()])
 assert.equal(reuseTextures(oldRoot,newRoot,from,to,digests,renderer),1)
 const [kept,changed]=newRoot.children.map(m=>m.material.map)
 assert.equal(kept.source,oldRoot.children[0].material.map.source)
 assert.equal(changed.image,fresh)
 assert.deepEqual(started.map(t=>t.uuid),[kept.uuid])
 from.dispose()
 assert.deepEqual([same,gone,copy,fresh].map(b=>b.closed),[0,1,1,0])
 to.dispose()
 assert.deepEqual([same,gone,copy,fresh].map(b=>b.closed),[1,1,1,1])
 // Another decoded size or an unknown digest is never reused.
 {
  const full=ownedImages(),small=ownedImages(),plain=ownedImages(false)
  const [big,reduced]=[await decode(full,'AAAA',4),await decode(small,'AAAA',2)]
  await decode(plain,'AAAA')
  assert.equal((await plain.digests()).size,0)
  const root=scene(textured(reduced))
  assert.equal(reuseTextures(scene(textured(big)),root,full,small,await Promise.all([full.digests(),small.digests()]),renderer),0)
  assert.equal(root.children[0].material.map.image,reduced)
  assert.equal(reuseTextures(scene(textured(big)),root,full,small,[new Map([[big,null]]),new Map([[reduced,null]])],renderer),0)
 }
 // A failed upload keeps the open bitmap and is tried again on the next draw.
 {
  const before=ownedImages(),after=ownedImages()
  const [old,next]=[await decode(before,'AAAA'),await decode(after,'AAAA')]
  const root=scene(textured(next)),map=root.children[0].material.map,version=map.version
  const failing={...renderer,initTexture(){throw Error('gl')}}
  assert.equal(reuseTextures(scene(textured(old)),root,before,after,await Promise.all([before.digests(),after.digests()]),failing),1)
  assert.equal(map.image,old)
  assert.ok(map.version>version)
  assert.deepEqual([old.closed,next.closed],[0,1])
 }
 console.log('partial: ok')
}
main().catch(e=>{console.error(e);process.exitCode=1})
