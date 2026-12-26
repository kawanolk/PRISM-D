// Model loaders are fetched when a model of that format is first opened.
// The browser caches each imported module, so later models reuse them.
import {withMToon} from './mtoon.js'

let draco

async function fbxParser(manager){
 const {FBXLoader}=await import('three/addons/loaders/FBXLoader.js')
 const loader=new FBXLoader(manager)
 return bytes=>loader.parse(bytes,'')
}

async function gltfParser(manager){
 const [{GLTFLoader},{DRACOLoader},{MeshoptDecoder}]=await Promise.all([
  import('three/addons/loaders/GLTFLoader.js'),
  import('three/addons/loaders/DRACOLoader.js'),
  import('three/addons/libs/meshopt_decoder.module.js')
 ])
 // One decoder is shared so its workers are not started again per model.
 draco??=new DRACOLoader().setDecoderPath('/node_modules/three/examples/jsm/libs/draco/')
 const loader=await withMToon(new GLTFLoader(manager))
 loader.setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder)
 return async bytes=>(await loader.parseAsync(bytes,'')).scene
}

// Resolves to a function that turns the file's bytes into a scene object.
export function modelParser(ext,manager){
 return ext==='FBX'?fbxParser(manager):gltfParser(manager)
}
