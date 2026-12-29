'use strict'
// Usage: node tests/smoke.cjs <path-to-built-PRISM-D-server[.exe]> [--browser]
const assert=require('node:assert/strict')
const {spawn}=require('node:child_process')
const {createHash}=require('node:crypto')
const fs=require('node:fs')
const http=require('node:http')
const net=require('node:net')
const os=require('node:os')
const path=require('node:path')
const zlib=require('node:zlib')

const argv=process.argv.slice(2)
const withBrowser=argv.includes('--browser')
const target=argv.find(a=>!a.startsWith('--'))
const binary=target?path.resolve(target):''
const META=/<meta name="astra-runtime" content="rust">/
const DETACH={route:'/workspace',body:id=>({action:'detach',model:id})}
const REVIEW={route:'/review'}
const WASM='/node_modules/three/examples/jsm/libs/draco/draco_decoder.wasm'
const IMPORTMAP_SHA256='Ar1XcaSDZhGpWRo8pPhhJ5uS97Bw32zSk5BeRXOL6N4='
const CSP=["default-src 'none'",`script-src 'self' 'sha256-${IMPORTMAP_SHA256}' 'wasm-unsafe-eval'`,"style-src 'self' 'unsafe-inline'","img-src 'self' blob: data:","connect-src 'self' blob: data:","worker-src 'self' blob:","font-src 'self'","frame-ancestors 'none'","base-uri 'none'","object-src 'none'","form-action 'self'"].join('; ')
const SECURITY=[['cache-control','no-store'],['x-content-type-options','nosniff'],['x-frame-options','DENY'],['content-security-policy',CSP],['referrer-policy','no-referrer'],['cross-origin-resource-policy','same-origin']]
const ROOT=path.join(__dirname,'..')
const JSM='/node_modules/three/examples/jsm/'
const FBX_MODULES=[JSM+'loaders/FBXLoader.js']
const GLTF_MODULES=[JSM+'loaders/GLTFLoader.js',JSM+'loaders/DRACOLoader.js',JSM+'libs/meshopt_decoder.module.js','/vendor/three-vrm/three-vrm.module.js']
// A header without any objects. The server stores it, but it has nothing to show.
const EMPTY_FBX=Buffer.concat([Buffer.from('Kaydara FBX Binary  \0','latin1'),Buffer.from([0x1a,0,0xe8,0x1c,0,0]),Buffer.alloc(32)])
const nfc=s=>String(s).normalize('NFC')
const WAIT=30000
const PNG_SIG=Buffer.from([137,80,78,71,13,10,26,10])
const digest=b=>createHash('sha256').update(b).digest('hex')
const log=(...a)=>console.log('[smoke]',...a)

function within(promise,ms,label){
 let t
 return Promise.race([promise,new Promise((_,reject)=>{t=setTimeout(()=>reject(Error('timeout: '+label)),ms)})]).finally(()=>clearTimeout(t))
}

function box(width,height=.25,depth=.1){
 const x=width/2,y=height/2,z=depth/2
 const pos=new Float32Array([-x,-y,-z,x,-y,-z,x,y,-z,-x,y,-z,-x,-y,z,x,-y,z,x,y,z,-x,y,z])
 const idx=new Uint16Array([0,2,1,0,3,2,4,5,6,4,6,7,0,1,5,0,5,4,3,7,6,3,6,2,0,4,7,0,7,3,1,2,6,1,6,5])
 const bytes=Buffer.concat([Buffer.from(pos.buffer),Buffer.from(idx.buffer)])
 const gltf={
  asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],nodes:[{name:'Sample',mesh:0}],
  meshes:[{primitives:[{attributes:{POSITION:0},indices:1,material:0}]}],
  materials:[{name:'TestBlue',pbrMetallicRoughness:{baseColorFactor:[.12,.33,.9,1]}}],
  buffers:[{byteLength:bytes.length}],bufferViews:[{buffer:0,byteOffset:0,byteLength:pos.byteLength},{buffer:0,byteOffset:pos.byteLength,byteLength:idx.byteLength}],
  accessors:[{bufferView:0,componentType:5126,count:8,type:'VEC3',min:[-x,-y,-z],max:[x,y,z]},
             {bufferView:1,componentType:5123,count:idx.length,type:'SCALAR'}]
 }
 return glb(gltf,bytes)
}

function glb(gltf,bytes){
 const src=JSON.stringify(gltf)
 const json=Buffer.from(src.padEnd(Math.ceil(src.length/4)*4))
 const chunk=(...values)=>{const b=Buffer.alloc(4*values.length);values.forEach((v,i)=>b.writeUInt32LE(v,4*i));return b}
 return Buffer.concat([chunk(0x46546c67,2,28+json.length+bytes.length,json.length,0x4e4f534a),json,chunk(bytes.length,0x004e4942),bytes])
}

const crcTable=Array.from({length:256},(_,n)=>{let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0})
const crc=b=>{let c=0xffffffff;for(const v of b)c=crcTable[(c^v)&255]^(c>>>8);return (c^0xffffffff)>>>0}
function png(w,h,rgb){
 const raw=Buffer.alloc((w*4+1)*h)
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){const o=y*(w*4+1)+1+x*4,c=typeof rgb==='function'?rgb(x,y):rgb;raw[o]=c[0];raw[o+1]=c[1];raw[o+2]=c[2];raw[o+3]=c[3]??255}
 const chunk=(type,data)=>{
  const len=Buffer.alloc(4),sum=Buffer.alloc(4),body=Buffer.concat([Buffer.from(type,'ascii'),data])
  len.writeUInt32BE(data.length);sum.writeUInt32BE(crc(body))
  return Buffer.concat([len,body,sum])
 }
 const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(w,0);ihdr.writeUInt32BE(h,4);ihdr[8]=8;ihdr[9]=6
 return Buffer.concat([PNG_SIG,chunk('IHDR',ihdr),chunk('IDAT',zlib.deflateSync(raw)),chunk('IEND',Buffer.alloc(0))])
}

// A quad with a large base color (four distinct corners, one translucent), a
// large normal map and a small emissive map.
function textured(){
 const corner=(x,y)=>y<512?(x<1024?[255,0,0]:[0,255,0]):(x<1024?[0,0,255]:[200,120,40,128])
 const images=[png(2048,1024,corner),png(1024,2048,[128,128,255]),png(64,32,[9,9,9])]
 const floats=values=>Buffer.from(new Float32Array(values).buffer)
 const parts=[floats([-1,-.5,0,1,-.5,0,1,.5,0,-1,.5,0]),floats([0,1,1,1,1,0,0,0]),Buffer.from(new Uint16Array([0,1,2,0,2,3]).buffer),...images]
 const bufferViews=[],chunks=[]
 let byteOffset=0
 for(const part of parts){
  const padded=Buffer.concat([part,Buffer.alloc(-part.length&3)])
  bufferViews.push({buffer:0,byteOffset,byteLength:part.length})
  chunks.push(padded);byteOffset+=padded.length
 }
 return glb({
  asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],nodes:[{name:'Quad',mesh:0}],
  meshes:[{primitives:[{attributes:{POSITION:0,TEXCOORD_0:1},indices:2,material:0}]}],
  materials:[{alphaMode:'BLEND',pbrMetallicRoughness:{baseColorTexture:{index:0}},normalTexture:{index:1},emissiveTexture:{index:2},emissiveFactor:[1,1,1]}],
  textures:[0,1,2].map(source=>({source,sampler:0})),samplers:[{wrapS:33071,wrapT:33648}],
  images:images.map((_,i)=>({bufferView:3+i,mimeType:'image/png'})),
  buffers:[{byteLength:byteOffset}],bufferViews,
  accessors:[{bufferView:0,componentType:5126,count:4,type:'VEC3',min:[-1,-.5,0],max:[1,.5,0]},
             {bufferView:1,componentType:5126,count:4,type:'VEC2'},{bufferView:2,componentType:5123,count:6,type:'SCALAR'}]
 },Buffer.concat(chunks))
}

function findByHash(dir,hash){
 if(!fs.existsSync(dir))return null
 for(const f of fs.readdirSync(dir)){
  const p=path.join(dir,f)
  if(fs.statSync(p).isFile()&&digest(fs.readFileSync(p))===hash)return p
 }
 return null
}

function start(dataDir){
 const child=spawn(binary,['--no-open','--port','0','--idle-seconds','90','--data-dir',dataDir],{stdio:['ignore','pipe','pipe'],windowsHide:true})
 const server={child,output:'',base:null,done:false}
 server.exited=new Promise(resolve=>{
  child.once('exit',(code,signal)=>{server.done=true;resolve({code,signal})})
  child.once('error',error=>{server.done=true;resolve({code:null,error})})
 })
 server.url=new Promise((resolve,reject)=>{
  const read=chunk=>{
   server.output+=chunk
   const m=/http:\/\/127\.0\.0\.1:\d+\//.exec(server.output)
   if(m&&!server.base){server.base=m[0];resolve(m[0])}
  }
  child.stdout.setEncoding('utf8').on('data',read)
  child.stderr.setEncoding('utf8').on('data',read)
  server.exited.then(r=>reject(Error('exited before URL '+JSON.stringify(r)+'\n'+server.output)))
 })
 server.url.catch(()=>{})
 return server
}

async function stop(server){
 if(!server.done&&server.base){
  try{await fetch(new URL('/exit',server.base),{method:'POST',headers:{'X-Astra':'1'},signal:AbortSignal.timeout(5000)})}catch{}
 }
 try{return await within(server.exited,20000,'shutdown')}catch{}
 server.child.kill()
 try{return await within(server.exited,10000,'kill')}catch{}
 server.child.kill('SIGKILL')
 return within(server.exited,5000,'force kill').catch(()=>({code:null}))
}

function portClosed(base){
 const port=Number(new URL(base).port)
 return new Promise(resolve=>{
  const s=net.connect(port,'127.0.0.1')
  s.once('connect',()=>{s.destroy();resolve(false)})
  s.once('error',()=>resolve(true))
  s.setTimeout(5000,()=>{s.destroy();resolve(true)})
 })
}

function api(base,key){
 const headers=extra=>({...(key?{'X-Astra-Project':key}:{}),...extra})
 const send=(route,init={})=>fetch(new URL(route,base),{cache:'no-store',redirect:'manual',signal:AbortSignal.timeout(WAIT),...init,headers:headers(init.headers)})
 const c={
  get:(route,extra={})=>send(route,{headers:extra}),
  post:(route,body,extra={})=>send(route,{method:'POST',headers:{'X-Astra':'1',...(body===undefined?{}:{'Content-Type':'application/json'}),...extra},body:body===undefined?undefined:JSON.stringify(body)}),
  async json(route,body){const r=await c.post(route,body);assert.equal(r.status,200,route);return r.json()},
  async library(){const r=await c.get('/library');assert.equal(r.status,200,'library');const rows=await r.json();assert(Array.isArray(rows),'library array');return rows},
  async upload(name,bytes,model=''){
   const r=await send('/import',{method:'POST',headers:{'X-Astra':'1','X-Astra-File':encodeURIComponent(name),'X-Astra-Model':encodeURIComponent(model),'Content-Type':'application/octet-stream'},body:bytes})
   return r.ok?r.json():{status:r.status}
  },
 }
 return c
}

function raw(base,method,route,headers,body){
 const port=new URL(base).port
 return new Promise((resolve,reject)=>{
  const req=http.request({host:'127.0.0.1',port,method,path:route,headers,timeout:WAIT},res=>{
   const chunks=[]
   res.on('data',d=>chunks.push(d))
   res.on('end',()=>{const bytes=Buffer.concat(chunks);resolve({status:res.statusCode,headers:res.headers,bytes,body:bytes.toString('utf8')})})
   res.on('error',reject)
  })
  req.on('timeout',()=>req.destroy(Error('timeout: raw '+route)))
  req.on('error',reject)
  req.end(body)
 })
}

// Top-level statements other than @layer. Such rules would beat every layer.
function unlayered(css){
 let depth=0,top=''
 for(const ch of css.replace(/\/\*[\s\S]*?\*\//g,'')){
  if(ch==='{')depth++
  else if(ch==='}'){depth--;assert(depth>=0,'unbalanced } in CSS');if(!depth)top+=';'}
  else if(!depth)top+=ch
 }
 assert.equal(depth,0,'unbalanced { in CSS')
 return top.split(';').map(s=>s.trim()).filter(s=>s&&!s.startsWith('@layer '))
}

async function checkClient(c,base){
 const index=await c.get('/')
 assert.equal(index.status,200,'index')
 const html=await index.text()
 assert.match(html,META,'meta marker')
 assert.match(html,/<title>PRISM-D · モデル比較<\/title>/,'PRISM-D title')
 assert.match(html,/<strong>PRISM-D<\/strong>/,'PRISM-D brand')
 for(const [k,v] of SECURITY)assert.equal(index.headers.get(k),v,'header '+k)
 const inline=[...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(m=>!/\bsrc\s*=/i.test(m[1]))
 assert.equal(inline.length,1,'single inline script')
 assert.match(inline[0][1],/\btype\s*=\s*["']importmap["']/i,'inline script is importmap')
 assert.equal(createHash('sha256').update(inline[0][2],'utf8').digest('base64'),IMPORTMAP_SHA256,'importmap hash')
 const directives=new Map(index.headers.get('content-security-policy').split(';').map(d=>d.trim().split(/\s+/)).map(([n,...v])=>[n,v]))
 const scriptSrc=directives.get('script-src')||[]
 assert(scriptSrc.includes(`'sha256-${IMPORTMAP_SHA256}'`),'script-src importmap hash')
 assert(!scriptSrc.includes("'unsafe-eval'")&&!scriptSrc.includes("'unsafe-inline'"),'script-src strict')
 assert.deepEqual(directives.get('default-src'),["'none'"],'default-src none')
 assert.doesNotMatch(html,/\b(?:src|href)\s*=\s*["']\s*(?:https?:)?\/\//i,'remote asset in index')
 const appRef=/\bsrc\s*=\s*["']([^"']*app\.js)["']/.exec(html)
 assert(appRef,'index loads app.js')
 const appUrl=new URL(appRef[1],base)
 assert.equal(appUrl.origin,new URL(base).origin)
 const app=await c.get(appUrl.pathname)
 assert.equal(app.status,200,'app.js')
 assert.match(app.headers.get('content-type')||'',/javascript/)
 const appText=await app.text()
 assert.doesNotMatch(appText,/\bimport\b[^;'"]*["']\s*https?:\/\//,'remote import')
 assert.doesNotMatch(html+appText,/projectSync|["'#]sync["']|Tripo/,'cloud sync removed')
 const cloud=await c.post('/sync')
 await cloud.arrayBuffer()
 assert.equal(cloud.status,404,'no cloud sync endpoint')
 const sheets=[...html.matchAll(/<link\b[^>]*\brel=["']stylesheet["'][^>]*\bhref=["']([^"']+)["']/gi)].map(m=>new URL(m[1],base).pathname)
 assert.equal(sheets.at(-1),'/theme.css','theme is the last stylesheet')
 const nested=await c.get('/web/app.js')
 await nested.arrayBuffer()
 assert.equal(nested.status,404,'client is served from the root only')
 for(const asset of [...sheets,'/inspection.css','/vision.js','/vision-worker.js','/vendor/three-vrm/three-vrm.module.js','/node_modules/opencv-for-chrome-extensions/opencv.js','/node_modules/lucide/dist/umd/lucide.min.js']){
  const res=await c.get(asset)
  assert.equal(res.status,200,`${asset} served`)
  assert.match(res.headers.get('content-type')||'',asset.endsWith('.css')?/text\/css/:/javascript/,`${asset} content-type`)
  const text=await res.text()
  assert(text.length>0,`${asset} nonempty`)
  if(asset.endsWith('.css'))assert.deepEqual(unlayered(text),[],`${asset} has rules outside a cascade layer`)
  if(asset===sheets[0])assert.match(text.replace(/\/\*[\s\S]*?\*\//g,''),/^\s*@layer tokens, base, layout, theme, vision, inspection;/,'layer order comes first')
 }
 const wasm=await c.get(WASM)
 assert.equal(wasm.status,200,'wasm served')
 assert.match(wasm.headers.get('content-type')||'',/application\/wasm/,'wasm content-type')
 assert.deepEqual(Buffer.from(await wasm.arrayBuffer()).subarray(0,4),Buffer.from([0,97,115,109]),'wasm magic')
 const ping=await c.get('/ping')
 assert.equal(ping.status,200,'ping')
 await ping.json()
}

// http.request neither adds Accept-Encoding nor decodes the response.
async function checkEncoding(base){
 const table=/const ASSETS[^=]*= &\[([\s\S]*?)\];/.exec(fs.readFileSync(path.join(ROOT,'build.rs'),'utf8'))
 const assets=[...table[1].matchAll(/"([^"]+)"/g)].map(m=>m[1])
 assert(assets.includes('app.js')&&assets.includes(WASM.slice(1)),'asset table')
 for(const asset of assets){
  const plain=await raw(base,'GET','/'+asset,{})
  const packed=await raw(base,'GET','/'+asset,{'accept-encoding':'gzip, deflate, br'})
  for(const r of [plain,packed]){
   assert.equal(r.status,200,asset)
   assert.equal(r.headers.vary,'Accept-Encoding',asset+' vary')
   for(const [k,v] of SECURITY)assert.equal(r.headers[k],v,asset+' header '+k)
  }
  assert.equal(plain.headers['content-encoding'],undefined,asset+' identity')
  assert.equal(packed.headers['content-encoding'],'gzip',asset+' gzip')
  assert.equal(packed.headers['content-type'],plain.headers['content-type'],asset+' content-type')
  assert(packed.bytes.length<plain.bytes.length,asset+' compressed')
  assert(zlib.gunzipSync(packed.bytes).equals(plain.bytes),asset+' same bytes')
  // The build adds the runtime marker to index.html.
  if(asset!=='index.html')assert(plain.bytes.equals(fs.readFileSync(path.join(ROOT,asset.includes('/')?'':'web',asset))),asset+' matches its source')
 }
 for(const [accept,encoding] of [['identity'],['br'],['gzip;q=0'],['gzip; q=0.000, *;q=1'],['*;q=0'],['*','gzip'],['br;q=1, GZIP;q=0.5','gzip']]){
  const r=await raw(base,'GET','/app.js',{'accept-encoding':accept})
  assert.equal(r.status,200,accept)
  assert.equal(r.headers['content-encoding'],encoding,'Accept-Encoding: '+accept)
 }
 const head=await raw(base,'HEAD','/app.js',{'accept-encoding':'gzip'})
 assert.equal(head.status,200,'HEAD')
 assert.equal(head.headers['content-encoding'],'gzip','HEAD encoding')
 assert.equal(head.bytes.length,0,'HEAD body')
 const ping=await raw(base,'GET','/ping',{'accept-encoding':'gzip'})
 assert.equal(ping.headers['content-encoding'],undefined,'API responses are not compressed')
}

async function checkGuards(base,dataDir){
 const json={'content-type':'application/json'}
 const forged=JSON.stringify({action:'create',name:'forged'})
 for(const headers of [json,{...json,'x-astra':'0'},{...json,'x-astra':'yes'},{...json,'x-astra':'1',origin:'http://example.invalid'},{...json,'x-astra':'1',host:'evil.example'}]){
  const r=await raw(base,'POST','/workspace',headers,forged)
  assert(r.status>=400&&r.status<500,'guard '+JSON.stringify(headers)+' -> '+r.status)
 }
 assert(!fs.existsSync(path.join(dataDir,'Projects','forged')),'forged project created')
 for(const headers of [{},{'x-astra':'1',origin:'http://example.invalid'}]){
  const r=await raw(base,'POST','/exit',headers,'')
  assert(r.status>=400&&r.status<500,'exit guard '+JSON.stringify(headers))
 }
 const same=await raw(base,'POST','/workspace',{...json,'x-astra':'1',origin:new URL(base).origin},JSON.stringify({action:'list'}))
 assert.equal(same.status,200,'same-origin request allowed')
 const rebinding=await raw(base,'GET','/',{host:'evil.example'})
 assert(rebinding.status>=400,'foreign Host accepted')
 for(const route of ['/Note.json','/Projects/','/Projects','/Models/','/..%2fNote.json','/%2e%2e/','/../','/..\\Note.json']){
  const r=await raw(base,'GET',route,{})
  assert(r.status<300||r.status>=400,'redirect '+route)
  assert(!(r.status===200&&!META.test(r.body)),'served '+route)
 }
 assert.equal((await api(base).get('/ping')).status,200,'alive after guards')
}

async function checkProjects(base,dataDir){
 const anon=api(base)
 const name='スモーク 衣装 #1・帽子'
 const created=await anon.json('/workspace',{action:'create',name})
 const key=created?.id
 assert(typeof key==='string'&&key,'project id')
 const folder=path.join(dataDir,'Projects',name),models=path.join(folder,'Models')
 assert.equal(JSON.parse(fs.readFileSync(path.join(folder,'Project.json'))).id,key)
 for(const bad of ['../invalid','..','a/b','a\\b','']){
  const r=await anon.post('/workspace',{action:'create',name:bad})
  const v=r.ok?await r.json():null
  assert(!v?.id,'bad project name accepted: '+bad)
 }
 assert(!fs.existsSync(path.join(dataDir,'invalid'))&&!fs.existsSync(path.join(dataDir,'Projects','invalid')))
 const dup=await anon.post('/workspace',{action:'create',name})
 const dupValue=dup.ok?await dup.json():null
 assert(!dupValue?.id,'duplicate project name')
 assert(JSON.stringify(await anon.json('/workspace',{action:'list'})).includes(key),'project list')
 const c=api(base,key)
 const info=JSON.stringify(await c.json('/workspace',{action:'info'}))
 assert(nfc(info).includes(nfc(name))||info.includes(key),'project info')
 assert.deepEqual(await c.library(),[])

 const fileName='衣装 #1・帽子.glb'
 const a=box(.5),b=box(.7),b2=box(.9),extra=box(1.1)
 const first=await c.upload(fileName,a)
 assert(first?.name,'import '+JSON.stringify(first))
 const idA=first.name
 assert.equal(nfc(idA),nfc(fileName))
 assert.deepEqual(fs.readFileSync(path.join(models,idA)),a)
 assert(!findByHash(path.join(dataDir,'Models'),digest(a)),'root copy for named project import')
 let rows=await c.library()
 const rowA=rows.find(r=>r.id===idA)
 assert(rowA&&rowA.fileVersion!=null&&rowA.url,'library row')
 const served=await c.get(rowA.url)
 assert.equal(served.status,200,'model url')
 assert.deepEqual(Buffer.from(await served.arrayBuffer()),a)
 const count=rows.length
 const again=await c.upload(fileName,a)
 rows=await c.library()
 assert.equal(rows.length,count,'duplicate bytes not copied again')
 assert(again?.name&&rows.some(r=>r.id===again.name),'duplicate returns existing')
 const second=await c.upload(fileName,b)
 const idB=second?.name
 assert(idB&&idB!==idA,'same name new content gets new id')
 assert.deepEqual(fs.readFileSync(path.join(models,idB)),b)
 assert.deepEqual(fs.readFileSync(path.join(models,idA)),a)
 assert.equal((await c.library()).length,count+1)
 assert(!findByHash(path.join(dataDir,'Models'),digest(b)),'root copy for named project import')

 const rootBytes=box(1.3)
 const rootImport=await anon.upload('ルート 確認.glb',rootBytes)
 assert(rootImport?.name,'root import '+JSON.stringify(rootImport))
 assert(findByHash(path.join(dataDir,'Models'),digest(rootBytes)),'root import copy')
 assert(!findByHash(models,digest(rootBytes)),'root import copied into named project')
 assert.equal((await c.library()).length,count+1,'root import listed in named project')

 const outside=[path.join(dataDir,'escape.glb'),path.join(dataDir,'Projects','escape.glb'),path.join(folder,'escape.glb')]
 for(const bad of ['../escape.glb','..\\escape.glb','../../escape.glb','sub/escape.glb']){
  const r=await c.upload(bad,extra)
  assert(!r?.name,'unsafe import name accepted '+bad+' -> '+r?.name)
 }
 for(const f of outside)assert(!fs.existsSync(f),'escaped '+f)
 assert(!fs.existsSync(path.join(models,'sub')))

 const version=async id=>{const row=(await c.library()).find(r=>r.id===id);assert(row&&row.fileVersion!=null,'fileVersion '+id);return row.fileVersion}
 const refuse=async(route,body)=>assert.strictEqual(await c.json(route,body),false,route+' '+JSON.stringify(body))
 const wrong=[{sha256:'0'.repeat(64)},{fileVersion:String(await version(idA))+'x'},{id:'missing.glb'}]
 const vA=await version(idA),vB=await version(idB)
 const adoptA={action:'adopt',id:idA,title:'衣装',expected:null,fileVersion:vA,sha256:digest(a)}
 const adoptedPath=path.join(folder,'Adopted.json')
 for(const w of wrong)await refuse('/adopt',{...adoptA,...w})
 assert(!fs.existsSync(adoptedPath))
 assert.strictEqual(await c.json('/adopt',adoptA),true)
 const record=JSON.parse(fs.readFileSync(adoptedPath))['model:'+idA]
 assert.equal(nfc(record.file),nfc('Projects/'+name+'/Models/'+idA))
 assert.equal(record.sha256,digest(a))
 const libraryA=(await c.library()).find(r=>r.id===idA)
 assert(libraryA,'library '+idA)
 assert.equal(libraryA.adoptedSha256,digest(a))
 const adoptedBytes=fs.readFileSync(adoptedPath)
 for(const w of wrong)await refuse('/adopt',{...adoptA,expected:idA,...w})
 assert.deepEqual(fs.readFileSync(adoptedPath),adoptedBytes)

 const selectionPath=path.join(folder,'Selection.json')
 const sel=[{id:idA,fileVersion:vA,sha256:digest(a)},{id:idB,fileVersion:vB,sha256:digest(b)}]
 const mismatches=s=>s.flatMap((_,i)=>wrong.map(w=>s.map((e,j)=>i===j?{...e,...w}:e)))
 for(const s of mismatches(sel))await refuse('/selection',s)
 assert(!fs.existsSync(selectionPath))
 assert.strictEqual(await c.json('/selection',sel),true)
 const saved=JSON.parse(fs.readFileSync(selectionPath))
 assert.equal(saved.A.id,idA)
 assert.equal(saved.B.id,idB)
 assert.equal(saved.A.sha256,digest(a))
 assert.equal(saved.B.sha256,digest(b))
 const selectionBytes=fs.readFileSync(selectionPath)

 const fileB=path.join(models,idB),later=new Date(Date.now()+60000)
 fs.writeFileSync(fileB,b2)
 fs.utimesSync(fileB,later,later)
 const vB2=await version(idB)
 assert.notDeepEqual(vB2,vB,'fileVersion changes after replacement')
 for(const s of [sel,[sel[0],{...sel[1],fileVersion:vB2}],[sel[0],{...sel[1],sha256:digest(b2)}]])await refuse('/selection',s)
 assert.deepEqual(fs.readFileSync(selectionPath),selectionBytes)
 const adoptB={action:'adopt',id:idB,title:'衣装',expected:null,fileVersion:vB,sha256:digest(b)}
 for(const control of [adoptB,{...adoptB,fileVersion:vB2},{...adoptB,sha256:digest(b2)}])await refuse('/adopt',control)
 assert.deepEqual(fs.readFileSync(adoptedPath),adoptedBytes)

 const drawing=png(8,8,[220,60,60])
 const before=(await c.library()).length
 const attach=async()=>{
  const ref=await c.upload('設定画 #1 正面.png',drawing,idA)
  assert(ref?.name,'reference import '+JSON.stringify(ref))
  const list=await c.library()
  assert.equal(list.length,before,'reference is not a model')
  assert(list.find(r=>r.id===idA).referenceFile,'reference attached')
  assert(findByHash(path.join(folder,'References'),digest(drawing)),'reference copied')
 }
 await attach()
 const detached=await c.post(DETACH.route,DETACH.body(idA))
 assert.equal(detached.status,200,'detach')
 await detached.json()
 assert(!(await c.library()).find(r=>r.id===idA).referenceFile,'reference detached')
 await attach()

 const reviewPng=png(16,16,[255,0,0])
 const out=await c.json(REVIEW.route,{action:'save',panels:[{id:idA,name:idA}],marks:[],comment:'スモーク確認',image:'data:image/png;base64,'+reviewPng.toString('base64')})
 const rel=out?.path
 assert(typeof rel==='string'&&rel.endsWith('.png')&&!path.isAbsolute(rel)&&!/^[\\/]/.test(rel)&&!rel.split(/[\\/]/).includes('..'),'review path '+JSON.stringify(out))
 assert.deepEqual(fs.readFileSync(path.join(dataDir,rel)),reviewPng,'review file '+rel)
 assert(nfc(JSON.stringify(await c.json(REVIEW.route,{action:'list'}))).includes(nfc(rel)),'review list')
 const img=await c.get('/'+rel.split('/').map(encodeURIComponent).join('/'))
 assert.equal(img.status,200,'review image')
 assert.match(img.headers.get('content-type')||'',/image\/png/,'review image type')
 assert.deepEqual(Buffer.from(await img.arrayBuffer()),reviewPng,'review image bytes')
 const note=await c.get('/Note.json')
 await note.body?.cancel()
 assert.equal(note.status,404,'Note.json served')
 const noteParts=rel.split(/[\\/]/)
 noteParts[noteParts.length-1]='Note.json'
 const privateNote=await c.get('/'+noteParts.map(encodeURIComponent).join('/'))
 await privateNote.body?.cancel()
 assert.equal(privateNote.status,404,'review Note.json served '+noteParts.join('/'))

 const missing=api(base,'missing-'+key)
 for(const route of ['/','/?project=missing','/library','/ping']){
  const r=await missing.get(route)
  assert(r.status<300||r.status>=400,'redirect '+route)
  const text=await r.text()
  if(route==='/library'){
   assert.equal(r.status,200,'missing project library status')
   assert.strictEqual(JSON.parse(text),false,'missing project library')
  }
 }
 const missingInfo=await missing.post('/workspace',{action:'info'})
 assert(missingInfo.status<300||missingInfo.status>=400,'redirect info')
 const missingValue=missingInfo.ok?await missingInfo.json():null
 assert(!missingValue?.path,'missing project info path '+JSON.stringify(missingValue))

 const fbx=EMPTY_FBX
 const fbxImport=await c.upload('スモーク 軽量.FbX',fbx)
 assert(fbxImport?.name&&/\.fbx$/i.test(fbxImport.name),'fbx import '+JSON.stringify(fbxImport))
 assert.deepEqual(fs.readFileSync(path.join(models,fbxImport.name)),fbx,'fbx stored')
 const fbxServed=await c.get('/'+['Projects',name,'Models',fbxImport.name].map(encodeURIComponent).join('/'))
 assert.equal(fbxServed.status,200,'fbx url')
 assert.deepEqual(Buffer.from(await fbxServed.arrayBuffer()),fbx,'fbx bytes')

 return {key,name,folder,idA,idB,vB2,a,b2,adoptB,adoptedBytes,adoptedPath}
}

async function checkPausedImport(base,dataDir){
 const name='スモーク 取り込み待機'
 const created=await api(base).json('/workspace',{action:'create',name})
 const key=created?.id
 assert(typeof key==='string'&&key,'paused project id')
 const folder=path.join(dataDir,'Projects',name),cache=path.join(folder,'cache'),models=path.join(folder,'Models')
 const staging=()=>fs.readdirSync(cache).filter(n=>n.startsWith('import'))
 const small=box(.5),jl=small.readUInt32LE(12),extra=65536
 const glb=Buffer.concat([small.subarray(0,20+jl),Buffer.alloc(extra,0x20),small.subarray(20+jl)])
 glb.writeUInt32LE(glb.length,8)
 glb.writeUInt32LE(jl+extra,12)
 const file='Paused.glb',split=8192
 let req
 try{
  const done=new Promise((resolve,reject)=>{
   req=http.request({host:'127.0.0.1',port:new URL(base).port,method:'POST',path:'/import',timeout:WAIT,headers:{'X-Astra':'1','X-Astra-Project':key,'X-Astra-File':encodeURIComponent(file),'X-Astra-Model':'','Content-Type':'application/octet-stream','Content-Length':glb.length}},res=>{
    let data=''
    res.setEncoding('utf8')
    res.on('data',d=>data+=d)
    res.on('end',()=>resolve({status:res.statusCode,body:data}))
   })
   req.on('timeout',()=>req.destroy(Error('timeout: paused import')))
   req.on('error',reject)
  })
  done.catch(()=>{})
  req.write(glb.subarray(0,split))
  const until=Date.now()+WAIT
  const streaming=()=>{try{return staging().some(d=>fs.statSync(path.join(cache,d,'import.tmp')).size>0)}catch{return false}}
  while(!streaming()){
   assert(Date.now()<until,'paused upload did not start streaming')
   await new Promise(r=>setTimeout(r,50))
  }
  assert.deepEqual(await within(api(base,key).library(),WAIT/2,'library during upload'),[],'partial model visible')
  assert(!fs.readdirSync(models).some(n=>/\.(glb|fbx)$/i.test(n)),'partial model published')
  req.end(glb.subarray(split))
  const res=await within(done,WAIT,'paused upload')
  assert.equal(res.status,200,'paused upload status')
  const value=JSON.parse(res.body)
  assert(!value.error,value.error)
  assert(typeof value.name==='string'&&value.name,'paused upload name')
  assert.equal(digest(fs.readFileSync(path.join(models,value.name))),digest(glb),'paused upload bytes')
  assert.equal((await api(base,key).library()).length,1,'paused upload visible')
  assert.deepEqual(staging(),[],'staging cleaned')
 }finally{
  if(req&&!req.writableEnded)req.destroy()
 }
}

async function checkLock(dataDir,servers){
 const other=start(dataDir)
 servers.push(other)
 try{
  const result=await within(Promise.race([other.exited.then(exit=>({exit})),other.url.then(url=>({url}),()=>new Promise(()=>{}))]),WAIT,'second instance')
  assert(!result.url,'second instance started on locked data dir')
  assert.notEqual(result.exit.code,0,'second instance exit code')
 }finally{await stop(other)}
}

async function shutdown(server){
 await fetch(new URL('/exit',server.base),{method:'POST',headers:{'X-Astra':'1'},signal:AbortSignal.timeout(5000)}).then(r=>r.body?.cancel(),()=>{})
 const result=await within(server.exited,WAIT,'exit')
 assert.equal(result.code,0,'exit code')
 assert(await portClosed(server.base),'port still open')
}

async function checkReopen(dataDir,state,servers){
 const server=start(dataDir)
 servers.push(server)
 const base=await within(server.url,WAIT,'reopen')
 const c=api(base,state.key)
 assert(JSON.stringify(await api(base).json('/workspace',{action:'list'})).includes(state.key),'project persisted')
 const rows=await c.library()
 for(const id of [state.idA,state.idB])assert(rows.some(r=>r.id===id),'model persisted '+id)
 assert(rows.find(r=>r.id===state.idA).referenceFile,'reference persisted')
 assert.deepEqual(fs.readFileSync(state.adoptedPath),state.adoptedBytes)
 assert.strictEqual(await c.json('/adopt',state.adoptB),false,'stale adopt after reopen')
 const vA=rows.find(r=>r.id===state.idA).fileVersion,vB=rows.find(r=>r.id===state.idB).fileVersion
 assert.deepEqual(vB,state.vB2)
 assert.strictEqual(await c.json('/selection',[{id:state.idA,fileVersion:vA,sha256:digest(state.a)},{id:state.idB,fileVersion:vB,sha256:digest(state.b2)}]),true)
 await shutdown(server)
}

// The fast bounds must equal three's own result, also with active morphs.
async function checkBounds(p){
 const results=await p.evaluate(async()=>{
  const T=await import('three'),{exactBounds}=await import('/bounds.js')
  const geometry=new T.BoxGeometry(1,2,3,3,3,3),{position}=geometry.attributes,n=position.count
  const index=new Uint16Array(n*4),weight=new Float32Array(n*4)
  for(let i=0;i<n;i++){index.set([i%2,1,0,0],i*4);weight.set([.3+i%3*.2,.7-i%3*.2,0,0],i*4)}
  geometry.setAttribute('skinIndex',new T.BufferAttribute(index,4))
  geometry.setAttribute('skinWeight',new T.BufferAttribute(weight,4))
  const target=position.clone()
  for(let i=0;i<n;i++)target.setY(i,target.getY(i)*3)
  geometry.morphAttributes.position=[target]
  const root=new T.Group(),bones=[new T.Bone(),new T.Bone()],material=new T.MeshBasicMaterial()
  const mesh=new T.SkinnedMesh(geometry,material)
  bones[0].add(bones[1]);root.add(bones[0],mesh)
  root.updateMatrixWorld(true);mesh.bind(new T.Skeleton(bones))
  bones[1].position.set(.3,1,-.2);bones[1].rotation.z=.7;mesh.position.x=.4
  root.rotation.y=-1;root.scale.setScalar(1.7)
  const compare=()=>{
   root.updateMatrixWorld(true)
   return [exactBounds(root),new T.Box3().setFromObject(root,true)].map(b=>[...b.min.toArray(),...b.max.toArray()])
  }
  const still=compare(),clean=mesh.boundingBox===null&&mesh.boundingSphere===null
  mesh.morphTargetInfluences[0]=.5
  const morphed=compare()
  root.add(new T.Mesh(new T.SphereGeometry(4),material),new T.InstancedMesh(new T.BoxGeometry(9,1,1),material,1))
  return {still,morphed,mixed:compare(),clean}
 })
 for(const key of ['still','morphed','mixed'])assert.deepEqual(...results[key],'bounds: '+key)
 assert.notDeepEqual(results.still[0],results.morphed[0],'morph changes the bounds')
 assert(results.clean,'bounds leave the mesh unchanged')
}

// Decodes the same file at both qualities and compares everything but size.
async function checkTextures(p,bytes){
 const [full,small]=await p.evaluate(async base64=>{
  const T=await import('three'),{modelParser}=await import('/loaders.js'),{ownedImages}=await import('/textures.js')
  const bytes=Uint8Array.from(atob(base64),c=>c.charCodeAt(0)).buffer,out=[]
  for(const lite of [false,true]){
   const images=ownedImages(),scene=await (await modelParser('GLB',new T.LoadingManager(),images,lite))(bytes)
   let mesh
   scene.traverse(o=>{if(o.isMesh)mesh=o})
   const maps=['map','normalMap','emissiveMap'].map(k=>mesh.material[k])
   const {image}=maps[0],context=new OffscreenCanvas(image.width,image.height).getContext('2d')
   context.drawImage(image,0,0)
   const at=(u,v)=>[...context.getImageData(image.width*u,image.height*v,1,1).data]
   out.push({
    sizes:maps.map(t=>[t.image.width,t.image.height]),reduced:images.reduced,
    corners:[at(.25,.25),at(.75,.25),at(.25,.75),at(.75,.75)],
    same:{vertices:mesh.geometry.attributes.position.count,transparent:mesh.material.transparent,maps:maps.map(t=>[t.colorSpace,t.wrapS,t.wrapT,t.flipY,t.channel])}
   })
   images.dispose()
   out.at(-1).closed=maps.every(t=>t.image.width===0)
  }
  return out
 },bytes.toString('base64'))
 assert.deepEqual(full.sizes,[[2048,1024],[1024,2048],[64,32]],'full quality keeps every pixel')
 assert.deepEqual(small.sizes,[[1536,768],[768,1536],[64,32]],'preview size')
 assert.deepEqual([full.reduced,small.reduced],[0,2],'reduced images')
 assert.deepEqual(small.same,full.same,'material mapping')
 small.corners.forEach((c,i)=>c.forEach((v,k)=>assert(Math.abs(v-full.corners[i][k])<=3,`preview pixel ${i}: ${c} / ${full.corners[i]}`)))
 assert(full.closed&&small.closed,'decoded images are closed on release')
}

async function checkRendering(p){
 const frames=ms=>p.evaluate(async ms=>{
  const original=window.requestAnimationFrame
  let count=0
  window.requestAnimationFrame=f=>{count++;return original.call(window,f)}
  try{await new Promise(r=>setTimeout(r,ms))}finally{window.requestAnimationFrame=original}
  return count
 },ms)
 await p.waitForTimeout(500)
 assert.equal(await frames(500),0,'no frames are requested while idle')
 const sample=()=>p.evaluate(async()=>{const {yaw}=await window.PRISMD.getCamera();return [yaw,performance.now()]})
 await sample()
 await p.click('#spin')
 await p.waitForTimeout(300)
 const [yaw0,t0]=await sample()
 await p.waitForTimeout(1500)
 const [yaw1,t1]=await sample()
 assert(await frames(300)>0,'rotation requests frames')
 await p.click('#spin')
 const speed=Math.abs(((yaw1-yaw0+540)%360)-180)/((t1-t0)/1000)
 assert(speed>8&&speed<16,'auto rotation should turn 12 degrees per second, got '+speed)
 await p.click('#reset')
 await p.waitForTimeout(300)
 assert.equal(await frames(300),0,'frames stop with the rotation')
}

async function checkPreview(p,folder,upload){
 const bytes=textured(),models=path.join(folder,'Models')
 await checkTextures(p,bytes)
 await upload('質感 確認.glb',bytes)
 const shown=()=>p.waitForFunction(()=>document.querySelector('.A .heading b')?.title.includes('質感')&&document.querySelector('.A canvas')?.hidden===false&&/^[0-9]/.test(document.querySelector('.A .quadCount b')?.textContent||''))
 await shown()
 assert.equal(await p.locator('.previewTag').count(),0,'full quality by default')
 await p.click('#viewA [data-mode="8"]')
 await p.waitForSelector('#viewA .meshUV:visible:not([data-pending])')
 assert.equal(await p.inputValue('#viewA .uvTools select'),'uv')
 await p.click('#viewA [data-mode="0"]')
 assert.equal(await p.locator('#viewA .meshUV').count(),0,'UV canvas released')
 const stats=await p.textContent('.A .stats'),before=fs.readdirSync(models).sort()
 await p.click('#previewToggle')
 await p.click('#previewCancel')
 assert.equal(new URL(p.url()).search,'','cancel keeps the quality')
 await p.click('#previewToggle')
 await Promise.all([p.waitForURL(u=>u.searchParams.get('preview')==='1'),p.click('#previewConfirm')])
 await shown()
 assert.match(await p.locator('.A .previewTag').innerText(),/軽量プレビュー.*2 枚.*1536/,'preview is marked with the actual count')
 assert.equal(await p.textContent('#qualityState'),'軽量プレビュー中')
 assert.equal(await p.textContent('.A .stats'),stats,'geometry counts unchanged')
 for(const id of ['visionOpen','inspectionOpen','save'])assert(await p.locator('#'+id).isDisabled(),id+' disabled in preview')
 assert.equal(await p.locator('.adopt,#adoptDialog').count(),0,'adoption removed from UI')
 const refused=await p.evaluate(()=>window.PRISMD.inspect({kind:'mesh'}).then(()=>'',e=>e.message))
 assert.match(refused,/軽量プレビュー/,'inspection API refuses the preview')
 await p.click('#previewToggle')
 await Promise.all([p.waitForURL(u=>!u.search),p.click('#previewConfirm')])
 await shown()
 assert.equal(await p.locator('.previewTag').count(),0,'back to full quality')
 assert(await p.locator('#visionOpen').isEnabled(),'CV available again')
 assert.deepEqual(fs.readdirSync(models).sort(),before,'preview adds no model files')
 assert(findByHash(models,digest(bytes)),'model bytes unchanged')
}

async function checkDrawingViews(p,folder,shot){
 const directions=['front','left','right','back','top','bottom','frontLeft','frontRight','backRight','backLeft']
 assert.equal(await p.locator('#angles button').count(),10)
 const images=()=>p.locator('#viewArt img')
 const width=async()=>images().evaluate(async img=>{await img.decode();return img.naturalWidth})
 for(const [i,key] of directions.entries()){
  await p.click('#angles [data-view="'+key+'"]')
  assert.equal(await p.inputValue('#artDirection'),key)
  if(i===0){assert.equal(await width(),12);continue}
  assert.equal(await images().count(),0,'do not show another angle as this direction')
  if(i===5||i===9){
   await p.setInputFiles('#viewArt input[type=file]',{name:key+'.png',mimeType:'image/png',buffer:png(20+i,16,[120,70,130])})
   await p.waitForSelector('#viewArt img')
   assert.equal(await width(),20+i)
  }
 }
 await p.reload()
 await p.waitForSelector('#viewA canvas:visible')
 assert.equal(await p.inputValue('#artDirection'),'backLeft','angle restored')
 await p.click('[data-view=front]')
 assert.equal(await width(),12)
 await p.selectOption('#artDirection','backLeft')
 assert.equal(await width(),29)
 await p.click('#restoreArt')
 await p.waitForSelector('#viewArt img',{state:'detached'})
 await p.click('[data-view=bottom]')
 assert.equal(await width(),25)
 await shot('v4-bottom.png')
 await p.click('[data-view=front]')
 assert.equal(await width(),12)
 assert.equal(await p.locator('#angles .hasDrawing').count(),2)
 await p.click('.item .tagEdit')
 await p.fill('#tagInput','初稿、要修正,初稿')
 await p.click('#tagSave')
 await p.waitForSelector('#tagDialog',{state:'hidden'})
 assert(fs.existsSync(path.join(folder,'PrismTags.json')))
 await p.reload()
 await p.waitForSelector('#viewA canvas:visible')
 await p.click('#organizeToggle')
 await p.selectOption('#tagFilter','初稿')
 assert.equal(await p.locator('.item').count(),1)
 assert.match(await p.textContent('.tagEdit'),/初稿.*要修正/)
 await p.click('#organizeToggle')
 for(const key of ['B','A']){
  const button='.item .targets button[title="'+key+' に配置"]'
  if(key==='B'){await p.click(button);await p.waitForSelector('#viewB canvas:visible')}
  await p.click(button)
  assert.equal(await p.getAttribute(button,'aria-pressed'),'false')
  assert.equal(await p.locator('#view'+key+' canvas:visible').count(),0)
  if(key==='B')await p.click('#repairMode')
  else{await p.click(button);await p.waitForSelector('#viewA canvas:visible')}
 }
 await p.waitForFunction(()=>document.querySelector('#viewA .quadCount b')?.textContent==='6')
 for(const mode of [2,6,7,1]){
  await p.click('#viewA [data-mode="'+mode+'"]')
  assert.equal(await p.getAttribute('#viewA [data-mode="'+mode+'"]','aria-pressed'),'true')
 }
 log('directional art, tagging, slot toggles and wire modes ok')
}

async function checkLibraryLayout(p,folder,shot){
 const sub=path.join(folder,'Models','差分','v 2')
 fs.mkdirSync(sub,{recursive:true})
 fs.writeFileSync(path.join(sub,'試作.glb'),box(.5,.7))
 const search='差分/v 2'
 await p.fill('#search',search)
 await p.click('[data-filter=fav]')
 await p.click('#hiddenModels')
 await p.click('[data-filter=all]')
 assert.equal(await p.inputValue('#search'),search)
 await p.reload()
 await p.waitForSelector('.A canvas:visible')
 assert.equal(await p.inputValue('#search'),search,'project search survives reload')
 assert.equal(await p.locator('.libraryFolder[aria-expanded=true]').count(),2)
 assert.equal(await p.locator('#list .item').count(),1)
 assert.equal(await p.locator('nav [data-filter=adopted]').count(),0)
 assert.equal(await p.locator('#triple').count(),0)
 const toggles={A:'#toggleA',B:'#repairMode',C:'#toggleC',reference:'#double'}
 const pane=key=>'#views > section.'+key
 const order=()=>p.locator('#views > section:visible').evaluateAll(els=>els
  .sort((a,b)=>a.offsetTop-b.offsetTop||a.offsetLeft-b.offsetLeft)
  .map(el=>['A','B','C','reference'].find(key=>el.classList.contains(key))))
 const checkPane=async(key,open)=>{
  assert.equal(await p.getAttribute(toggles[key],'aria-pressed'),String(open),key+' toggle')
  assert.equal(await p.locator(pane(key)).evaluate(el=>el.hidden),!open,key+' visibility')
  if(key==='reference'){
   if(open){
    const img=p.locator(pane(key)+' img:visible')
    assert.equal(await img.evaluate(async e=>{await e.decode();return e.naturalWidth}),12,'original reference')
   }
   return
  }
  await p.waitForFunction(([sel,open])=>{
   const c=document.querySelector(sel+' .stage canvas')
   return c&&(open?!c.hidden&&c.width>1&&c.height>1:c.width===1&&c.height===1)
  },[pane(key),open])
 }
 const title=key=>p.locator(pane(key)+' .heading b').textContent()
 const reopen=async(key,closedOrder)=>{
  const previous=await title(key)
  await p.click(toggles[key])
  await checkPane(key,false)
  if(closedOrder)assert.deepEqual(await order(),closedOrder,'closing only '+key)
  await p.click(toggles[key])
  await checkPane(key,true)
  assert.equal(await title(key),previous,key+' restored')
 }
 await checkPane('A',true)
 await checkPane('B',false)
 await checkPane('reference',true)
 await p.click('.item .targets button[title="B に配置"]')
 await checkPane('B',true)
 assert.equal(await title('B'),'試作')
 assert.equal(await p.locator('#views canvas').count(),2,'no WebGL context for drawing')
 assert.deepEqual(await order(),['A','B','reference'])
 await reopen('B',['A','reference'])
 await reopen('reference',['A','B'])
 await reopen('A',['B','reference'])
 await checkPane('reference',true)
 await p.fill('#search','')
 await p.waitForSelector('.libraryFolder.containsSelection')
 await shot('library-triple.png')
 await p.click('#moveArt')
 assert.deepEqual(await order(),['reference','A','B'])
 await p.click('#moveArt')
 assert.deepEqual(await order(),['A','reference','B'])
 const review=async target=>{
  const shown=await order()
  const widths=await Promise.all(shown.map(key=>p.locator(pane(key)+' .stage').evaluate(el=>el.clientWidth)))
  const i=shown.indexOf(target),sum=values=>values.reduce((total,n)=>total+n,0)
  const middle=(sum(widths.slice(0,i))+widths[i]/2)/sum(widths)
  await p.click('#redPen')
  const ink=await p.locator('#ink:visible').boundingBox()
  await p.mouse.move(ink.x+ink.width*middle-5,ink.y+ink.height/2)
  await p.mouse.down()
  await p.mouse.move(ink.x+ink.width*middle+5,ink.y+ink.height/2)
  await p.mouse.up()
  await p.fill('#inkComment',shown.length+'面確認')
  await p.click('#inkSave')
  await p.waitForSelector('#notePhoto:visible')
  const id=await p.inputValue('#noteList')
  const info=JSON.parse(fs.readFileSync(path.join(folder,'ReviewNotes',id,'Note.json')))
  assert.deepEqual(info.panels.map(x=>x.type==='image'?'reference':x.letter),shown,'saved order matches display')
  assert.equal(info.panels.find(x=>x.letter==='B').id,'差分/v 2/試作.glb')
  assert.equal(info.marks[0].anchor.panel,target,'red pen points at '+target)
  await p.click('#closeHistory')
  return info.panels
 }
 await review('B')
 await p.click('#moveArt')
 assert.deepEqual(await order(),['A','B','reference'])
 await p.click('#proposal')
 await p.fill('#proposalRequest','版をまとめる')
 const prompt=await p.inputValue('#proposalPrompt')
 const plan=await p.evaluate(()=>window.PRISMD.proposeLibrary({request:'版をまとめる'}))
 assert.equal(plan.prompt,prompt,'UI and the public API produce the same instructions')
 assert(plan.future.length>0,'future folder suggestions for protected models')
 assert(prompt.includes('版をまとめる')&&prompt.includes('差分/v 2/試作.glb')&&!prompt.includes(folder))
 await p.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.testPlan=text}}}))
 await p.click('#proposalCopy')
 assert.equal(await p.evaluate(()=>window.testPlan),prompt)
 await p.evaluate(()=>{delete navigator.clipboard;delete window.testPlan})
 await shot('library-proposal.png')
 await p.click('#proposalClose')
 assert(fs.existsSync(path.join(sub,'試作.glb')))
 await p.click('#addView')
 const next=p.locator('#list .item:not(.A):not(.B)').first()
 const name=await next.locator('b').textContent(),id=(await next.getAttribute('title')).split('\n')[1]
 await next.locator('b').click()
 await checkPane('C',true)
 assert.equal(await title('C'),name,'clicking a model places it in the new slot')
 assert.equal(await p.locator('#views canvas').count(),3)
 assert.deepEqual((await order()).sort(),['A','B','C','reference'])
 assert.equal((await review('C')).find(x=>x.letter==='C').id,id)
 await shot('library-four.png')
 for(const [width,height] of [[1024,768],[390,844]]){
  await p.setViewportSize({width,height})
  await reopen('C')
  await p.waitForFunction(()=>{
   const stages=[...document.querySelectorAll('#views > section:not([hidden]) .stage')]
   return stages.length===4&&stages.every(e=>e.clientHeight>70&&e.clientWidth>70)
  })
  assert(await p.evaluate(()=>['header','#bar','#views','footer'].every(sel=>{
   const e=document.querySelector(sel)
   return e.scrollWidth<=e.clientWidth+1
  })),'all layout controls fit at '+width)
  assert(await p.locator('#viewA .heading b').evaluate(b=>b.clientWidth>=32),'the model name stays readable')
  await shot('library-'+width+'.png')
 }
 await p.setViewportSize({width:1380,height:850})
 await p.click('#toggleC')
 await checkPane('C',false)
 await p.click('#repairMode')
 await checkPane('B',false)
 await checkPane('A',true)
 await checkPane('reference',true)
 assert.deepEqual(await order(),['A','reference'])
 // API loading always targets a model slot even if the UI was showing art.
 const reloaded=await p.evaluate(async()=>{
  const id='差分/v 2/試作.glb'
  const result=await window.PRISMD.loadModel({slot:'b',id})
  return [result.id,(await window.PRISMD.listParts({slot:'b'})).length]
 })
 assert.equal(reloaded[0],'差分/v 2/試作.glb')
 assert(reloaded[1]>0)
 await checkPane('B',true)
 await p.click('#viewB .closePane')
 await checkPane('B',false)
 for(const letter of 'DEF'){
  await p.click('#addView')
  await p.waitForSelector('#view'+letter+':visible')
 }
 assert(await p.locator('#addView').isDisabled())
 await p.locator('.item .targets select').first().selectOption('5')
 await p.waitForSelector('#viewF canvas:visible')
 for(const letter of 'FED')await p.click('#toggle'+letter)
 assert.equal(await p.locator('#views .stage canvas:visible').count(),1)
 await p.click('#toggleA')
 await checkPane('A',false)
 await p.click('#toggleA')
 await checkPane('A',true)
 await p.waitForSelector('.reference img:visible')
 log('library, proposal, A–F, standalone drawing, reopening, comparison API and red pen ok')
}

async function checkBrowser(base,dataDir){
 let pw=null
 for(const id of ['playwright-core','playwright']){try{pw=require(id);break}catch{}}
 assert(pw,'--browser requires playwright-core')
 const browser=await pw.chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist']})
 try{
  const p=await browser.newPage({viewport:{width:1380,height:850}})
  p.setDefaultTimeout(WAIT)
  const origin=new URL(base).origin,errors=[],remote=[]
  const screens=process.env.ASTRA_TEST_SCREENS
  const shot=async n=>{if(!screens)return;fs.mkdirSync(screens,{recursive:true});await p.screenshot({path:path.join(screens,n)})}
  p.on('pageerror',e=>errors.push(String(e)))
  const requested=new Set()
  p.on('request',r=>requested.add(new URL(r.url()).pathname))
  const missing=[]
  p.on('response',r=>{const {pathname}=new URL(r.url());if(r.status()>=400&&/\.(js|css|wasm)$/.test(pathname))missing.push(pathname)})
  const loaded=modules=>modules.filter(m=>requested.has(m))
  const csp=[]
  await p.exposeFunction('astraSmokeCsp',d=>{csp.push(String(d))})
  await p.addInitScript(()=>{addEventListener('securitypolicyviolation',e=>{try{window.astraSmokeCsp(e.effectiveDirective||e.violatedDirective)}catch{}},true)})
  await p.route('**/*',route=>{
   const u=new URL(route.request().url())
   if(u.protocol.startsWith('http')&&u.origin!==origin){remote.push(u.href);return route.abort()}
   return route.continue()
  })
  const broken={astraCategories:'{',favs:'[',names:'{"a":',astraHiddenModels:'undefined'}
  const typed={astraCategories:'7',favs:'{"x":1}',names:'"name"',astraHiddenModels:'{"a":true}'}
  await p.addInitScript(([o,seeds])=>{try{if(location.origin!==o)return;const n=+(sessionStorage.astraSmokeSeed||0);if(n>=seeds.length)return;sessionStorage.astraSmokeSeed=n+1;for(const [k,v] of Object.entries(seeds[n]))localStorage.setItem(k,v)}catch{}},[origin,[broken,typed]])
  await p.goto(base)
  await p.waitForSelector('#newWork')
  await p.waitForSelector('.emptyWork')
  assert.equal(await p.locator('.A canvas:visible').count(),0,'blank root')
  await p.reload()
  await p.waitForSelector('#newWork')
  await p.waitForSelector('.emptyWork')
  assert.match(await p.content(),META,'rust root')
  assert.equal(await p.locator('header strong').textContent(),'PRISM-D','served brand')
  assert.equal(await p.locator('.A canvas:visible').count(),0,'blank root with malformed preferences')
  assert.deepEqual(errors,[],'malformed preferences page errors')
  await shot('astra-01-initial-blank.png')
  assert.equal(await p.locator('#sync,#projectSync').count(),0,'cloud sync removed')
  assert(await p.locator('#localState').isVisible(),'local folder sync kept')
  const css=(selector,name)=>p.locator(selector).evaluate((e,n)=>getComputedStyle(e)[n],name)
  assert.equal(await css('#bulk','display'),'none','hidden wins over the layout layer')
  assert.equal(await css('#assign','opacity'),'0.45','disabled state kept under the theme layer')
  assert.equal(await css('#open','backgroundColor'),'rgb(53, 87, 204)','primary action')
  assert.equal(await css('nav .on','backgroundColor'),'rgb(227, 233, 250)','selected library filter')
  assert.equal(await css('aside','backgroundColor'),'rgb(246, 248, 255)','library surface')
  assert(requested.has('/loaders.js'),'requests recorded')
  assert.deepEqual(loaded([...FBX_MODULES,...GLTF_MODULES]),[],'no model loader at startup')
  // Unlisting a workspace must leave its folder untouched and switch the
  // current tab to the root. A browser can re-list internal workspaces by ID.
  const workName='一覧の確認'
  const currentWork=n=>p.waitForFunction(expected=>document.title===expected+' · PRISM-D'&&
    typeof window.__prismFlush==='function',n)
  await p.click('#newWork')
  await p.fill('#projectName',workName)
  await p.click('#freshConfirm')
  await currentWork(workName)
  const markerPath=path.join(dataDir,'Projects',workName,'Project.json')
  const markerText=fs.readFileSync(markerPath,'utf8')
  const workRow='.projectRow[data-work-id="'+JSON.parse(markerText).id+'"]'
  const removeWork='#projectList '+workRow+' .forgetWork'
  await p.click('#switchWork')
  await p.waitForSelector(removeWork)
  assert.equal(await p.locator('#projectList [data-work-id=""] .forgetWork').count(),0)
  await p.click(removeWork)
  assert.match(await p.locator('#forgetPath').textContent(),/一覧の確認/)
  await p.click('#forgetCancel')
  assert(await p.locator(removeWork).isVisible())
  await p.click(removeWork)
  await p.click('#forgetConfirm')
  await currentWork('標準ライブラリ')
  await p.click('#switchWork')
  await p.click('#restoreFolders summary')
  assert.equal(await p.locator(removeWork).count(),0)
  await p.click('#removedProjectList '+workRow+' .restoreWork')
  await p.waitForSelector(removeWork)
  assert.equal(await p.locator('#currentProject').textContent(),'標準ライブラリ')
  await p.click('#closeFolder')
  assert.equal(fs.readFileSync(markerPath,'utf8'),markerText)
  log('workspace cancellation, removal and restore by ID ok')
  await p.click('#viewA .closePane')
  await p.setInputFiles('#viewArt input[type=file]',{name:'先に画像.png',mimeType:'image/png',buffer:png(16,16,[60,130,190])})
  await p.waitForSelector('#viewArt img:visible')
  await p.click('#viewArt .closePane')
  await p.waitForSelector('#closedViews:visible')
  await p.click('#double')
  assert.equal(await p.locator('#viewArt img').evaluate(async i=>{await i.decode();return i.naturalWidth}),16,'standalone drawing reopens')
  await p.click('#restoreArt')
  assert.equal(await p.locator('#viewArt img').count(),0)
  await p.click('#toggleA')
  await p.setInputFiles('#file',{name:'空.fbx',mimeType:'application/octet-stream',buffer:EMPTY_FBX})
  await p.waitForFunction(()=>document.querySelector('.A .stats')?.textContent.includes('3D読込失敗'))
  assert.deepEqual(loaded(FBX_MODULES),FBX_MODULES,'FBX loader on demand')
  assert.deepEqual(loaded(GLTF_MODULES),[],'FBX does not load the GLB modules')
  assert.deepEqual(errors,[],'unreadable FBX is handled')
  requested.clear()
  const name='ブラウザ 確認 #2',folder=path.join(dataDir,'Projects',name)
  await p.click('#newWork')
  await p.fill('#projectName',name)
  await p.click('#freshConfirm')
  await p.waitForFunction(n=>document.querySelector('#currentProject')?.textContent===n,name)
  await p.waitForSelector('.emptyWork')
  await p.waitForFunction(t=>document.title===t,name+' · PRISM-D')
  assert.equal(await p.title(),name+' · PRISM-D','project title')
  assert.equal(await p.locator('header strong').textContent(),'PRISM-D','project brand')
  const g1=box(.6),g2=box(.8),drawing=png(12,12,[40,160,90])
  const upload=(n,buffer)=>p.setInputFiles('#file',{name:n,mimeType:'model/gltf-binary',buffer})
  const decoded=selector=>p.locator(selector).evaluate(async img=>{await img.decode();return img.naturalWidth})
  await upload('ブラウザ 部品.glb',g1)
  await p.waitForSelector('.A canvas:visible')
  assert(findByHash(path.join(folder,'Models'),digest(g1)),'browser import')
  assert.deepEqual(loaded(GLTF_MODULES),GLTF_MODULES,'GLB modules on demand')
  assert.deepEqual(loaded(FBX_MODULES),[],'GLB does not load the FBX loader')
  const [chooser]=await Promise.all([p.waitForEvent('filechooser'),p.click('#openArt')])
  await chooser.setFiles({name:'設定画.png',mimeType:'image/png',buffer:drawing})
  await p.waitForSelector('.reference img')
  assert(await decoded('.reference img')>0)
  assert(findByHash(path.join(folder,'References'),digest(drawing)),'browser reference')
  await p.reload()
  await p.waitForSelector('.A canvas:visible')
  await p.waitForSelector('.reference img')
  assert(await decoded('.reference img')>0,'reference after reload')
  assert.equal(await p.locator('.B canvas:visible').count(),0,'B canvas hidden in normal mode')
  await shot('astra-02-model-and-setting-image.png')
  await require('./vision.cjs')(p, shot)
  assert.equal(await p.locator('.adopt,#adoptDialog,.adoptFlag').count(),0)
  assert.equal(await p.locator('aside #switchWork').count(),1)
  const modelPath=findByHash(path.join(folder,'Models'),digest(g1))
  const originalStat=fs.statSync(modelPath)
  const replace=async (data,offset)=>{
   const changed=p.waitForResponse(r=>r.ok()&&new URL(r.url()).pathname.endsWith('.glb'))
   fs.writeFileSync(modelPath,data)
   const t=new Date(originalStat.mtimeMs+offset)
   fs.utimesSync(modelPath,t,t)
   await changed
   await p.waitForFunction(()=>document.querySelector('#viewA')?.dataset.partialUpdate)
  }
  try{await replace(box(1.1),5000)}
  finally{await replace(g1,10000)}
  assert.equal(digest(fs.readFileSync(modelPath)),digest(g1),'model restored')
  assert(!fs.existsSync(path.join(folder,'Adopted.json')),'viewer did not change legacy adoption')
  await checkDrawingViews(p,folder,shot)
  await p.click('#redPen')
  const tag=digest(String(Date.now())+Math.random()).slice(0,8)
  const memo=`赤ペン <確認> & "検証" ✓ ${tag}\n二行目：髪の線を直す 🎀`
  const stroke=async()=>{const b=await p.locator('#ink').boundingBox();await p.mouse.move(b.x+b.width*.3,b.y+b.height*.4);await p.mouse.down();await p.mouse.move(b.x+b.width*.7,b.y+b.height*.6,{steps:8});await p.mouse.up()}
  await stroke()
  await p.fill('#inkComment',memo)
  await p.click('#inkSave')
  await p.waitForSelector('#notePhoto:visible')
  assert(await decoded('#notePhoto')>0,'restored review image')
  const saved=(await p.textContent('#savedPath')).trim()
  const savedFile=path.isAbsolute(saved)?saved:path.join(dataDir,saved)
  assert(fs.existsSync(savedFile),'review '+saved)
  const savedRel=path.relative(fs.realpathSync.native(dataDir),fs.realpathSync.native(savedFile))
  assert(savedRel&&!savedRel.startsWith('..')&&!path.isAbsolute(savedRel)&&savedRel.endsWith('.png'),'review under data dir '+saved)
  const savedHash=digest(fs.readFileSync(savedFile))
  const firstId=await p.inputValue('#noteList')
  assert(firstId,'first review selected in history')
  const dims=()=>p.locator('#notePhoto').evaluate(i=>[i.naturalWidth,i.naturalHeight])
  const clipStub=()=>p.evaluate(()=>{
   const calls=[],ok=new Set(['image/png','text/plain'])
   const write=async items=>{const out=[];for(const it of items){if(!(it instanceof ClipboardItem))throw new TypeError('not ClipboardItem');const blobs={};for(const t of it.types){if(!ok.has(t))throw new TypeError('type '+t);blobs[t]=await it.getType(t)}out.push(blobs)}calls.push(out)}
   const writeText=async t=>{calls.push([{'text/plain':new Blob([String(t)],{type:'text/plain'})}])}
   const deny=async()=>{throw new DOMException('stub','NotAllowedError')}
   Object.defineProperty(navigator,'clipboard',{configurable:true,value:{write,writeText,read:deny,readText:deny}})
   window.astraSmokeClip=calls
  })
  const clipUnstub=async()=>{assert(await p.evaluate(()=>{delete navigator.clipboard;delete window.astraSmokeClip;return !Object.getOwnPropertyDescriptor(navigator,'clipboard')}),'clipboard stub removed')}
  const copied=async(sel,h)=>{
   const n=await p.evaluate(()=>window.astraSmokeClip.length)
   await p.click(sel)
   await p.waitForFunction(n=>window.astraSmokeClip.length>n,n)
   return p.evaluate(async h=>{
    const out=[]
    for(const blobs of window.astraSmokeClip.at(-1)){
     const r={types:Object.keys(blobs).sort()}
     if(blobs['text/plain'])r.text=await blobs['text/plain'].text()
     const b=blobs['image/png']
     if(b){
      const bm=await createImageBitmap(b),w=bm.width,hh=bm.height,c=new OffscreenCanvas(w,hh).getContext('2d')
      c.drawImage(bm,0,0);bm.close()
      const d=c.getImageData(0,0,w,hh).data,top=Math.min(h,hh)*w*4
      let red=0,ink=0
      for(let i=0;i<d.length;i+=4){if(d[i+3]<=200)continue;if(i<top){if(d[i]>170&&d[i+1]<90&&d[i+2]<90)red++}else if(d[i]<100&&d[i+1]<100&&d[i+2]<100)ink++}
      Object.assign(r,{w,h:hh,red,ink})
     }
     out.push(r)
    }
    return out
   },h)
  }
  await p.waitForSelector('#copyNote:enabled')
  const [ow,oh]=await dims()
  await clipStub()
  try{
   const all=await copied('#copyNote',oh)
   assert.equal(all.length,1,'single ClipboardItem')
   const [c]=all
   assert.deepEqual(c.types,['image/png'],'combined is image/png only')
   assert(c.text===undefined,'combined has no text item')
   assert(c.w>=ow&&c.h>oh&&c.red>0,'combined image keeps red stroke and adds memo below')
   assert(c.ink>0,'memo caption has dark text pixels below original image '+JSON.stringify({ink:c.ink,h:c.h,oh}))
   await p.waitForFunction(()=>document.querySelector('#copyStatus')?.textContent.trim())
   const [r]=await copied('#copyNoteImage',oh)
   assert(r.types.join()==='image/png'&&r.w===ow&&r.h===oh&&r.red>0,'image only at original size')
   const [t]=await copied('#copyNoteText',oh)
   assert(t.types.join()==='text/plain'&&t.text===memo,'memo only')
   const [q]=await copied('#copyNotePath',oh)
   assert(q.types.join()==='text/plain'&&(q.text===saved||q.text===savedFile),'path only')
  }finally{await clipUnstub()}
  if(process.env.ASTRA_TEST_CLIPBOARD==='1'&&process.env.GITHUB_ACTIONS==='true'&&process.platform==='darwin'){
   const ctx=p.context()
   await ctx.grantPermissions(['clipboard-read','clipboard-write'],{origin})
   try{
    await p.evaluate(t=>navigator.clipboard.writeText(t),'astra-sentinel-'+tag)
    assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),'astra-sentinel-'+tag,'real clipboard sentinel set')
    await p.click('#copyNote')
    const got=await p.evaluate(async()=>{
     const end=performance.now()+10000
     for(;;){
      try{for(const it of await navigator.clipboard.read()){
       if(!it.types.includes('image/png'))continue
       const b=await it.getType('image/png'),sig=[...new Uint8Array(await b.slice(0,8).arrayBuffer())]
       const bm=await createImageBitmap(b),r={types:[...it.types],sig,w:bm.width,h:bm.height};bm.close();return r
      }}catch{}
      if(performance.now()>end)return null
      await new Promise(r=>requestAnimationFrame(r))
     }
    })
    assert(got,'real clipboard image after sentinel')
    assert.deepEqual(got.sig,[137,80,78,71,13,10,26,10],'real clipboard true PNG')
    assert(!got.types.includes('text/plain'),'real clipboard combined has no text '+got.types.join())
    assert(got.w>=ow&&got.h>oh,'real clipboard memo image size')
    await p.evaluate(()=>{
     const img=document.querySelector('#notePhoto'),host=img.closest('dialog')||img.parentElement,el=document.createElement('div')
     el.id='astraSmokePaste';el.contentEditable='true';el.style.cssText='position:fixed;left:0;top:0;width:40px;height:20px'
     host.append(el)
     window.astraSmokePasted=new Promise(res=>{el.addEventListener('paste',e=>{e.preventDefault();const d=e.clipboardData;res({text:d.getData('text/plain'),files:[...d.files].filter(f=>f.type==='image/png').length})},{once:true});setTimeout(()=>res(null),5000)})
     el.focus()
    })
    try{
     await p.keyboard.press(process.platform==='darwin'?'Meta+KeyV':'Control+KeyV')
     const pasted=await p.evaluate(()=>window.astraSmokePasted)
     if(pasted)assert(pasted.files>0,'keyboard paste image')
     else log('keyboard paste not observed')
    }finally{await p.evaluate(()=>{document.getElementById('astraSmokePaste')?.remove();delete window.astraSmokePasted})}
    await p.evaluate(t=>navigator.clipboard.writeText(t),'astra-sentinel-text-'+tag)
    await p.click('#copyNoteText')
    const realText=await p.evaluate(async memo=>{
     const end=performance.now()+10000
     let last=null
     for(;;){
      try{last=(await navigator.clipboard.readText()).replace(/\r\n?/g,'\n').replace(/\n+$/,'');if(last===memo)return last}catch{}
      if(performance.now()>end)return last
      await new Promise(r=>setTimeout(r,50))
     }
    },memo)
    assert.equal(realText,memo,'real clipboard memo text')
    log('real clipboard ok')
   }finally{await ctx.clearPermissions()}
  }
  assert.equal(digest(fs.readFileSync(savedFile)),savedHash,'saved PNG unchanged by copy')
  await shot('prism-d-review.png')
  await p.click('#closeHistory')
  await p.click('#redPen')
  await stroke()
  await p.fill('#inkComment','')
  await p.click('#inkSave')
  await p.waitForFunction(s=>{const t=document.querySelector('#savedPath')?.textContent.trim();return t&&t!==s},saved)
  await p.waitForSelector('#notePhoto:visible')
  assert(await decoded('#notePhoto')>0,'no-memo review image')
  await p.waitForSelector('#copyNote:enabled')
  await p.waitForSelector('#copyNoteImage',{state:'hidden'})
  await p.waitForSelector('#copyNoteText',{state:'hidden'})
  assert(await p.isVisible('#copyNotePath'),'path copy kept without memo')
  const [nw,nh]=await dims()
  await clipStub()
  try{
   const all=await copied('#copyNote',nh)
   assert(all.length===1&&all[0].types.join()==='image/png'&&all[0].w===nw&&all[0].h===nh,'no memo copies original image only')
  }finally{await clipUnstub()}
  await p.selectOption('#noteList',firstId)
  await p.waitForFunction(s=>document.querySelector('#savedPath')?.textContent.trim()===s,saved)
  await p.waitForSelector('#notePhoto:visible')
  await p.waitForSelector('#copyNote:enabled')
  await p.waitForSelector('#copyNoteImage:visible')
  await p.waitForSelector('#copyNoteText:visible')
  assert.equal((await p.textContent('#copyNote span')).trim(),'メモ入り画像をコピー','memo label restored')
  const [rw,rh]=await dims()
  assert(rw===ow&&rh===oh,'restored first review image size')
  await clipStub()
  try{
   const [c]=await copied('#copyNote',rh)
   assert(c.types.join()==='image/png'&&c.w>=rw&&c.h>rh&&c.red>0&&c.ink>0,'restored memo image has footer '+JSON.stringify({ink:c.ink,h:c.h,rh}))
   const [t]=await copied('#copyNoteText',rh)
   assert(t.types.join()==='text/plain'&&t.text===memo,'restored memo exact')
  }finally{await clipUnstub()}
  await p.click('#closeHistory')
  const bufferB=()=>p.locator('#views .B .stage canvas').evaluate(canvas=>{
   const gl=canvas.getContext('webgl2')
   return [gl.drawingBufferWidth,gl.drawingBufferHeight]
  })
  assert.deepEqual(await bufferB(),[1,1],'a reference needs no full-size 3D drawing buffer')
  await p.click('#repairMode')
  await upload('ブラウザ 部品.glb',g2)
  await p.waitForSelector('.B canvas:visible')
  const activeBuffer=await bufferB()
  assert(activeBuffer.every(n=>n>1),'loading a model expands the 3D drawing buffer')
  assert(await p.locator('.A canvas:visible').count()>0&&await p.locator('.B canvas:visible').count()>0,'two 3D canvases')
  await shot('astra-03-two-3d-views.png')
  await require('./vision.cjs').models(p,shot)
  await p.click('#save')
  await p.waitForFunction(()=>document.querySelector('#toast')?.textContent.includes('Selection.json'))
  assert(fs.existsSync(path.join(folder,'Selection.json')))
  await p.click('.A .letter')
  await p.click('#repairMode')
  await p.waitForSelector('.reference img',{state:'visible'})
  assert(await decoded('.reference img')>0,'reference after double')
  assert.equal(await p.locator('.B canvas:visible').count(),0,'B canvas hidden after double')
  assert.deepEqual(await bufferB(),[1,1],'returning to a reference releases the large 3D buffer')
  log('B WebGL drawing buffer',activeBuffer.join(' × '),'→ 1 × 1')
  const referenceMap=()=>fs.readFileSync(path.join(folder,'References','index.json'),'utf8')
  const rowTitles=()=>p.locator('.item').evaluateAll(rows=>rows.map(row=>row.title))
  const choose=async title=>{
   const index=(await rowTitles()).indexOf(title)
   assert(index>=0,'model row listed')
   await p.locator('.item').nth(index).locator('b').click()
   await p.waitForFunction(t=>document.querySelector('.item.A')?.title===t,title)
   await p.waitForSelector('.A canvas:visible')
  }
  const firstTitle=await p.locator('.item.A').getAttribute('title')
  const secondTitle=(await rowTitles()).find(t=>t!==firstTitle)
  assert(secondTitle,'second model listed')
  const firstMap=referenceMap()
  await p.locator('.reference img').evaluate(img=>{img.dataset.kept='yes'})
  await choose(secondTitle)
  assert.equal(await p.locator('.reference img').count(),1,'reference stays open after switching A')
  assert.equal(await p.locator('#pinArt').getAttribute('aria-pressed'),'true','reference pinned by default')
  assert.equal(await p.locator('.reference img').getAttribute('data-kept'),'yes','pinned image element kept')
  assert.equal(await decoded('.reference img'),12,'pinned reference kept')
  assert(!(await p.locator('#restoreArt').isVisible()),'foreign reference cannot be detached')
  assert.equal(referenceMap(),firstMap,'pin leaves reference map unchanged')
  await p.click('#pinArt')
  await p.waitForSelector('.reference img',{state:'detached'})
  assert.equal(referenceMap(),firstMap,'unpin leaves reference map unchanged')
  const [secondChooser]=await Promise.all([p.waitForEvent('filechooser'),p.click('#openArt')])
  await secondChooser.setFiles({name:'設定画 2.png',mimeType:'image/png',buffer:png(20,14,[180,70,40])})
  await p.waitForSelector('.reference img')
  assert.equal(await decoded('.reference img'),20,'second model reference')
  if(await p.locator('#pinArt').getAttribute('aria-pressed')==='false')await p.click('#pinArt')
  assert.equal(await p.locator('#pinArt').getAttribute('aria-pressed'),'true','second reference pinned')
  const secondMap=referenceMap()
  await choose(firstTitle)
  assert.equal(await decoded('.reference img'),20,'pin wins over own reference')
  await p.reload()
  await p.waitForSelector('.A canvas:visible')
  await p.waitForSelector('.reference img:visible')
  // The pin only proves itself while the first model is in A.
  if(await p.locator('.item.A').getAttribute('title')!==firstTitle)await choose(firstTitle)
  assert.equal(await decoded('.reference img'),20,'pinned reference persists across reload')
  await shot('astra-04-pinned.png')
  await p.click('#pinArt')
  assert.equal(await decoded('.reference img'),12,'unpin restores own reference')
  assert.equal(await p.locator('#pinArt').getAttribute('aria-pressed'),'false','reference follows model')
  for(const [title,width] of [[secondTitle,20],[firstTitle,12]]){
   await choose(title)
   await p.waitForFunction(w=>document.querySelector('.reference img')?.naturalWidth===w,width)
   assert.equal(await decoded('.reference img'),width,'unpinned reference follows model switch')
  }
  assert.equal(referenceMap(),secondMap,'switching leaves reference map unchanged')
  assert(findByHash(path.join(folder,'References'),digest(drawing)),'original reference kept')
  // The first selection is superseded while its file is still being read.
  await p.evaluate(titles=>{for(const t of titles)[...document.querySelectorAll('.item')].find(row=>row.title===t).click()},[secondTitle,firstTitle])
  await p.waitForFunction(t=>document.querySelector('.item.A')?.title===t&&document.querySelector('.A canvas')?.hidden===false,firstTitle)
  await checkLibraryLayout(p,folder,shot)
  await checkBounds(p)
  await checkRendering(p)
  await checkPreview(p,folder,upload)
  await shot('astra-05-after-preview.png')
  const frames=()=>p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))
  const realArt=process.env.ASTRA_TEST_ART
  const reals=[['ASTRA_TEST_FBX','fbx','astra-04-fbx.png'],['ASTRA_TEST_GLB','glb','astra-05-glb.png']].filter(([k])=>process.env[k])
  for(const [k,label,n] of reals){
   const file=path.resolve(process.env[k])
   let bytes
   try{bytes=fs.readFileSync(file)}catch{throw Error('real '+label+' unreadable')}
   const failed=errors.length
   const prev=await p.evaluate(()=>{const b=document.querySelector('.A .heading b'),s=document.querySelector('.A .heading small');return (b?.title||'')+'\n'+(s?.textContent||'')})
   await p.setInputFiles('#file',file)
   await p.waitForFunction(([ext,prev])=>{const b=document.querySelector('.A .heading b'),s=document.querySelector('.A .heading small');return !!b&&!!b.title&&!!s&&s.textContent.toLowerCase().includes(ext)&&b.title+'\n'+s.textContent!==prev},[label,prev])
   assert(findByHash(path.join(folder,'Models'),digest(bytes)),'real '+label+' copied')
   await p.waitForSelector('.A canvas:visible')
   await p.waitForFunction(()=>{const b=document.querySelector('.A .stats b');return !!b&&Number(b.textContent.replace(/[^0-9]/g,''))>0})
   const count=Number((await p.locator('.A .stats b').first().textContent()).replace(/[^0-9]/g,''))
   assert(count>0,'real '+label+' faces')
   assert(!((await p.textContent('#toast'))||'').includes('できませんでした'),'real '+label+' import')
   assert.equal(errors.length,failed,'real '+label+' page errors')
   assert.equal(await p.locator('.B canvas:visible').count(),0,'real '+label+' no 3D B')
   if(realArt){
    let artBytes
    try{artBytes=fs.readFileSync(path.resolve(realArt))}catch{throw Error('real art unreadable')}
    const [artChooser]=await Promise.all([p.waitForEvent('filechooser'),p.click('#openArt')])
    await artChooser.setFiles(path.resolve(realArt))
    await p.waitForSelector('.reference img',{state:'visible'})
    assert(await decoded('.reference img')>0,'real art '+label+' decoded')
    assert(findByHash(path.join(folder,'References'),digest(artBytes)),'real art '+label+' copied')
    assert.equal(await p.locator('.B canvas:visible').count(),0,'real art '+label+' no 3D B')
   }
   await p.waitForSelector('#toast',{state:'hidden'})
   await frames()
   await shot(n)
   log('real '+label+' ok')
  }
  assert.deepEqual(errors,[],'page errors')
  assert.deepEqual(csp,[],'csp violations')
  assert.deepEqual(remote,[],'remote requests')
  assert.deepEqual(missing,[],'missing client files')
 }finally{await browser.close()}
}

async function main(){
 if(!target){console.error('usage: node tests/smoke.cjs <path-to-PRISM-D-server[.exe]> [--browser]');process.exitCode=2;return}
 assert(fs.statSync(binary).isFile(),'missing binary '+binary)
 const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'astra-smoke-'))
 const servers=[]
 try{
  const server=start(dataDir)
  servers.push(server)
  const base=await within(server.url,WAIT,'startup')
  log('started',base)
  if(withBrowser){await checkBrowser(base,dataDir);log('browser ok')}
  await checkClient(api(base),base)
  await checkEncoding(base)
  await checkGuards(base,dataDir)
  const state=await checkProjects(base,dataDir)
  await checkPausedImport(base,dataDir)
  log('api ok')
  await checkLock(dataDir,servers)
  assert.equal((await api(base).get('/ping')).status,200,'first instance alive after lock check')
  await shutdown(server)
  await checkReopen(dataDir,state,servers)
  log('ok')
 }finally{
  for(const s of servers)await stop(s)
  fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:10,retryDelay:300})
 }
}

main().catch(e=>{console.error(e);process.exitCode=1})
