'use strict'
// node --test tests/mesh-display.cjs
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {pathToFileURL} = require('node:url')
const read = name => fs.readFileSync(path.join(__dirname,'..','web',name),'utf8')
const js = text => import('data:text/javascript;base64,'+Buffer.from(text).toString('base64'))
const worker = js(read('mesh-worker.js'))
const three = pathToFileURL(path.join(__dirname,'..','node_modules/three/build/three.module.js')).href
const parts = 'data:text/javascript;base64,'+Buffer.from(read('parts.js').replace("'three'",JSON.stringify(three))).toString('base64')
const checker = 'data:text/javascript;base64,'+Buffer.from(read('uv-checker.js').replace("'three'",JSON.stringify(three))).toString('base64')
const display = js(read('mesh-display.js').replace("'three'",JSON.stringify(three)).replace("'./parts.js'",JSON.stringify(parts)).replace("'./uv-checker.js'",JSON.stringify(checker)))
const square = [0,0,0, 1,0,0, 1,1,0, 0,1,0]
const triangles = [0,1,2,0,2,3]

test('UV checker accepts only available WebGL channels and the four repeat levels',async()=>{
  const {checkerSettings}=await import(checker)
  const current={uvChannel:'uv',checkerRepeat:1}
  const check=input=>checkerSettings(['uv','uv1','uv4'],current,input)
  assert.deepEqual(check(),current)
  assert.deepEqual(check({uvChannel:'uv1',checkerRepeat:4}),{uvChannel:'uv1',checkerRepeat:4})
  for(const uvChannel of ['uv0','uv2','uv4','normal',null])assert.throws(()=>check({uvChannel}),/UV/)
  for(const checkerRepeat of [0,3,16,'4',null,Infinity])assert.throws(()=>check({checkerRepeat}),/格子/)
})

test('the estimated count and retained wire edges agree, with or without an index', async () => {
  const {topology} = await worker, {wireIndices} = await display
  for (const indexed of [true,false]) {
    const position = Float32Array.from(indexed ? square : triangles.flatMap(i=>square.slice(i*3,i*3+3)))
    const index = indexed ? Uint16Array.from(triangles) : null
    const result = topology({position,index})
    assert.equal(result.quads,1)
    assert.deepEqual([...result.hidden],[2,0])
    assert.equal(result.labels,null)
    const wire = wireIndices({attributes:{position:{count:position.length/3}},index:index&&{array:index}},result)
    assert.deepEqual([...wire].map(i=>indexed?i:triangles[i]), [0,1,1,2,2,3,3,0])
  }
})

test('skip creases, concave boundaries, degenerates, different materials and nonmanifold edges', async () => {
  const {topology} = await worker
  const estimate = (p, indices=triangles, groups=[])=>topology({position:Float32Array.from(p),index:Uint16Array.from(indices),groups}).quads
  assert.equal(estimate([...square.slice(0,9),0,1,1]),0)
  assert.equal(estimate([...square.slice(0,9),1,2,0]),0)
  assert.equal(estimate([...square.slice(0,9),0,0,0]),0)
  assert.equal(estimate(square,triangles,[{start:0,count:3,materialIndex:0},{start:3,count:3,materialIndex:1}]),0)
  assert.equal(estimate(square,[0,1,2,2,0,3]),0)
  assert.equal(estimate([...square,0,1,1],[...triangles,0,2,4]),0)
  assert.throws(()=>estimate(square,[0,1,4]),/範囲外/)
})

test('connected strips retain their own component and shared boundaries', async () => {
  const {topology} = await worker
  const position = Float32Array.from([...square,2,0,0,2,1,0, 4,0,0,5,0,0,5,1,0])
  const index = Uint16Array.from([...triangles,1,4,5,1,5,2, 6,7,8])
  const result = topology({position,index})
  assert.equal(result.quads,2)
  assert.deepEqual([...result.hidden],[2,0,2,0,-1])
  assert.equal(result.bundles,2)
  assert.deepEqual([...result.labels],[0,0,0,0,0,0,1,1,1])
})

test('dense planar grids choose the diagonal of each cell exactly once', async () => {
  const {topology} = await worker
  const n=128, coords=[], indices=[]
  for(let y=0;y<=n;y++)for(let x=0;x<=n;x++){
    coords.push(x,y,0)
    const a=y*(n+1)+x
    if(x<n&&y<n)indices.push(a,a+1,a+n+2, a,a+n+2,a+n+1)
  }
  const result=topology({position:Float32Array.from(coords),index:Uint32Array.from(indices)})
  assert.equal(result.quads,n*n)
  assert.equal(result.bundles,1)
})

test('large vertex IDs survive the line buffer and unreferenced vertices create no bundles', async () => {
  const {topology} = await worker, {wireIndices} = await display
  const position = new Float32Array(65540*3)
  position.set(square,65536*3)
  const index = Uint32Array.from(triangles,i=>65536+i)
  const result = topology({position,index})
  assert.equal(result.bundles,1)
  assert.equal(result.labels,null)
  const wire = wireIndices({attributes:{position:{count:65540}},index:{array:index}},result)
  assert(wire instanceof Uint32Array)
  assert.equal(wire[0],65536)
})

test('invalid indices and non-finite positions fail cleanly', async () => {
  const {topology} = await worker
  assert.throws(()=>topology({position:Float32Array.from(square),index:new Uint32Array([0,1])}),/頂点数/)
  assert.throws(()=>topology({position:Float32Array.from([NaN,...square.slice(1)]),index:Uint16Array.from(triangles)}),/頂点位置/)
})

test('dedicated GLB pairs nonplanar source quads and joins loops by source vertex only',async()=>{
  const {topology}=await worker
  const position=Float32Array.from([...square.slice(0,9),0,1,3, ...square.slice(0,9)])
  const index=Uint16Array.from([...triangles,4,5,6])
  const source={
    vertex:[0,1,2,3,0,4,5],face:[4,4,4,4,9,9,9],
    corners:[4,4,4,4,3,3,3],next:[1,2,3,0,5,6,4],
  }
  assert.equal(topology({position,index}).quads,0)
  const result=topology({position,index,source})
  assert.equal(result.exact,true)
  assert.equal(result.quads,1)
  assert.equal(result.bundles,1)
  assert.deepEqual([...result.hidden],[2,0,-1])
  source.vertex[4]=8
  assert.equal(topology({position,index,source}).bundles,2)
})
