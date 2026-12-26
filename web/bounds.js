import * as T from 'three'

// Returns a function that writes one vertex in the mesh's local space, with
// the same arithmetic as getVertexPosition(). For a skinned mesh without an
// active morph target it multiplies each bone matrix once, not per vertex.
function vertexReader(o){
 const {position,skinIndex,skinWeight}=o.geometry.attributes
 if(!o.isMesh)return (i,v)=>v.fromBufferAttribute(position,i)
 const morphs=o.geometry.morphAttributes.position,influences=o.morphTargetInfluences
 const still=!morphs||!influences||morphs.every((_,i)=>influences[i]===0)
 const standard=o.getVertexPosition===T.SkinnedMesh.prototype.getVertexPosition&&
  o.applyBoneTransform===T.SkinnedMesh.prototype.applyBoneTransform
 if(!still||!standard||!o.skeleton||!skinIndex||!skinWeight)return (i,v)=>o.getVertexPosition(i,v)
 const {bones,boneInverses}=o.skeleton,matrices=[]
 const base=new T.Vector4(),part=new T.Vector4(),index=new T.Vector4(),weight=new T.Vector4()
 return (i,v)=>{
  v.fromBufferAttribute(position,i)
  base.set(v.x,v.y,v.z,1).applyMatrix4(o.bindMatrix)
  index.fromBufferAttribute(skinIndex,i)
  weight.fromBufferAttribute(skinWeight,i)
  v.set(0,0,0)
  for(let j=0;j<4;j++){
   const w=weight.getComponent(j)
   if(w===0)continue
   const k=index.getComponent(j)
   matrices[k]??=new T.Matrix4().multiplyMatrices(bones[k].matrixWorld,boneInverses[k])
   v.addScaledVector(part.copy(base).applyMatrix4(matrices[k]),w)
  }
  return v.applyMatrix4(o.bindMatrixInverse)
 }
}

// Same result as Box3.setFromObject(root,true). World matrices must be up to
// date. Nothing in the scene is changed.
export function exactBounds(root){
 const box=new T.Box3(),objects=[]
 let simple=true
 root.traverse(o=>{
  if(o.geometry===undefined)return
  if(o.isInstancedMesh||o.isBatchedMesh||!o.geometry.getAttribute('position'))simple=false
  objects.push(o)
 })
 if(!simple)return box.setFromObject(root,true)
 const point=new T.Vector3()
 for(const o of objects){
  const read=vertexReader(o),{count}=o.geometry.attributes.position
  for(let i=0;i<count;i++)box.expandByPoint(read(i,point).applyMatrix4(o.matrixWorld))
 }
 return box
}
