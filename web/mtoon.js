// The VRMC_materials_mtoon plugin takes precedence over the unlit fallback.
// The self-contained local build and its MIT notice are in vendor/three-vrm.
import * as T from 'three'

// The library is only needed once a GLB or VRM is opened.
export async function withMToon(loader){
 const {MToonMaterialLoaderPlugin}=await import('./vendor/three-vrm/three-vrm.module.js')
 return loader.register(parser=>new MToonMaterialLoaderPlugin(parser))
}

// A single key and a small, neutral fill keep the painted folds legible.
// MToon sums the directional contributions before the Lambert factor.
export function toonLights(){
 const rig=new T.Group()
 const key=new T.DirectionalLight(0xffffff,2.57)
 key.position.set(-3.3,5,5.8)
 const fill=new T.HemisphereLight(0xffffff,0xe9eaff,.59)
 rig.add(key,fill)
 return rig
}
export function hasToon(material){
 return [material].flat().some(m=>m?.isMToonMaterial||m?.type==='MToonMaterial')
}
