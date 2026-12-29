'use strict'
// node --test tests/parts.cjs
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {pathToFileURL} = require('node:url')
const three = pathToFileURL(path.join(__dirname,'../node_modules/three/build/three.module.js')).href
const moduleOf = name => {
  const code = fs.readFileSync(path.join(__dirname,'../web',name),'utf8').replace("'three'",JSON.stringify(three))
  return import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'))
}

async function setup() {
  const [T,{partsController,pickUV},{topology}] = await Promise.all([import(three),moduleOf('parts.js'),moduleOf('mesh-worker.js')])
  const g = new T.BufferGeometry()
  g.setAttribute('position',new T.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0, 3,0,0, 4,0,0, 3,1,0],3))
  g.setAttribute('uv',new T.Float32BufferAttribute([0,0,.25,0,0,1, .5,0,1,0,.5,1],2))
  g.setIndex([0,1,2,3,4,5])
  const root = new T.Group(), scene = new T.Scene(), mesh = new T.Mesh(g)
  root.position.set(5,7,8)
  root.rotation.y = .2
  root.scale.setScalar(.01)
  mesh.name = '前髪'
  mesh.position.set(0,1,0)
  mesh.userData.original = mesh.material
  scene.add(root); root.add(mesh)
  const el = new EventTarget()
  el.ownerDocument = {createElement:()=>({remove(){}})}
  el.querySelector = ()=>null
  const panel = {root,scene,el,stage:{addEventListener(){},append(){}},r:{renderLists:{dispose(){}}}}
  const result = topology({position:g.attributes.position.array,index:g.index.array})
  const entries = new Map([[g,{result}]])
  const data = {meshes:()=>[mesh],entries,lines:new Map(),ready:()=>null,uv:()=>null,channel:()=>'uv'}
  const parts = partsController(panel,data,assert.fail)
  return {T,panel,mesh,g,parts,pickUV}
}

test('paginated mesh and bundle IDs match selected face coordinates before normalization', async ()=>{
  const {parts} = await setup()
  const list = await parts.listBundles({offset:1,limit:1})
  assert.equal(list.total,3)
  assert.deepEqual(list.items.map(i=>[i.id,i.triangleCount]),[['m1:b1',1]])
  const {face} = await parts.selectParts({ids:['m1:b2'],triangle:1})
  assert.equal(face.meshName,'前髪')
  assert.equal(face.bundleId,'m1:b2')
  assert.deepEqual(face.indices,[3,4,5])
  assert.deepEqual(face.local,[[3,0,0],[4,0,0],[3,1,0]])
  assert.deepEqual(face.uv,[[.5,0],[1,0],[.5,1]])
  assert.deepEqual(face.world.map(v=>v.map(n=>+n.toFixed(6))),[[3,1,0],[4,1,0],[3,2,0]])
})

test('solo, hide, ghost and reset leave original geometry and materials intact', async ()=>{
  const {panel,mesh,g,parts} = await setup()
  const ids = ['m1:b1'], index = g.index, original = mesh.material
  let events = 0
  panel.el.addEventListener('partchange',()=>events++)
  for (const mode of ['solo','hide','ghost']) {
    await parts.selectParts({ids,mode})
    assert.equal(mesh.material.visible,false)
    const kept = panel.scene.children[1]
    assert.deepEqual([...kept.geometry.index.array],mode==='solo'?[0,1,2]:[3,4,5])
    if (mode==='ghost') assert(panel.scene.children[2].material.opacity<1)
    assert.equal(g.index,index)
    assert.equal(mesh.geometry,g)
    assert.equal(g.attributes.position,kept.geometry.attributes.position)
  }
  await parts.selectParts({mode:'reset'})
  assert.equal(events,4)
  assert.equal(mesh.material,original)
  assert.equal(panel.scene.children.length,1)
  assert.deepEqual([...index.array],[0,1,2,3,4,5])
  parts.clear()
  assert.equal(parts.memoryBytes(),0)
})

test('UV hit follows visibility, channel and current triangle selection', async ()=>{
  const {parts,mesh,pickUV} = await setup()
  const pick = u=>pickUV([mesh],'uv',u,.25,parts.style)
  assert.equal(pick(.1).triangle,0)
  assert.equal(pick(.62).triangle,1)
  await parts.selectParts({ids:['m1:b2'],mode:'hide'})
  assert.equal(pick(.62),undefined)
  await parts.selectParts({ids:['m1'],mode:'highlight',triangle:0})
  assert.equal(parts.style(mesh,0),2)
  assert.equal(parts.style(mesh,1),1)
  assert.equal(pickUV([mesh],'uv1',.1,.25,parts.style),undefined)
})

test('red pen ignores hidden bundles and empty space in both model and UV views', async ()=>{
  const {T,parts,panel,mesh} = await setup()
  const {pickEdge} = await moduleOf('review-edges.js')
  const review = fs.readFileSync(path.join(__dirname,'../web/review.js'),'utf8')
  const code = `import {Raycaster,Vector2} from '${three}'; export ` +
    review.slice(review.indexOf('function locate('),review.indexOf('function stroke('))
  const {locate} = await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'))
  const root=panel.root, cam=new T.OrthographicCamera(-.5,4.5,1.5,-.5,.01,100)
  root.position.set(0,0,0); root.rotation.set(0,0,0); root.scale.setScalar(1)
  mesh.position.set(0,0,0)
  root.updateMatrixWorld(true)
  cam.position.z=2
  cam.updateMatrixWorld()
  const info={letter:'A',type:'model',rect:[0,0,500,200]}
  const frames=[{info,cam,root,faceVisible:parts.faceVisible}]
  const anchor=point=>locate({tool:'pen',points:[point]},frames)
  const edge=point=>pickEdge(frames,point,'sharp',1)
  await parts.selectParts({ids:['m1:b1'],mode:'hide'})
  for(const point of [[60,140],[240,140]]) {
    assert.equal(anchor(point).surface,undefined)
    assert.throws(()=>edge(point),/面をクリック/)
  }
  assert.equal(anchor([360,140]).surface.triangle,1)
  assert.equal(edge([360,140]).edge.triangle,1)
  info.uvLayout={channel:'uv',origin:[0,1],scale:[1,-1]}
  assert.throws(()=>edge([4,147]),/辺の近く/)
  assert.equal(edge([253,147]).edge.triangle,1)
  delete info.uvLayout
  await parts.selectParts({ids:['m1'],mode:'hide'})
  mesh.raycast=()=>assert.fail('a completely hidden mesh must not be raycast')
  assert.equal(anchor([360,140]).surface,undefined)
  assert.throws(()=>edge([360,140]),/面をクリック/)
})

test('invalid or stale commands never partially replace a valid selection', async ()=>{
  const {parts,panel} = await setup()
  await parts.selectParts({ids:['m1:b2'],mode:'highlight'})
  const before = parts.snapshot()
  for (const input of [
    {ids:['m1','m1:b3']},{ids:['m1:b2'],triangle:0},{ids:['m1'],triangle:2},
    {ids:[1]},{ids:['m1'],mode:'bad'},{ids:['m1'],triangle:-1},
  ]) await assert.rejects(parts.selectParts(input))
  await assert.rejects(parts.listBundles({limit:501}))
  await assert.rejects(parts.listBundles({offset:-1}))
  assert.deepEqual(parts.snapshot(),before)
  const pending = parts.selectParts({ids:['m1']})
  panel.root = null
  await assert.rejects(pending,/切り替わり/)
})

test('Blender provenance identifies original loops, source vertices, face, and real edges', async ()=>{
  const {T,mesh,g,parts} = await setup()
  mesh.userData.prism = {version:1,objectId:'m1',objectName:'A',meshName:'B',sourceSha256:'a'.repeat(64)}
  for (const [name,values] of Object.entries({
    vertex:[4,8,9,11,12,13],face:[7,7,7,7,8,8],corners:[4,4,4,4,3,3],
    next:[1,2,3,0,5,4],edge:[41,42,43,44,45,46],
  })) g.setAttribute('_prism_'+name,new T.Float32BufferAttribute(values,1))
  const {face} = await parts.selectParts({ids:['m1'],triangle:0})
  assert.deepEqual(face.source.edges,[41,42,null])
  assert.deepEqual(face.source.vertices,[4,8,9])
  assert.equal(face.source.corners,4)
  assert.equal(face.source.face,7)
  assert.equal(face.source.objectName,'A')
})
