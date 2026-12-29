'use strict'
// node --test tests/model-diff.cjs
const {test}=require('node:test')
const assert=require('node:assert/strict')
const modules=Promise.all([import('three'),import('../web/model-diff.js'),import('../web/inspection-surface.js')])

async function fixture() {
 const [T,{measureModelDiff},{surface}]=await modules
 function model(id) {
  const root=new T.Group()
  const mesh=new T.Mesh(new T.PlaneGeometry(1,1),new T.MeshBasicMaterial())
  mesh.name='袖'
  mesh.userData.original=mesh.material
  root.add(mesh)
  return {root,mesh,a:{id,ext:'GLB'}}
 }
 const a=model('before.glb'), b=model('after.glb')
 const measure=async(input={},signal)=>measureModelDiff([a,b],input,signal,({a,b,options})=>surface(a,b,options))
 return {a,b,measure}
}

test('ignore viewer fits and rotation, retain file transforms and use millimetres',async()=>{
 const {a,b,measure}=await fixture()
 a.root.scale.setScalar(9)
 b.root.scale.setScalar(.1)
 a.root.position.x=22
 b.root.rotation.z=Math.PI/2
 const unchanged=await measure()
 assert.equal(unchanged.report.maxMm,0)
 assert.equal(unchanged.colors.size,0)
 b.mesh.position.z=.001
 b.mesh.geometry.attributes.position.setZ(2,.003)
 const {report,colors}=await measure({thresholdMm:2})
 assert.equal(report.method,'vertices')
 assert.equal(report.comparedVertices,4)
 assert.equal(report.changedVertices,1)
 assert.deepEqual(report.changedParts,['袖'])
 assert.equal(report.worst.vertex,2)
 assert(Math.abs(report.worst.positionMm[2]-4)<1e-6)
 assert(Math.abs(report.meanMm-1.75)<1e-6)
 const data=colors.get(b.mesh)
 assert.equal(data.byteLength,4)
 assert(data[2]>0&&data[0]===0)
 const numeric=await measure({thresholdMm:2,show:false})
 assert.equal(numeric.colors,null)
 assert.deepEqual(numeric.report,{...report,show:false})
})

test('incompatible indexing uses bidirectional samples in A to B order',async()=>{
 const {b,measure}=await fixture()
 b.mesh.geometry=b.mesh.geometry.toNonIndexed()
 b.mesh.position.z=.01
 const {report,samples}=await measure()
 assert.equal(report.method,'surface')
 assert.equal(report.comparedVertices,0)
 assert.equal(report.maxMm,null)
 assert.equal(report.unmatched[0].reason,'topology')
 assert(Math.abs(report.surface.aToB.maxMm-10)<1e-5)
 assert.equal(report.surface.aToB.positionMm[2],0)
 assert(Math.abs(report.surface.bToA.positionMm[2]-10)<1e-5)
 assert(samples.length>0&&samples.length<=2000)
 assert(!JSON.stringify(report).includes('heat'))
})

test('no pairing of duplicate names, additions and removals',async()=>{
 const {a,b,measure}=await fixture()
 const old=a.mesh.clone(),fresh=b.mesh.clone()
 old.name='廃止'
 fresh.name='追加'
 a.root.add(old)
 b.root.add(fresh,b.mesh.clone())
 const {report}=await measure({show:false})
 assert.deepEqual(report.removedParts,['廃止'])
 assert.deepEqual(report.addedParts,['追加'])
 assert.deepEqual(report.unmatched,[{name:'袖',reason:'duplicate'}])
 assert.equal(report.comparedVertices,0)
})

test('invalid inputs, nonfinite coordinates and cancellation yield no stale result',async()=>{
 const {a,measure}=await fixture()
 for (const invalid of [{thresholdMm:-1},{thresholdMm:NaN},{show:1},{other:1},null]) await assert.rejects(measure(invalid))
 const stop=new AbortController()
 stop.abort()
 await assert.rejects(measure({},stop.signal),{name:'AbortError'})
 a.mesh.geometry.attributes.position.setX(0,NaN)
 await assert.rejects(measure(),/不正/)
})

test('oversize mismatches stop before copying geometry or launching a surface worker',async()=>{
 const {a,b,measure}=await fixture()
 a.mesh.geometry.attributes.position.count=400001
 const {report}=await measure()
 assert.equal(report.method,'partial')
 assert.equal(report.surface,undefined)
 assert(report.notes.some(n=>n.includes('40 万')))
 b.mesh.geometry.attributes.position.count=4096*4096+1
 await assert.rejects(measure(),/色分け/)
})

test('one million vertices use one byte per displayed vertex plus texture row padding',async()=>{
 const [T]=await modules
 const {a,b,measure}=await fixture()
 const count=999999
 for(const panel of [a,b]){
  const g=new T.BufferGeometry()
  g.setAttribute('position',new T.BufferAttribute(new Float32Array(count*3),3))
  panel.mesh.geometry=g
 }
 b.mesh.geometry.attributes.position.setZ(count-1,.002)
 const {report,colors}=await measure()
 assert.equal(report.comparedVertices,count)
 assert.equal(report.changedVertices,1)
 assert.equal(report.worst.vertex,count-1)
 assert(colors.get(b.mesh).byteLength<count+512)
 assert(colors.get(b.mesh)[count-1]>0)
})
