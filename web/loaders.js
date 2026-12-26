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

async function gltfParser(manager,images,lite){
 const [{GLTFLoader},{DRACOLoader},{MeshoptDecoder},mtoon]=await Promise.all([
  import('three/addons/loaders/GLTFLoader.js'),
  import('three/addons/loaders/DRACOLoader.js'),
  import('three/addons/libs/meshopt_decoder.module.js'),
  mtoonPlugin()
 ])
 // One decoder is shared so its workers are not started again per model.
 draco??=new DRACOLoader().setDecoderPath('/node_modules/three/examples/jsm/libs/draco/')
 const loader=new GLTFLoader(manager).register(mtoon).register(imagePlugin(images,lite))
 loader.setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder)
 return async bytes=>(await loader.parseAsync(bytes,'')).scene
}

// Resolves to a function that turns the file's bytes into a scene object.
// `images` (ownedImages) collects the decoded bitmaps so the caller can free
// them. `lite` decodes large embedded GLB images at the preview size.
export function modelParser(ext,manager,images,lite=false){
 return ext==='FBX'?fbxParser(manager):gltfParser(manager,images,lite)
}
