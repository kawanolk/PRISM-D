// Model loaders are fetched when a model of that format is first opened.
// The browser caches each imported module, so later models reuse them.
import {mtoonPlugin} from './mtoon.js'
import {imagePlugin} from './textures.js'

let draco

async function fbxParser(manager){
 const {FBXLoader}=await import('three/addons/loaders/FBXLoader.js')
 const loader=new FBXLoader(manager)
 return bytes=>loader.parse(bytes,'')
}

async function baseLoader(manager,images,lite){
 const [{GLTFLoader},{DRACOLoader},{MeshoptDecoder}]=await Promise.all([
  import('three/addons/loaders/GLTFLoader.js'),
  import('three/addons/loaders/DRACOLoader.js'),
  import('three/addons/libs/meshopt_decoder.module.js')
 ])
 // One decoder is shared so its workers are not started again per model.
 draco??=new DRACOLoader().setDecoderPath('/node_modules/three/examples/jsm/libs/draco/')
 return new GLTFLoader(manager).register(imagePlugin(images,lite)).setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder)
}

async function gltfParser(...options){
 const [loader,mtoon]=await Promise.all([baseLoader(...options),mtoonPlugin()])
 loader.register(mtoon)
 return async bytes=>(await loader.parseAsync(bytes,'')).scene
}

// The VRM plugin brings its own MToon support. `parse.avatar` holds the VRM
// information once the scene has been made.
async function vrmParser(...options){
 const [loader,{openVRM}]=await Promise.all([baseLoader(...options),import('./vrm.js')])
 return async function parse(bytes){
  parse.avatar=await openVRM(loader,bytes)
  return parse.avatar.scene
 }
}

// Resolves to a function that turns the file's bytes into a scene object.
// `images` (ownedImages) collects the decoded bitmaps so the caller can free
// them. `lite` decodes large embedded GLB images at the preview size.
export function modelParser(ext,manager,images,lite=false){
 if(ext==='FBX')return fbxParser(manager)
 return (ext==='VRM'?vrmParser:gltfParser)(manager,images,lite)
}
