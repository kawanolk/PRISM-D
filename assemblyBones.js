// A static, selectable overlay of the actual bind joints, independent of material mode.
// Geometry remains outside the avatar so it never changes framing or mesh counts.
import * as T from 'three'
export function bindOverlay(model){
 const bones=[]
 model.updateMatrixWorld(true)
 model.traverse(o=>{if(o.isBone)bones.push(o)})
 if(!bones.length)return null
 const group=new T.Group()
 group.name='Bone overlay'
 group.visible=false
 group.userData.joints=bones.length
 const link=new T.CylinderGeometry(1,1,1,6),head=new T.SphereGeometry(1,10,6)
 const colors=[0x202f53,0x00c7ce,0xff7751,0xffbe47,0xb27dff,0x5db3ff,0xff72a9].map(color=>new T.MeshBasicMaterial({
   color,depthTest:false,depthWrite:false,transparent:true,toneMapped:false
 }))
 const TINY=/Little|Thumb|Ring|Index|Middle/
 const axis=new T.Vector3(0,1,0)
 for(const b of bones){
  const p=b.getWorldPosition(new T.Vector3())
  const tip=b.userData.astraTip
  const hair=/^(Back|Fringe|Side)/.test(b.name)
  const fabric=/^Train|Bow/.test(b.name)
  const eyes=/Eye$/.test(b.name)
  const tiny=TINY.test(b.name),radius=tiny?.00145:hair||fabric?.00231:.00375
  const tint=colors[eyes?6:hair?4:fabric?5:b.name.endsWith('L')?1:b.name.endsWith('R')?2:3]
  // GLB does not require a tail. Assembly 13 includes the native edit
  // tip, so separated roots and end effectors have real directions.
  const to=tip?b.localToWorld(new T.Vector3(...tip)):b.parent?.isBone?b.parent.getWorldPosition(new T.Vector3()):null
  for(const border of [true,false]){
   const mat=border?colors[0]:tint
   if(to&&to.distanceTo(p)>.00001){
    const shaft=new T.Mesh(link,mat)
    const w=(border?.71:.40)*radius
    shaft.position.lerpVectors(p,to,.5)
    shaft.scale.set(w,p.distanceTo(to),w)
    shaft.quaternion.setFromUnitVectors(axis,to.clone().sub(p).normalize())
    shaft.renderOrder=border?100:101
    group.add(shaft)
   }
   const dot=new T.Mesh(head,mat)
   dot.position.copy(p)
   dot.scale.setScalar(radius*(border?1.37:1))
   dot.renderOrder=border?102:103
   group.add(dot)
  }
 }
 group.dispose=()=>{link.dispose();head.dispose();for(const c of colors)c.dispose()}
 return group
}

// Full rig preview. Use the bind basis of each joint, including the two
// independent pupil patches. Every change starts from the unposed skeleton.
export const poseLabels={
 Relax13:'自然に立つ',Rest13:'Tポーズ',Salute13:'右手を上げる',SaluteL13:'左手を上げる',Greeting13:'首と腕',Curl13:'指とひじ',Deep13:'ひじを深く曲げる',
 Bow13:'お辞儀',Lean13:'上体を反らす',Step13:'左脚を前へ',StepR13:'右脚を前へ',Knee13:'膝を曲げる',Sit13:'腰を落とす',Body13:'上体を右へ',BodyR13:'上体を左へ',
 Left13:'顔を左へ',Right13:'顔を右へ',Up13:'顔を上へ',Down13:'顔を下へ',Tilt13:'首を右に傾ける',TiltR13:'首を左に傾ける',
 LookL13:'視線を左へ',LookR13:'視線を右へ',LookUp13:'視線を上へ',LookDown13:'視線を下へ',
 Focus13:'近くを見る',EyeL13:'左目のみ',EyeR13:'右目のみ',Flow13:'髪と裾を広げる',Fold13:'髪と裾を内側へ'
}
const poses={
 Relax13:{},Rest13:{drop:0},Greeting13:{turn:-20,tilt:7,nod:5,arm:26,hand:8,gaze:4,up:2,drop:56},
 Salute13:{drop:58,turn:12,tilt:5,gaze:2,more:{'UpperArm.R':[20,-61,7],'LowerArm.R':[0,0,83],'Hand.R':[-5,0,9]}},
 SaluteL13:{drop:58,turn:-12,tilt:-5,gaze:-2,more:{'UpperArm.L':[-20,-61,-7],'LowerArm.L':[0,0,-83],'Hand.L':[5,0,-9]}},
 Bow13:{drop:62,nod:7,more:{Spine:[0,6,0],Chest:[0,7,0],UpperChest:[0,7,0]}},
 Lean13:{drop:62,nod:-6,more:{Spine:[0,-3,0],Chest:[0,-4,0],UpperChest:[0,-4,0]}},
 Sit13:{drop:48,bend:67,arm:34},
 Deep13:{drop:54,arm:110},Tilt13:{tilt:17},TiltR13:{tilt:-17},
 BodyR13:{drop:60,more:{Chest:[0,0,8],Spine:[0,0,6]}},
 Focus13:{more:{LeftEye:[0,0,-3],RightEye:[0,0,3]}},
 Left13:{turn:35},Right13:{turn:-35},Up13:{nod:-20},Down13:{nod:20},
 EyeL13:{single:1,gaze:6},EyeR13:{single:-1,gaze:-6},LookL13:{gaze:6},LookR13:{gaze:-6},
 LookUp13:{up:4},LookDown13:{up:-4},Step13:{step:1},StepR13:{step:-1},
 Knee13:{bend:67,drop:0},Curl13:{arm:65,drop:58,curl:true},
 Body13:{drop:60,more:{Chest:[0,0,-8],Spine:[0,0,-6]}},
 Flow13:{drop:60,skirt:5,hair:4,bow:5},Fold13:{drop:62,skirt:-5,hair:-4,bow:-5}
}
export function poseFields(spec='Relax13',lifts={}){
 const {drop=68,turn=0,tilt=0,nod=0,neck=0,gaze=0,up=0,single=0,arm=0,hand=0,bend=0,
        step=0,skirt=0,hair=0,bow=0,curl=false,more={}}=typeof spec==='string'?poses[spec]:spec
 const axes={Head:[tilt,nod,turn],Neck:[0,0,neck]}
 for(const s of [1,-1]){
  const z=s===1?'.L':'.R'
  axes['UpperArm'+z]=[-s*drop,0,0]
  axes['LowerArm'+z]=[0,0,-s*arm]
  axes['Hand'+z]=[0,0,-s*hand]
  if(!single||s===single)axes[s===1?'LeftEye':'RightEye']=[0,-up,gaze]
  if(bend||step){
   const lead=step===s
   axes['UpperLeg'+z]=[0,step?(lead?-24:10):-bend,0]
   axes['LowerLeg'+z]=[0,step?(lead?16:36):bend+23,0]
   axes['Foot'+z]=[0,step?(lead?8:-7):-13,0]
  }
  axes['HipBow'+z]=[s*bow,0,0]
  axes['Train.Side'+z]=[s*skirt,0,0]
  axes['BackOuter.02'+z]=[s*hair,0,0]
  if(curl){
   axes['Hand'+z]=[-17*s,0,0]
   for(const digit of ['Little','Ring','Middle','Index']){
    axes[digit+'Proximal'+z]=[-s*24,0,0]
    axes[digit+'Intermediate'+z]=[-s*39,0,0]
    axes[digit+'Distal'+z]=[-s*16,0,0]
   }
   axes['ThumbProximal'+z]=[-9*s,0,9*s]
   axes['ThumbDistal'+z]=[0,0,16*s]
  }
 }
 Object.assign(axes,more)
 // Lift only the free streamers on the fitted avatar, according to the
 // local coefficients shipped by the model. Do not change its skin.
 for(const [key,gain] of Object.entries(lifts)){
  const side=key.slice(-1)
  const angle=Math.max(0,-(axes['UpperLeg.'+side]?.[1]||0))
  if(gain&&angle)axes[key]=gain.map((g,i)=>(axes[key]?.[i]||0)+g*angle)
 }
 return axes
}
export function fullPose(model,meshes){
 const bind=new Map()
 model.updateMatrixWorld(true)
 model.traverse(bone=>{
  if(bone.isBone)bind.set(bone.name.replaceAll('.',''),{
   bone,rest:bone.quaternion.clone(),inverse:bone.getWorldQuaternion(new T.Quaternion()).invert()
  })
 })
 const tips=bind.has('HipBowTipL')&&bind.has('HipBowTipR')
 if(bind.size!==(tips?97:95))return null
 const gains={}
 for(const joint of ['HipBow.','HipBow.Tip.'])for(const s of ['L','R']){
  const key=joint+s,coefficient=bind.get(key.replaceAll('.',''))?.bone.userData.astraLift
  if(coefficient)gains[key]=coefficient
 }
 return function change(spec,scene,overlay,flutter={}){
  for(const {bone,rest} of bind.values())bone.quaternion.copy(rest)
  const angles=poseFields(spec,gains)
  for(const s of ['L','R']){
   const k='HipBow.'+s
   if(flutter[s])angles[k]=[angles[k][0]+(s==='L'?1:-1)*flutter[s],angles[k][1],angles[k][2]]
  }
  for(const [name,[x,y,z]]of Object.entries(angles)){
   if(!(x||y||z))continue
   const {bone,inverse}=bind.get(name.replaceAll('.',''))
   for(const [r,axis]of [[z,[0,1,0]],[y,[1,0,0]],[x,[0,0,1]]]){
    if(r)bone.quaternion.multiply(new T.Quaternion().setFromAxisAngle(
       new T.Vector3(...axis).applyQuaternion(inverse),r*Math.PI/180))
   }
  }
  model.updateMatrixWorld(true)
  for(const o of meshes){
   o.skeleton?.update()
   o.frustumCulled=false
  }
  if(!overlay)return
  scene.remove(overlay);overlay.dispose()
  const next=bindOverlay(model)
  next.visible=overlay.visible
  scene.add(next)
  return next
 }
}

// The atlas uses metre-aligned windows. Both viewers use the same orthographic
// framing even on narrow displays and after zooming or panning.
export function fullFrame(layer,spec='Relax13'){
 const open=spec==='Rest13'||spec==='Knee13'
 const wide=open||spec==='Salute13'||spec==='SaluteL13'
 const table={
  all:[.8155,-.004,1.77,open?1.356:wide?1.19:.904],
  head:[1.397,-.021,.512,.508], hair:[1.151,-.043,1.03,.851],
  collar:[1.297,-.019,.311,.44],frill:[1.19,0,.315,.435],
  waist:[.987,.04,.34,.477],bodice:[.977,-.005,.794,.825], dress:[.977,-.005,1.15,open?1.24:.89],
  apron:[.865,-.005,.554,.642],ribbons:[.833,-.005,.582,.69],
  train:[.714,-.012,.903,.897],legs:[.462,-.013,.997,.79],
  details:[.582,.004,.332,.427],feet:[.166,.012,.39,.391]
 }
 const f=table[layer]
 return f?{y:f[0],z:f[1],height:f[2],width:f[3]}:null
}
export function fullComparison(angle,layer){
 const a=T.MathUtils.euclideanModulo(angle+180,360)-180
 const primary=Math.abs(a)<=45.01?0:Math.abs(a)>134.99?3:a<0?1:2
 let col=primary,row=0,span=1.77,y=.8155
 let label='全身設定画　'+['正面','左側面','右側面','背面'][col]
 if(layer==='head'||layer==='collar'){
  row=1;span=.512;y=1.397
  if(Math.abs(Math.abs(a)-45)<21){
   row=2;col=a<0?0:1;label='補助設定画　顔・'+(col?'右':'左')+'45°'
  }
 }else if(layer==='hair'&&(Math.abs(a+45)<21||Math.abs(a-135)<21)){
  row=2;col=a<0?2:3;span=1.03;y=1.151
  label='補助設定画　髪・'+(col===2?'左斜め前':'右斜め後ろ')
 }else if(layer==='dress'){
  row=4;span=1.15;y=.977
  label=label.replace('全身','ドレス')
 }else if(['bodice','frill','waist','apron','ribbons','train'].includes(layer)){
  row=3;span=1.16;y=.949
 }
 return {span,y,label,position:(col*100/3)+'% '+(row*25)+'%'}
}
export function matchDrawing(crop,marker,yaw,layer,canvas,cam,target){
 const ref=fullComparison(yaw*180/Math.PI,layer)
 const scale=canvas.clientHeight*cam.zoom/(cam.top-cam.bottom)
 const anchor=new T.Vector3(0,ref.y,fullFrame(layer)?.z||0)
 const delta=target.clone().sub(anchor).applyQuaternion(cam.quaternion.clone().invert())
 crop.style.backgroundSize='400% 500%'
 crop.style.backgroundPosition=ref.position
 crop.style.top='calc(50% + '+delta.y*scale+'px)'
 crop.style.left='calc(50% - '+delta.x*scale+'px)'
 crop.style.width=(ref.span*scale)+'px'
 if(marker.textContent!==ref.label)marker.textContent=ref.label
}

// Non-destructive static preview for a fitted garment. Derive the local axis
// from each bind orientation, with no assumptions about exported bone roll.
export function sleevePose(model,meshes){
 const pivots=[]
 model.updateMatrixWorld(true)
 model.traverse(o=>{
  if(!o.isBone||!o.name.startsWith('UpperArm'))return
  const local=new T.Vector3(0,0,1).applyQuaternion(o.getWorldQuaternion(new T.Quaternion()).invert())
  const sign=Math.sign(o.getWorldPosition(new T.Vector3()).x)
  pivots.push([o,o.quaternion.clone(),new T.Quaternion().setFromAxisAngle(local,-sign*68*Math.PI/180)])
 })
 if(pivots.length!==2)return null
 return function update(on,scene,overlay){
  for(const [bone,rest,turn]of pivots){
   bone.quaternion.copy(rest)
   if(on)bone.quaternion.multiply(turn)
  }
  model.updateMatrixWorld(true)
  for(const o of meshes)o.skeleton?.update()
  const visible=overlay.visible
  scene.remove(overlay);overlay.dispose()
  const replacement=bindOverlay(model)
  replacement.visible=visible;scene.add(replacement)
  return replacement
 }
}

// The same four columns and three rows are used in the standalone preview.
export function dressComparison(angle,lowered,only,waist=false,layer='bodice'){
 const wide=waist&&(lowered||!only)
 const center=({apron:.707,frill:.973,ribbons:.681,train:.584})[layer]??.799
 const col=Math.abs(angle)<=45.01?0:Math.abs(angle)>135?3:angle<0?1:2
 return {
  label:(lowered?'全身設定画　':'ドレス設定画　')+['正面','左側面','右側面','背面'][col],
  position:String(col*100/3)+'% '+(lowered?'100%':only?'50%':'0%'),
  span:wide?.9:lowered?.65:only?.94:.63,
  shift:center-(wide?.700:.799)
 }
}
