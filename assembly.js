// A separate, read-only stage keeps the A/B comparison and its cameras intact.
import * as T from 'three'
import {bindOverlay,sleevePose,dressComparison,fullFrame,fullPose,poseLabels,matchDrawing} from './assemblyBones.js'
import {OrbitControls} from 'three/addons/controls/OrbitControls.js'
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js'
import {withMToon,hasToon,toonLights} from './mtoon.js'

export function assemblyEntry(item){
 if(item.type!=='local'||!item.url?.includes('Models/'))return
 const m=/^Laika147_Assembly_(\d+)_([\w-]+?)(?:_MToon)?\.glb$/i.exec(item.id)
 if(!m)return
 const label=item.assemblyLabel||({Inner:'素体とインナー',InnerFit:'インナーのフィット調整',InnerShade:'インナーの色と影',TBack:'Tバックショーツ',Stockings:'タイツの着用',Rig:'ボーン設定',Shoes:'厚底靴の着用',LegDetails:'しずくとフリル',Dress:'ドレスの着用',DressFrill:'胸元と背中のフリル',Apron:'エプロンの着用',Waist:'腰リボンと後ろスカート',FullRig:'全身の組み立てとリギング',DrapeFit:'ドレープ・腰リボン・フリル調整'})[m[2]]||m[2].replaceAll('_',' ')
 return {order:Number(m[1]),step:m[1],label}
}

export function assemblyWorkspace({$,release,refresh,openInComparison}){
 const comparison=$('main > article')
 const heading=$('header > b'),previousTitle=heading.textContent
 const view=document.createElement('div')
 view.id='assemblyView'
 view.hidden=true
 view.setAttribute('aria-label','組み立てモデル')
 view.setAttribute('role','region')
 comparison.after(view)
 view.innerHTML=`
  <div class="buildBar">
   <div class="buildTitle"><small>組み立て</small><b></b></div>
   <div class="group" role="group" aria-label="表示パーツ">
    <button data-layer="all" aria-pressed="true">着用</button><button data-layer="head" hidden aria-pressed="false">顔・目</button><button data-layer="hair" hidden aria-pressed="false">髪全体</button><button data-layer="collar" hidden aria-pressed="false">襟とリボン</button><button data-layer="bodice" hidden aria-pressed="false">身頃</button><button data-layer="frill" hidden aria-pressed="false" title="胸元と背中のフリルを拡大">襟フリル</button><button data-layer="waist" hidden aria-pressed="false" title="腰のフリルと前掛け上端の重なりを拡大">腰フリル</button><button data-layer="apron" hidden aria-pressed="false" title="エプロンとドレスの重なりを拡大">エプロン</button><button data-layer="ribbons" hidden aria-pressed="false" title="腰の結び目と帯を拡大">腰リボン</button><button data-layer="train" hidden aria-pressed="false" title="前の開きから後ろの裾まで表示">後ろスカート</button><button data-layer="dress" hidden aria-pressed="false">ドレスのみ</button><button data-layer="legs" hidden aria-pressed="false">脚全体</button><button data-layer="details" hidden aria-pressed="false">太もも</button><button data-layer="stockings" hidden aria-pressed="false">タイツのみ</button><button data-layer="feet" hidden aria-pressed="false">足元</button><button data-layer="shoes" hidden aria-pressed="false">靴のみ</button><button data-layer="inner" aria-pressed="false">インナーのみ</button>
   </div>
   <div class="push"></div>
   <select data-action="pose" hidden aria-label="リグの確認姿勢" title="静止姿勢を選択"></select>
   <button data-action="inspect" hidden aria-pressed="false"></button>
   <button data-action="reference" hidden aria-pressed="false" title="身頃やドレス全体と設定画を並べます">設定画</button>
   <button data-action="relaxed" hidden aria-pressed="false" title="着用確認用の静止姿勢">腕を下ろす</button>
   <button data-action="bones" hidden aria-pressed="false" title="着用した状態で骨格を重ねます">骨格</button>
   <button data-action="compare" title="着用状態のモデルを選択中の比較枠に開く">比較枠で開く</button>
   <button data-action="reset">リセット</button>
  </div>
  <div class="buildStage">
   <div class="buildDrawing" hidden><div role="img" aria-label="ライカの設定画"></div><span></span></div>
   <canvas aria-label="組み立ての3D表示" tabindex="0"></canvas>
   <div class="buildMessage" role="status"></div>
   <div class="buildModes group" role="group" aria-label="描画モード">
    <button data-mode="0" aria-pressed="true">質感</button><button data-mode="1">形状</button><button data-mode="2">ワイヤー</button>
   </div>
  </div>
  <div class="buildInfo">
   <span aria-live="polite"></span>
   <label class="buildLight">光の向き
    <input type="range" min="-150" max="150" step="1" value="0" aria-label="光の向き" title="左右に動かして影を確認">
    <output aria-hidden="true">0°</output>
   </label>
   <small></small>
  </div>
  <div class="buildAngles group" role="group" aria-label="組み立ての角度">
   <button data-yaw="-90">左側面</button><button data-yaw="-45">左45°</button><button data-yaw="0">正面</button>
   <button data-yaw="45">右45°</button><button data-yaw="90">右側面</button><button data-yaw="180">背面</button><button data-yaw="135" hidden>右後ろ45°</button>
  </div>`
 const el=s=>view.querySelector(s), all=s=>Array.from(view.querySelectorAll(s))
 const frame=el('.buildStage'),canvas=el('canvas'),msg=el('.buildMessage')
 const reference=el('[data-action=reference]'),relaxed=el('[data-action=relaxed]')
 const stance=el('[data-action=pose]')
 for(const [id,label] of Object.entries(poseLabels))stance.add(new Option(label,id))
 const drawing=el('.buildDrawing'),crop=drawing.firstElementChild
 const info=el('.buildInfo span'),stats=el('.buildInfo small')
 const scene=new T.Scene(),cam=new T.OrthographicCamera(-1,1,1,-1,.001,100)
 const light=el('.buildLight input'),degrees=el('.buildLight output')
 const rig=toonLights()
 const clay=new T.MeshStandardMaterial({color:0xbbc5d6,roughness:.9,side:T.DoubleSide})
 const wire=new T.MeshBasicMaterial({color:0x354d74,wireframe:true})
 scene.add(rig)
 let renderer,control,current,root,request,overlay,mode=0,layer='all'
 let lowered=false,setPose=null,split=false,full=false,tailored=false,isolated=false
 const inspect=el('[data-action=inspect]')
 const closeUps={train:'ドレープのみ',ribbons:'腰リボンのみ',collar:'髪を隠す',waist:'フリルと前掛け',frill:'ドレスを拡大'}
 function keepPart(p){
  if(!isolated)return true
  if(layer==='ribbons')return p.bow
  if(layer==='train')return p.skirt
  if(layer==='waist')return p.gown||p.apron
  if(layer==='frill')return p.gown
  return ![p.mesh.name,p.mesh.parent?.name].some(k=>/^(Hair|07_Headband|14_HeadBow)/.test(k))
 }
 let entries=[],selectedId='',parts=[],waiting=null
 const shown=()=>!view.hidden
 const pressed=(button,on)=>button.setAttribute('aria-pressed',String(on))
 function compareDress(on){
  split=on
  pressed(reference,on)
  drawing.hidden=!on
  frame.classList.toggle('withDrawing',on)
  if(!on)frame.classList.remove('vertical')
 }
 function relax(on){
  if(on===lowered||!setPose)return
  lowered=on;pressed(relaxed,on)
  overlay=setPose(on,scene,overlay)
 }
 function pose(key){
  if(!full||!setPose)return
  stance.value=key
  overlay=setPose(key,scene,overlay)
  lowered=key!=='Rest13'&&key!=='Knee13'
 }
 function paint(){
  if(!root||!shown()||!renderer)return
  const yaw=control.getAzimuthalAngle()
  if(split&&full){
   matchDrawing(crop,drawing.lastElementChild,yaw,layer,canvas,cam,control.target)
  }else if(split){
   const ref=dressComparison(yaw*180/Math.PI,lowered,layer==='dress',parts.some(p=>p.skirt),layer)
   crop.style.backgroundPosition=ref.position
   crop.style.top='calc(50% + '+(ref.shift*canvas.clientHeight/(cam.top-cam.bottom))+'px)'
   crop.style.width=(canvas.clientHeight*ref.span/(cam.top-cam.bottom))+'px'
   if(drawing.lastElementChild.textContent!==ref.label)drawing.lastElementChild.textContent=ref.label
  }
  rig.quaternion.copy(cam.quaternion)
  rig.rotateY(T.MathUtils.degToRad(light.valueAsNumber))
  degrees.textContent=(light.valueAsNumber>0?'+':'')+light.value+'°'
  for(const b of all('[data-yaw]'))pressed(b,Math.abs(Math.sin((yaw-Number(b.dataset.yaw)*Math.PI/180)/2))<.002&&Math.abs(control.getPolarAngle()-Math.PI/2)<.002)
  renderer.render(scene,cam)
 }
 function resize(){
  frame.classList.toggle('vertical',split&&frame.clientHeight>frame.clientWidth*.87)
  const w=canvas.clientWidth,h=canvas.clientHeight
  if(!renderer||!w||!h)return
  renderer.setSize(w,h,false)
  const preset=full&&fullFrame(layer,stance.value)
  const k=preset?Math.max(preset.height/h,preset.width/w)/2:(root?.userData.frameSpan||1)/Math.min(w,h)/2
  Object.assign(cam,{left:-w*k,right:w*k,top:h*k,bottom:-h*k})
  cam.updateProjectionMatrix()
  paint()
 }
 function init(){
  if(renderer)return
  renderer=new T.WebGLRenderer({canvas,alpha:true,antialias:true,preserveDrawingBuffer:true})
  renderer.setPixelRatio(Math.min(2,Math.max(1.25,devicePixelRatio)))
  cam.position.set(0,0,3)
  control=new OrbitControls(cam,canvas)
  control.minZoom=.45;control.maxZoom=8
  control.addEventListener('change',paint)
  new ResizeObserver(resize).observe(frame)
 }
 function direction(degrees){
  if(!root)return
  const r=degrees*Math.PI/180
  cam.position.set(3*Math.sin(r),0,3*Math.cos(r)).add(control.target)
  control.update()
  if(full){
   cam.position.set(3*Math.sin(r),0,3*Math.cos(r)).add(control.target)
   cam.quaternion.setFromAxisAngle(new T.Vector3(0,1,0),r)
   cam.updateMatrixWorld(true)
  }
  paint()
 }
 function showParts(){
  if(!root)return
  if(full?!fullFrame(layer):!['bodice','frill','apron','ribbons','train','dress'].includes(layer))compareDress(false)
  const box=new T.Box3()
  const visible=[]
  inspect.hidden=!tailored||!closeUps[layer]
  if(inspect.hidden)isolated=false
  inspect.textContent=isolated?'着用状態に戻す':closeUps[layer]||''
  pressed(inspect,isolated)
  if(overlay&&!(full&&fullFrame(layer)&&layer!=='dress')&&!['all','bodice','frill','apron','ribbons','train','legs','details','feet'].includes(layer)){
   overlay.visible=false;pressed(el('[data-action=bones]'),false)
  }
  for(const p of parts){
   p.mesh.visible=isolated?keepPart(p):layer==='dress'?p.gown:layer==='inner'?p.inner:layer==='stockings'?p.stocking:layer==='shoes'?p.shoe:true
   if(p.mesh.visible){
    if(!full||!fullFrame(layer))box.expandByObject(p.mesh,true)
    visible.push(p)
   }
   p.mesh.material=[p.original,clay,wire][mode]
  }
  const triangles=visible.reduce((n,p)=>n+p.triangles,0)
  const labels=visible.filter(p=>!p.stocking&&!p.shoe&&!p.detail&&!p.gown&&!p.apron&&!p.skirt&&!p.bow).map(p=>p.label)
  if(visible.some(p=>p.stocking))labels.push('タイツ左右')
  if(visible.some(p=>p.shoe))labels.push('厚底靴左右')
  if(visible.some(p=>p.detail))labels.push('しずく・太ももフリル・足首フリル')
  if(visible.some(p=>p.gown))labels.push('ドレス')
  if(visible.some(p=>p.apron))labels.push('エプロン')
  if(visible.some(p=>p.skirt))labels.push('後ろスカート')
  if(visible.some(p=>p.bow))labels.push('腰リボン左右')
  if(full&&fullFrame(layer)&&layer!=='dress'){
   const note={waist:'腰フリル ／ エプロン上端',head:'顔と左右の目 ／ 前髪 ／ ヘッドドレス',hair:'前髪 ／ 横髪 ／ 後ろ髪',collar:'襟フリル ／ 首元のリボン',frill:'ドレス ／ 胸元と背中のフリル',bodice:'ドレス ／ エプロン ／ 腰リボン',apron:'エプロン ／ ドレス',train:'後ろスカート ／ 腰リボン',ribbons:'腰リボン左右 ／ エプロン',details:'しずく・太ももフリル・足首フリル',feet:'厚底靴左右 ／ 足首フリル',legs:'タイツ左右 ／ しずく・フリル ／ 厚底靴左右'}
   info.textContent=isolated?closeUps[layer]:note[layer]||'ライカ　147 cm ／ 衣装・小物 16 種'
  }else info.textContent=labels.join(' ／ ')
  stats.textContent=(visible.every(p=>hasToon(p.original))?'MToon 1.0　·　':'')+(overlay?overlay.userData.joints+' ボーン　·　':'')+triangles.toLocaleString('ja-JP')+' 三角形'
  const dim=box.getSize(new T.Vector3()),center=box.getCenter(new T.Vector3())
  root.userData.frameSpan=1.13*Math.max(dim.x,dim.y,dim.z)
  const focus=full&&fullFrame(layer,stance.value)
  if(focus){
   center.set(0,focus.y,focus.z)
   root.userData.frameSpan=focus.height
  }else if(layer==='train'||layer==='ribbons'){
   center.set(0,layer==='train'?.584:.681,-.004)
   root.userData.frameSpan=layer==='train'?.735:.478
  }else if(layer==='apron'){
   center.set(0,.707,-.004)
   root.userData.frameSpan=.437
  }else if(layer==='frill'){
   center.set(0,.973,-.004)
   root.userData.frameSpan=.254
  }else if(layer==='bodice'||layer==='dress'){
   center.set(0,.799,-.004)
   root.userData.frameSpan=lowered?.65:layer==='bodice'?.630:.94
  }else if(layer==='legs'){
   // Frame both legs with the rest of the clothed assembly intact.
   const bounds=new T.Box3()
   for(const p of visible)if(p.stocking||p.shoe)bounds.expandByObject(p.mesh,true)
   bounds.getCenter(center)
   center.x=0
   center.y-=.002
   root.userData.frameSpan=1.118*bounds.getSize(new T.Vector3()).y
  }else if(layer==='details'){
   const bounds=new T.Box3()
   for(const p of visible)if(p.detail&&p.mesh.name!=='12_AnkleFrill')bounds.expandByObject(p.mesh,true)
   bounds.getCenter(center)
   center.x=.001
   root.userData.frameSpan=Math.max(.238,1.22*bounds.getSize(new T.Vector3()).x)
  }else if(layer==='feet'||layer==='shoes'){
   const bounds=new T.Box3()
   for(const p of visible)if(p.shoe)bounds.expandByObject(p.mesh,true)
   bounds.getCenter(center);center.x=0
   if(layer==='feet')center.y+=.022
   const size=bounds.getSize(new T.Vector3())
   root.userData.frameSpan=Math.max(.246,1.24*Math.max(size.x,size.y,size.z))
  }
  if(full&&mode)for(const p of parts)if(p.mesh.name==='Contour')p.mesh.visible=false
  const canonical=full&&Math.abs(control.getPolarAngle()-Math.PI/2)<1e-8
  const azimuth=control.getAzimuthalAngle()
  cam.position.sub(control.target).add(center)
  control.target.copy(center)
  cam.zoom=1;control.update()
  if(canonical)direction(Math.round(azimuth*180/Math.PI*1e9)/1e9)
  for(const b of all('[data-layer]'))pressed(b,b.dataset.layer===layer)
  resize()
 }
 function shade(value){
  mode=value
  for(const b of all('[data-mode]'))pressed(b,Number(b.dataset.mode)===mode)
  for(const p of parts){
   p.mesh.material=[p.original,clay,wire][mode]
   if(full&&p.mesh.name==='Contour')p.mesh.visible=mode===0&&!!fullFrame(layer)&&layer!=='dress'&&keepPart(p)
  }
  paint()
 }
 function reset(){
  if(!root)return
  if(full){compareDress(false);pose('Relax13')}
  else relax(false)
  light.value='0'
  if(overlay)overlay.visible=false
  pressed(el('[data-action=bones]'),false)
  layer='all';isolated=false;shade(0);showParts();direction(0)
 }
 function clear(){
  compareDress(false)
  crop.style.backgroundImage=''
  setPose=null;lowered=false;full=false;tailored=false;isolated=false
  inspect.hidden=true
  el('[data-layer=waist]').hidden=true
  el('[data-layer=frill]').textContent='襟フリル'
  el('[data-layer=collar]').textContent='襟とリボン'
  el('[data-layer=train]').textContent='後ろスカート'
  stance.hidden=true
  crop.style.backgroundSize='';crop.style.left=''
  for(const b of all('[data-layer=head],[data-layer=hair],[data-layer=collar],[data-yaw="135"]'))b.hidden=true
  reference.hidden=relaxed.hidden=true;pressed(relaxed,false)
  request?.abort();request=null;waiting=null
  if(overlay){scene.remove(overlay);overlay.dispose();overlay=null}
  el('[data-action=bones]').hidden=true
  if(root){
   for(const p of parts)p.mesh.material=p.original
   scene.remove(root);release(root);root=null
  }
  parts=[];current=null;info.textContent='';stats.textContent=''
  view.dataset.ready='false';canvas.hidden=true
  light.disabled=true
  for(const b of all('button'))b.disabled=true
 }
 async function load(item){
  const keep=!!item&&!!root&&current?.id===item.id&&view.dataset.ready==='true'
  if(keep){
   request?.abort();request=null
   waiting=item
   el('[data-action="compare"]').disabled=true
  }else{
   clear()
   current=item
   el('.buildTitle small').textContent=item?'組み立て　'+item.build.step:'組み立て'
   el('.buildTitle b').textContent=item?.build.label||''
   el('[data-layer="all"]').parentElement.hidden=true
   if(!item){msg.textContent='表示できる組み立てモデルがありません';return}
  }
  const task=request=new AbortController()
  msg.textContent=keep?'更新を読み込み中…（完了するまで前の表示を使えます）':'読み込み中…'
  let candidate,swapped=false
  try{
   init()
   const response=await fetch(item.url,{cache:'no-store',signal:task.signal})
   if(!response.ok)throw Error('GLB')
   const data=await response.arrayBuffer()
   if(task!==request)return
   const manager=new T.LoadingManager()
   manager.setURLModifier(url=>/^(blob:|data:)/.test(url)?url:'')
   candidate=(await withMToon(new GLTFLoader(manager)).parseAsync(data,'')).scene
   if(task!==request){release(candidate);return}
   const next=[]
   candidate.traverse(o=>{
    if(!o.isMesh)return
    const original=o.material
    for(const mat of [original].flat()){
     for(const map of [mat.map,mat.shadeMultiplyTexture,mat.shadingShiftTexture])if(map)map.anisotropy=4
    }
    const inner=['Top','Briefs'].includes(o.name)
    const stocking=/^(05_Right|06_Left)Stocking$/.test(o.name)
    const detail=/^(10_Charm|11_ThighFrill|12_AnkleFrill)$/.test(o.name)
    const skirt=[o.name,o.parent?.name].some(n=>n?.startsWith('09_Overskirt'))
    const bow=o.name.startsWith('16_HipBow')
    const apron=o.name==='03_Apron'
    const gown=[o.name,o.parent?.name].some(name=>name?.startsWith('Maid_DressFrill05'))
    const shoe=o.name.startsWith('13_Shoe')
    const label=({Top:'トップ',Briefs:'ショーツ'}[o.name]||(/Hands01$/.test(o.name)?'素体 Hands01':o.userData.name||o.name))
    const triangles=(o.geometry.index||o.geometry.attributes.position).count/3
    next.push({mesh:o,original,inner,stocking,shoe,detail,gown,apron,skirt,bow,label,triangles})
   })
   if(!next.some(p=>p.triangles>0))throw Error('empty assembly')
   next.sort((a,b)=>Number(a.inner)-Number(b.inner)||Number(a.mesh.name==='Briefs')-Number(b.mesh.name==='Briefs'))
   if(keep){
    const latest=waiting?.id===item.id&&waiting.fileVersion===item.fileVersion?waiting:item
    request=null;clear();request=task
    current=latest;swapped=true
   }
   root=candidate;parts=next
   scene.add(root);root.updateMatrixWorld(true)
   for(const {mesh} of parts)mesh.skeleton?.update()
   overlay=bindOverlay(root)
   el('[data-action=bones]').hidden=!overlay
   if(overlay)scene.add(overlay)
   const hasDress=parts.some(p=>p.gown)
   if(hasDress&&overlay){
    full=['Laika147_Assembly_13_FullRig_MToon.glb','Laika147_Assembly_14_DrapeFit_MToon.glb'].includes(item.id)
    tailored=full&&item.id==='Laika147_Assembly_14_DrapeFit_MToon.glb'
    if(tailored){
     el('[data-layer=waist]').hidden=false
     el('[data-layer=frill]').textContent='胸元フリル'
     el('[data-layer=collar]').textContent='首フリル'
     el('[data-layer=train]').textContent='ドレープ'
    }
    setPose=(full?fullPose:sleevePose)(root,parts.map(p=>p.mesh))
    relaxed.hidden=full||!setPose
    stance.hidden=!full||!setPose
    if(full)for(const b of all('[data-layer=head],[data-layer=hair],[data-layer=collar],[data-yaw="135"]'))b.hidden=false
    if(full||['Laika147_Assembly_09_Dress_MToon.glb','Laika147_Assembly_10_DressFrill_MToon.glb','Laika147_Assembly_11_Apron_MToon.glb','Laika147_Assembly_12_Waist_MToon.glb'].includes(item.id)){
     const atlas=new Image()
     atlas.onload=()=>{
      if(request!==task||atlas.naturalWidth!==(full?3200:2560)||atlas.naturalHeight!==(full?4000:1920))return
      crop.style.backgroundImage='url("'+atlas.src+'")'
      reference.hidden=false
     }
     if(item.url.startsWith('Models/'))atlas.src='thumbs/'+item.id.slice(0,-4)+'_Reference.png'
     else if(item.referenceFile)atlas.src=item.pic
    }
   }
   for(const b of all('[data-layer=bodice],[data-layer=frill],[data-layer=dress]'))b.hidden=!hasDress
   el('[data-layer=train]').hidden=!parts.some(p=>p.skirt)
   el('[data-layer=ribbons]').hidden=!parts.some(p=>p.bow)
   el('[data-layer=apron]').hidden=!parts.some(p=>p.apron)
   el('[data-layer=details]').hidden=parts.filter(p=>p.detail).length!==3
   const footwear=parts.filter(p=>p.shoe).length===2
   for(const b of all('[data-layer=feet],[data-layer=shoes]'))b.hidden=!footwear
   const hasLegs=parts.filter(p=>p.stocking).length===2
   for(const b of all('[data-layer=legs],[data-layer=stockings]'))b.hidden=!hasLegs
   const hasInner=parts.some(p=>p.inner)&&parts.some(p=>!p.inner)
   el('[data-layer="all"]').parentElement.hidden=!hasInner
   light.disabled=false
   for(const b of all('button'))b.disabled=false
   canvas.hidden=false;msg.textContent=''
   reset()
   view.dataset.ready='true'
  }catch(err){
   if(request!==task)return
   if(candidate&&candidate!==root)release(candidate)
   if(keep&&!swapped){
    request=null;waiting=null
    msg.textContent='更新されたファイルがまだ未完成のため、前の表示を残しています。書き出しが終わると次の更新時に再読み込みします。'
    console.warn('Assembly',err.message)
    return
   }
   clear()
   el('.buildTitle b').textContent=item.build.label
   msg.textContent='読み込めませんでした。一覧からもう一度選んでください。'
   console.warn('Assembly',err.message)
  }
 }
 function sync(rows,active){
  heading.textContent=active?'組み立て':previousTitle
  comparison.hidden=active
  view.hidden=!active
  if(!active)return
  entries=rows
  const chosen=rows.find(a=>a.id===selectedId)||rows[0]
  if(chosen&&chosen.id===waiting?.id&&chosen.fileVersion===waiting.fileVersion){waiting=chosen;return}
  if(chosen?.id!==current?.id||chosen?.fileVersion!==current?.fileVersion||!chosen)load(chosen)
  else{current=chosen;resize()}
 }
 function select(item){
  selectedId=item.id
  refresh()
 }
 inspect.onclick=()=>{isolated=!isolated;showParts()}
 for(const b of all('[data-layer]'))b.onclick=()=>{isolated=false;layer=b.dataset.layer;showParts()}
 for(const b of all('[data-mode]'))b.onclick=()=>shade(Number(b.dataset.mode))
 for(const b of all('[data-yaw]'))b.onclick=()=>direction(Number(b.dataset.yaw))
 light.oninput=paint
 reference.onclick=()=>{
  compareDress(!split)
  if(full){if(!fullFrame(layer))layer='all'}
  else if(!['bodice','frill','apron','ribbons','train','dress'].includes(layer))layer='bodice'
  showParts()
 }
 stance.onchange=()=>{pose(stance.value);showParts()}
 relaxed.onclick=()=>{
  relax(!lowered)
  if(!['all','bodice','frill','apron','ribbons','train','dress'].includes(layer))layer='bodice'
  showParts()
 }
 el('[data-action=bones]').onclick=()=>{
  if(!overlay)return
  if(!(full&&fullFrame(layer)&&layer!=='dress')&&!['all','bodice','frill','apron','ribbons','train','legs','details','feet'].includes(layer)){layer=layer==='shoes'?'feet':'all';showParts()}
  overlay.visible=!overlay.visible
  pressed(el('[data-action=bones]'),overlay.visible);paint()
 }
 el('[data-action="reset"]').onclick=reset
 el('[data-action="compare"]').onclick=()=>{
  if(current&&entries.includes(current))openInComparison(current)
 }
 return {sync,select,chosen:item=>item===current}
}
