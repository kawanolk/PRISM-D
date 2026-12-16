// The VRMC_materials_mtoon plugin takes precedence over the unlit fallback.
// The self-contained local build and its MIT notice are in vendor/three-vrm.
import * as T from 'three'
import {MToonMaterialLoaderPlugin} from './vendor/three-vrm/three-vrm.module.js'

export function withMToon(loader){
 loader.register(parser=>new MToonMaterialLoaderPlugin(parser))
 // The bundled loader treats shift textures as sRGB. The trim mask stores
 // linear offsets in R, matching the Non-Color input in the edit scene.
 return loader.register(()=>({
  name:'AstraLinearTrimShift',
  afterRoot({scene}){
   scene.traverse(object=>{
    if(!object.isMesh)return
    for(const mat of [object.material].flat()){
     const mask=mat?.shadingShiftTexture
     if(/^Laika147_Inner_Trim_(?:03|04)_Hands01_MToon_Shift/.test(mask?.name)){
      mask.colorSpace=T.NoColorSpace
      mask.needsUpdate=true
     }
    }
   })
  }
 }))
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
