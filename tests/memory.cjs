'use strict'

// node tests/memory.cjs
// Exercise three's loader plugin without a browser. Count decoder calls and
// releases directly; browser smoke tests cover real pixels and WebGL sizes.
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')

async function main(){
 const T=await import('three')
 const source=fs.readFileSync(path.join(__dirname,'../web/textures.js'))
 const {ownedImages,imagePlugin,reuseTextures}=await import('data:text/javascript;base64,'+source.toString('base64'))
 const header=Buffer.alloc(33)
 header.set(Buffer.from('89504e470d0a1a0a','hex'))
 header.writeUInt32BE(4096,16)
 header.writeUInt32BE(2048,20)
 const url='data:image/png;base64,'+header.toString('base64')
 const variant=n=>'data:image/png;base64,'+Buffer.concat([header,Buffer.from([n])]).toString('base64')
 const read=(images,lite=false,uri=url)=>{
  const loader=new T.ImageBitmapLoader(new T.LoadingManager())
  imagePlugin(images,lite)({textureLoader:loader})
  return new Promise((resolve,reject)=>loader.load(uri,resolve,undefined,reject))
 }
 let decodes=0,releases=0,fail=false
 globalThis.createImageBitmap=async(blob,options)=>{
  decodes++
  assert.equal(options.premultiplyAlpha,'none')
  assert.equal(options.colorSpaceConversion,'none')
  if(fail)throw Error('decode failed')
  return {
   width:options.resizeWidth||4096,height:options.resizeHeight||2048,
   close(){assert(this.width,'double release');this.width=this.height=0;releases++}
  }
 }

 // Same bytes, three requests including two materials on one panel.
 const a=ownedImages(),b=ownedImages(),next=ownedImages()
 const [first,duplicate,second]=await Promise.all([read(a),read(a),read(b)])
 assert.equal(first,duplicate)
 assert.equal(first,second)
 assert.equal(decodes,1)
 assert.equal((await a.digests()).size,1)
 const newer=await read(next)
 assert.equal(first,newer)
 const mesh=bitmap=>new T.Mesh(undefined,new T.MeshBasicMaterial({map:new T.Texture(bitmap)}))
 const renderer={getContext:()=>({isContextLost:()=>true})}
 assert.equal(reuseTextures(mesh(first),mesh(newer),a,next,await Promise.all([a.digests(),next.digests()]),renderer),1)
 a.dispose()
 next.dispose()
 assert.equal(first.width,4096,'B keeps the original after live replacement and closing A')
 assert.equal(releases,0)
 console.log('A/B + live refresh: 4 requests,',decodes,'decode')

 const small=ownedImages()
 const reduced=await read(small,true)
 assert.notEqual(reduced,first)
 assert.deepEqual([reduced.width,reduced.height,small.reduced],[1536,768,1])
 assert.notEqual(await read(small,false,variant(1)),first)
 b.dispose()
 b.dispose()
 assert.equal(first.width,0,'the last owner closes its bitmap')
 assert.equal(releases,1)
 small.dispose()
 assert.equal(releases,3)

 // Closing a load before the image arrives must not leak its reference.
 const discarded=ownedImages()
 const late=read(discarded)
 discarded.dispose()
 assert.equal((await late).width,0)
 assert.equal(releases,4)
 const stop=new AbortController()
 stop.abort()
 await assert.rejects(read(ownedImages(true,stop.signal)),{name:'AbortError'})
 assert.equal(decodes,4,'aborted loads never reach the decoder')

 // Failures do not poison a future retry with the same digest.
 fail=true
 const retry=ownedImages()
 await assert.rejects(read(retry),/decode failed/)
 fail=false
 assert.equal((await read(retry)).width,4096)
 retry.dispose()
 assert.equal(decodes,6)
 assert.equal(releases,5,'every successful decode has exactly one release')

 const decode=globalThis.createImageBitmap
 let peak=0,active=0
 globalThis.createImageBitmap=async(...args)=>{
  peak=Math.max(peak,++active)
  await new Promise(resolve=>setTimeout(resolve,4))
  active--
  return decode(...args)
 }
 const many=[ownedImages(),ownedImages()]
 await Promise.all(Array.from({length:20},(_,i)=>read(many[i%2],false,variant(i))))
 assert(peak>0&&peak<=4,'bounded concurrent decodes across panels')
 many.forEach(owner=>owner.dispose())
 assert.equal(releases,25)
 console.log('20 distinct texture requests, peak simultaneous decodes:',peak)
 console.log('memory: ok')
}

main().catch(error=>{console.error(error);process.exitCode=1})
