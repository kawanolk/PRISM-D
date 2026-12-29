// The VRMC_materials_mtoon plugin takes precedence over the unlit fallback.
// The self-contained local build and its MIT notice are in vendor/three-vrm.
import * as T from 'three'

// The library is only needed once a GLB or VRM is opened.
export async function mtoonPlugin(){
 const {MToonMaterialLoaderPlugin}=await import('./vendor/three-vrm/three-vrm.module.js')
 return parser=>new MToonMaterialLoaderPlugin(parser)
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

// 法線マップの確認用。normal は画像をそのまま貼り、relief は無地に凹凸だけを出す。
// 法線マップの無い材質は、どちらの表示でもピンクにして見分けられるようにする。
const NO_NORMAL=0xd8a0c8
export function normalView(source,kind){
 const map=source?.normalMap
 const side=T.DoubleSide
 if(kind==='normal'){
  if(!map)return new T.MeshBasicMaterial({color:NO_NORMAL,side,toneMapped:false,fog:false})
  // 数値の画像なので、色の変換を打ち消して元の画素の色のまま見せる。
  const copy=map.clone()
  copy.colorSpace=T.SRGBColorSpace
  copy.needsUpdate=true
  const material=new T.MeshBasicMaterial({map:copy,side,toneMapped:false,fog:false})
  material.addEventListener('dispose',()=>copy.dispose())
  return material
 }
 const material=new T.MeshStandardMaterial({color:map?0xc2c7db:NO_NORMAL,roughness:.75,side})
 if(map){
  material.normalMap=map
  if(source.normalScale)material.normalScale.copy(source.normalScale)
 }
 return material
}
export const hasNormalMap=material=>!!material?.normalMap
