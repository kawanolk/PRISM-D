// Image decoding for one model: who owns the decoded bitmaps, and the smaller
// decode used by the lightweight preview.
export const PREVIEW_SIDE=1536

// Only active loads hold decoded pixels. A, B and live updates can use one
// immutable ImageBitmap, while keeping separate materials and GPU resources.
const sharedImages=new Map()
function releaseBitmap(bitmap,shared){
 if(shared){
  if(--shared.users)return
  sharedImages.delete(shared.key)
 }
 bitmap.close()
}

// Keep the images open for WebGL context restoration. A load owns at most one
// reference to each bitmap, even if multiple texture slots use identical data.
export function ownedImages(tracked=true,signal){
 const bitmaps=new Map(),urls=new Set()
 let closed=false
 return {
  reduced:0,tracked,signal,
  forEachBitmap:fn=>bitmaps.forEach((entry,bitmap)=>fn(bitmap)),
  add(bitmap,key,shared){
   // Decoding can finish after the load was discarded.
   if(closed||bitmaps.has(bitmap)){
    if(closed||shared)releaseBitmap(bitmap,shared)
   }else bitmaps.set(bitmap,{key,shared})
   return bitmap
  },
  addUrl(url){if(closed)URL.revokeObjectURL(url);else urls.add(url)},
  // Bitmaps with the digest of their encoded bytes, where one is known.
  async digests(){
   const found=await Promise.all([...bitmaps].map(async([bitmap,{key}])=>[bitmap,await key]))
   return new Map(found.filter(([,key])=>key))
  },
  // Hands an open bitmap over to another load.
  move(bitmap,to){
   const entry=bitmaps.get(bitmap)
   if(!entry)return false
   bitmaps.delete(bitmap)
   to.add(bitmap,entry.key,entry.shared)
   return true
  },
  drop(bitmap){
   const entry=bitmaps.get(bitmap)
   if(!entry)return
   bitmaps.delete(bitmap)
   releaseBitmap(bitmap,entry.shared)
  },
  dispose(){
   closed=true
   for(const [bitmap,{shared}] of bitmaps)releaseBitmap(bitmap,shared)
   for(const url of urls)URL.revokeObjectURL(url)
   bitmaps.clear();urls.clear()
  }
 }
}

// Reads the pixel size from a PNG or JPEG header without decoding it. Other
// formats return null, and so do files with Exif data: its orientation may
// swap the sides, so those images keep the normal decode.
function headerSize(bytes){
 const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),end=bytes.length
 if(end>=33&&view.getUint32(0)===0x89504e47&&view.getUint32(4)===0x0d0a1a0a){
  for(let at=8;at+12<=end;at+=12+view.getUint32(at))if(view.getUint32(at+4)===0x65584966)return null // eXIf
  return [view.getUint32(16),view.getUint32(20)]
 }
 if(end<4||view.getUint16(0)!==0xffd8)return null
 for(let at=2;at+9<=end;){
  if(bytes[at]!==0xff)return null
  const marker=bytes[at+1]
  if(marker===0xff){at++;continue}
  if(marker===0xda||marker===0xd9)return null
  if(marker===0xe1&&view.getUint32(at+4)===0x45786966)return null // Exif
  if(marker>=0xc0&&marker<=0xcf&&![0xc4,0xc8,0xcc].includes(marker))return [view.getUint16(at+7),view.getUint16(at+5)]
  at+=2+view.getUint16(at+2)
 }
 return null
}

// The size to decode to, or null to keep the original size.
export function previewSize(bytes){
 const size=headerSize(bytes),longest=size?Math.max(...size):0
 return longest>PREVIEW_SIDE&&Math.min(...size)>0?size.map(n=>Math.max(1,Math.round(n*PREVIEW_SIDE/longest))):null
}

// Identifies embedded image data by its encoded bytes. Null means unknown,
// and such an image is always uploaded again.
async function contentKey(blob,bytes){
 try{
  const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))
  return blob.type+':'+Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('')
 }catch{return null}
}

// GLTFLoader can request every texture at once. Limit simultaneous encoded
// byte buffers and decoder work across both panels, including stale loads.
const MAX_DECODES=4,waiting=[]
let decoding=0
async function decodeEmbedded(url,images,lite){
 if(decoding===MAX_DECODES)await new Promise(resolve=>waiting.push(resolve))
 else decoding++
 try{
  if(images.signal?.aborted)throw images.signal.reason??new DOMException("Aborted","AbortError")
  return await readImage(url,images,lite)
 }finally{
  if(waiting.length)waiting.shift()()
  else decoding--
 }
}

// Read each embedded image just once for hashing, preview sizing and decoding.
// Reserve a reference before awaiting a pending decode so a concurrent unload
// cannot close pixels another panel is about to use.
async function readImage(url,images,lite){
 const blob=await (await fetch(url,{signal:images.signal})).blob()
 const bytes=new Uint8Array(await blob.arrayBuffer())
 const size=lite&&previewSize(bytes)
 const key=images.tracked?await contentKey(blob,bytes):null
 if(images.signal?.aborted)throw images.signal.reason??new DOMException("Aborted","AbortError")
 const options={premultiplyAlpha:'none',colorSpaceConversion:'none'}
 if(size)Object.assign(options,{resizeWidth:size[0],resizeHeight:size[1],resizeQuality:'high'})
 const poolKey=key&&key+'|'+(size?size.join('x'):'full')
 let shared=sharedImages.get(poolKey),bitmap
 if(poolKey){
  if(!shared){
   shared={key:poolKey,users:0,ready:createImageBitmap(blob,options)}
   sharedImages.set(poolKey,shared)
  }
  shared.users++
  try{bitmap=await shared.ready}
  catch(error){
   if(!--shared.users)sharedImages.delete(poolKey)
   throw error
  }
 }else bitmap=await createImageBitmap(blob,options)
 if(size&&bitmap.width===size[0]&&bitmap.height===size[1])images.reduced++
 return images.add(bitmap,key,shared)
}

// MToon keeps its textures in uniforms.
export function materialTextures(mat){
 return [...Object.values(mat),...Object.values(mat.uniforms||{}).map(u=>u?.value)].filter(t=>t?.isTexture)
}

function sceneTextures(root){
 const found=new Set()
 root.traverse(m=>{
  if(m.material)for(const mat of [m.userData.original||m.material].flat())for(const t of materialTextures(mat))found.add(t)
 })
 return found
}

// One file can be decoded to different sizes, so the size is part of the key.
const imageKey=(bitmap,digests)=>digests.get(bitmap)?digests.get(bitmap)+'|'+bitmap.width+'x'+bitmap.height:null

// Carries images over whose encoded bytes are identical. The new textures share
// the old Source, so three finds the uploaded copy. Call this before the old
// model is released: initTexture takes a reference that outlives its disposal.
export function reuseTextures(oldRoot,newRoot,from,to,[before,after],renderer){
 const known=new Map(),reused=new Map(),lost=renderer.getContext().isContextLost()
 for(const t of sceneTextures(oldRoot)){
  const bitmap=t.source?.data,key=imageKey(bitmap,before)
  if(!key)continue
  if(!known.has(key))known.set(key,{source:t.source,bitmap,uploaded:false,moved:false})
  const entry=known.get(key)
  if(t.source===entry.source&&!lost&&renderer.properties.get(t).__webglTexture)entry.uploaded=true
 }
 for(const t of sceneTextures(newRoot)){
  const bitmap=t.source?.data,entry=known.get(imageKey(bitmap,after))
  if(!entry)continue
  if(bitmap!==entry.bitmap){
   entry.moved||=from.move(entry.bitmap,to)
   if(!entry.moved)continue
  }
  t.source=entry.source
  reused.set(bitmap,entry.bitmap)
  // Without this the image is simply uploaded on the next draw.
  if(!entry.uploaded)continue
  let ready=false
  try{renderer.initTexture(t);ready=!!renderer.properties.get(t).__webglTexture}catch{}
  // A failed upload must not count as current, so the next draw repeats it.
  if(!ready){entry.uploaded=false;t.needsUpdate=true}
 }
 for(const [bitmap,original] of reused)if(bitmap!==original)to.drop(bitmap)
 return reused.size
}

// Only CPU buffers are shared. Each renderer retains its own attribute
// versions, VAOs and disposal lifecycle. Never update shared bytes in place.
const sharedArrays=new WeakSet()
export function shareGeometry(source,target){
 const donor=[]
 source.traverse(m=>{if(m.isMesh)donor.push(m.geometry)})
 let i=0
 target.traverse(m=>{
  if(!m.isMesh)return
  const g=donor[i++]
  if(!g)return
  const pairs=attributePairs(g,m.geometry)
  if(!pairs)return
  for(const [a,b] of pairs){
   if(a.array===b.array||!sameValues(a,b))continue
   b.array=a.array
   sharedArrays.add(a.array)
  }
 })
}
const RANGE_GAP=64,MAX_RANGES=32
// Start and count of every changed run. Runs close together are joined.
export function changedRanges(old,next){
 const ranges=[]
 let start=-1,end=0
 for(let i=0;i<next.length;i++){
  if(old[i]===next[i])continue
  if(start<0)start=i
  else if(i-end>RANGE_GAP){ranges.push([start,end-start]);start=i}
  end=i+1
 }
 if(start>=0)ranges.push([start,end-start])
 return ranges.length>MAX_RANGES?[[ranges[0][0],end-ranges[0][0]]]:ranges
}

// Attributes whose memory overlaps another one in the scene. Writing to these
// in place could change a different mesh.
function sharedAttributes(root){
 const spans=new Map(),seen=new Set(),shared=new Set()
 root.traverse(({geometry:g})=>{
  if(!g||seen.has(g))return
  seen.add(g)
  for(const attribute of [g.index,...Object.values(g.attributes),...Object.values(g.morphAttributes).flat()]){
   const array=attribute?.array
   if(!array)continue
   if(!spans.has(array.buffer))spans.set(array.buffer,[])
   spans.get(array.buffer).push({attribute,start:array.byteOffset,end:array.byteOffset+array.byteLength})
  }
 })
 for(const list of spans.values()){
  list.sort((a,b)=>a.start-b.start)
  let last=null
  for(const span of list){
   if(last&&span.start<last.end)shared.add(last.attribute).add(span.attribute)
   if(!last||span.end>last.end)last=span
  }
 }
 return shared
}

// Plain and skinned meshes by their place in the scene, without those sharing a geometry.
function simpleMeshes(root){
 const found=new Map(),uses=new Map()
 const walk=(o,path)=>{
  if(o.geometry)uses.set(o.geometry,(uses.get(o.geometry)||0)+1)
  if(o.isMesh&&(o.type==='Mesh'||o.type==='SkinnedMesh')&&!o.isInstancedMesh&&!o.isBatchedMesh)found.set(path,o)
  o.children.forEach((child,i)=>walk(child,path+'/'+i+JSON.stringify(child.name)))
 }
 walk(root,'')
 for(const [path,o] of found)if(uses.get(o.geometry)>1)found.delete(path)
 return found
}

// Old and new attributes in pairs, or null when the layouts differ.
function attributePairs(old,next){
 if([old,next].some(g=>g.type!=='BufferGeometry'||Object.keys(g.morphAttributes).length))return null
 const names=Object.keys(old.attributes)
 if(!old.attributes.position||names.length!==Object.keys(next.attributes).length||!old.index!==!next.index)return null
 if(JSON.stringify(old.groups)!==JSON.stringify(next.groups)||old.drawRange.start!==next.drawRange.start||old.drawRange.count!==next.drawRange.count)return null
 const pairs=names.map(name=>[old.attributes[name],next.attributes[name]])
 if(old.index)pairs.push([old.index,next.index])
 return pairs.every(([a,b])=>b&&a.isBufferAttribute&&!a.isInstancedBufferAttribute&&a.constructor===b.constructor&&a.array.constructor===b.array.constructor&&a.array.length===b.array.length&&['itemSize','normalized','usage','gpuType'].every(k=>a[k]===b[k]))?pairs:null
}

const sameValues=(a,b)=>a.array.every((value,i)=>value===b.array[i])

// The new mesh keeps its own skeleton, so both have to bind the geometry alike.
function sameSkin(a,b){
 if(a.type!==b.type)return false
 if(!a.isSkinnedMesh)return true
 const x=a.skeleton,y=b.skeleton,old=a.geometry.attributes,next=b.geometry.attributes
 return !!x&&!!y&&a.bindMode===b.bindMode&&a.bindMatrix.equals(b.bindMatrix)&&x.bones.length===y.bones.length
  &&x.bones.every((bone,i)=>bone?.name===y.bones[i]?.name&&x.boneInverses[i].equals(y.boneInverses[i]))
  &&['skinIndex','skinWeight'].every(k=>old[k]&&next[k]&&sameValues(old[k],next[k]))
}

// Moves the old geometry into the new scene and uploads only what changed. The
// unused new geometry goes to the old mesh and is freed with it.
export function reuseGeometry(oldRoot,newRoot){
 const counts={geometries:0,buffers:0,bytes:0}
 const before=simpleMeshes(oldRoot),shared=new Set([...sharedAttributes(oldRoot),...sharedAttributes(newRoot)])
 for(const [path,mesh] of simpleMeshes(newRoot)){
  const previous=before.get(path)
  if(!previous)continue
  const old=previous.geometry,next=mesh.geometry,pairs=attributePairs(old,next)
  if(!pairs||pairs.flat().some(a=>shared.has(a)||sharedArrays.has(a.array))||!sameSkin(previous,mesh))continue
  // A changed index could leave the cached wireframe of the old geometry stale.
  if(old.index&&!sameValues(old.index,next.index))continue
  for(const [a,b] of pairs){
   const ranges=changedRanges(a.array,b.array)
   if(!ranges.length)continue
   for(const [start,count] of ranges){
    a.array.set(b.array.subarray(start,start+count),start)
    a.addUpdateRange(start,count)
    counts.bytes+=count*a.array.BYTES_PER_ELEMENT
   }
   // A hidden panel draws nothing, so its pending ranges would pile up.
   if(a.updateRanges.length>MAX_RANGES){a.clearUpdateRanges();a.addUpdateRange(0,a.array.length)}
   a.needsUpdate=true
   counts.buffers++
  }
  old.name=next.name;old.userData=next.userData
  old.computeBoundingBox();old.computeBoundingSphere()
  previous.geometry=next;mesh.geometry=old
  counts.geometries++
 }
 return counts
}

// A GLTFLoader plugin. It wraps the image loader of this one parser only.
export function imagePlugin(images,lite){
 return parser=>{
  const loader=parser.textureLoader
  // Older Safari and Firefox versions use <img>, which needs no closing.
  if(loader.isImageBitmapLoader){
   const {manager}=loader,load=loader.load.bind(loader)
   loader.load=(url,onLoad,onProgress,onError)=>{
    if(!/^(blob|data):/.test(url)||!images.tracked&&!lite)
     return load(url,bitmap=>onLoad(images.add(bitmap)),onProgress,onError)
    if(typeof createImageBitmap!=='function'){
     const key=fetch(url).then(r=>r.blob()).then(async blob=>contentKey(blob,await blob.arrayBuffer())).catch(()=>null)
     return load(url,bitmap=>onLoad(images.add(bitmap,key)),onProgress,onError)
    }
    url=manager.resolveURL(url)
    manager.itemStart(url)
    decodeEmbedded(url,images,lite).then(onLoad).catch(e=>{manager.itemError(url);onError?.(e)}).finally(()=>manager.itemEnd(url))
   }
  }
  return {name:'PRISMD_images'}
 }
}
