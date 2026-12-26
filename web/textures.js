// Image decoding for one model: who owns the decoded bitmaps, and the smaller
// decode used by the lightweight preview.
export const PREVIEW_SIDE=1536

// The bitmaps and blob URLs belong to a single load. They stay open while the
// model is shown, because a lost WebGL context has to upload them again.
export function ownedImages(){
 const bitmaps=new Set(),urls=new Set()
 let closed=false
 return {
  reduced:0,
  add(bitmap){
   // Decoding can finish after the load was discarded.
   if(closed)bitmap.close()
   else bitmaps.add(bitmap)
   return bitmap
  },
  addUrl(url){urls.add(url)},
  dispose(){
   closed=true
   for(const bitmap of bitmaps)bitmap.close()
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

// The same options as three's ImageBitmapLoader, so alpha and data textures
// such as normal maps keep their raw channel values.
async function decodeSmall(url,images){
 const blob=await (await fetch(url)).blob()
 const options={premultiplyAlpha:'none',colorSpaceConversion:'none'}
 const size=previewSize(new Uint8Array(await blob.arrayBuffer()))
 if(!size)return createImageBitmap(blob,options)
 const [resizeWidth,resizeHeight]=size
 const bitmap=await createImageBitmap(blob,{...options,resizeWidth,resizeHeight,resizeQuality:'high'})
 if(bitmap.width===resizeWidth&&bitmap.height===resizeHeight)images.reduced++
 return bitmap
}

// A GLTFLoader plugin. It wraps the image loader of this one parser only.
export function imagePlugin(images,lite){
 return parser=>{
  const loader=parser.textureLoader
  // Older Safari and Firefox versions use <img>, which needs no closing.
  if(loader.isImageBitmapLoader){
   const {manager}=loader,load=loader.load.bind(loader)
   loader.load=(url,onLoad,onProgress,onError)=>{
    const done=bitmap=>onLoad(images.add(bitmap))
    if(!lite||!/^(blob|data):/.test(url))return load(url,done,onProgress,onError)
    manager.itemStart(url)
    decodeSmall(url,images).then(done).catch(e=>{manager.itemError(url);onError?.(e)}).finally(()=>manager.itemEnd(url))
   }
  }
  return {name:'PRISMD_images'}
 }
}
