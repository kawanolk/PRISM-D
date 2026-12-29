'use strict'
const assert=require('node:assert/strict')
const {test}=require('node:test')
const ready=Promise.all([import('three'),import('../web/review-edges.js')])

async function scene(indexed=true){
 const [T,tools]=await ready
 const geometry=new T.BufferGeometry()
 geometry.setAttribute('position',new T.Float32BufferAttribute([-.8,-.8,0,.8,-.8,0,0,.8,0],3))
 geometry.setAttribute('uv1',new T.Float32BufferAttribute([0,0,1,0,0,1],2))
 if(indexed)geometry.setIndex([0,1,2])
 // In the viewer, three's renderer has already calculated this cache.
 geometry.computeBoundingSphere()
 const mesh=new T.Mesh(geometry,new T.MeshBasicMaterial())
 mesh.name='襟'
 const root=new T.Group(),cam=new T.OrthographicCamera(-1,1,1,-1,.01,100)
 cam.position.z=2
 cam.updateMatrixWorld()
 root.add(mesh)
 root.updateMatrixWorld()
 const frame={root,cam,info:{letter:'B',type:'model',rect:[10,20,200,200]}}
 const pick=(pos=[110,192],kind='sharp')=>tools.pickEdge([frame],pos,kind,1)
 return {tools,pick,mesh,geometry,frame}
}

test('select nearest projected edge without editing the source and toggle by edge identity',async()=>{
 const {tools,pick,mesh,geometry}=await scene()
 const before=geometry.toJSON(),sharp=pick()
 assert.equal(sharp.anchor.panel,'B')
 assert.equal(sharp.edge.action,'markSharp')
 assert.equal(sharp.edge.mesh,'襟')
 assert.deepEqual(sharp.edge.path,[0])
 assert.deepEqual(sharp.edge.vertices,[0,1])
 assert.equal(sharp.edge.triangle,0)
 assert.deepEqual(sharp.points.map(v=>v.map(Math.round)),[[30,200],[190,200]])
 assert.equal(tools.sameEdge(sharp,pick([125,185])),true)
 const seam=pick([110,192],'seam')
 assert.equal(tools.sameEdge(sharp,seam),false)
 assert.equal(tools.sameEdge(sharp,pick([103,60])),false)
 const memo=tools.edgeComment('確認',[sharp,seam])
 assert.match(memo,/確認\nB.*シャープ.*襟.*0–1\nB.*UV分割/)
 const long='メモ'.repeat(500)
 assert.equal(tools.edgeComment(long,[seam]),long)
 assert.deepEqual(geometry.toJSON(),before)
 mesh.visible=false
 assert.throws(()=>pick(),/面をクリック/)
})

test('quad mode excludes suppressed diagonals and supports non-indexed faces',async()=>{
 const {pick,frame,mesh}=await scene(false)
 frame.hiddenEdge=(m,face)=>m===mesh&&face===0?0:-1
 mesh.material.visible=false
 assert.notDeepEqual(pick().edge.vertices,[0,1])
})

test('zoomed edges are clipped to their pane and off-screen edges cannot be picked',async()=>{
 const {pick,mesh}=await scene()
 mesh.scale.x=2
 mesh.updateMatrixWorld()
 const [a,b]=pick().points
 assert.ok(Math.abs(a[0]-10)<1e-8)
 assert.ok(Math.abs(b[0]-210)<1e-8)
 mesh.scale.setScalar(5)
 mesh.updateMatrixWorld()
 assert.throws(()=>pick(),/辺の近く/)
})

test('UV pick uses the saved channel and orientation and does not raycast',async()=>{
 const {pick,frame,mesh}=await scene()
 mesh.raycast=()=>assert.fail('unexpected 3D raycast')
 frame.info.uvLayout={channel:'uv1',origin:[.1,.9],scale:[.8,-.8]}
 const seam=pick([32,118],'seam')
 assert.equal(seam.edge.action,'markSeam')
 assert.deepEqual(seam.edge.vertices,[2,0])
 assert.deepEqual(seam.edge.uv,[[0,1],[0,0]])
 assert.deepEqual(seam.points,[[30,40],[30,200]])
 assert.throws(()=>pick([172,52]),/辺の近く/)
 frame.info.type='image'
 assert.throws(()=>pick(),/3Dモデル/)
})

test('large scene is rejected before raycasting or allocating an edge map',async()=>{
 const {pick,geometry,mesh}=await scene(false)
 geometry.attributes.position.count=3_000_000
 mesh.raycast=()=>assert.fail('unbounded raycast')
 assert.throws(()=>pick(),/面数が多い/)
})
