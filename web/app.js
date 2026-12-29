import * as T from 'three'
import {pref,host,api,onLibraryChange,setupProjects,importFile,persistent,switching,lite,switchQuality} from './project.js'
import {organizer} from './groups.js'
import {setupReview} from './review.js'
import {setupVision} from './vision.js'
import {OrbitControls} from 'three/addons/controls/OrbitControls.js'
import {hasToon,toonLights,normalView,hasNormalMap} from './mtoon.js'
import {modelParser} from './loaders.js'
import {ownedImages,PREVIEW_SIDE,materialTextures,reuseGeometry,reuseTextures} from './textures.js'
import {exactBounds} from './bounds.js'
const $=s=>document.querySelector(s),icons=()=>lucide.createIcons(),icon=n=>'<i data-lucide="'+n+'"></i>',esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const types={texture:'テクスチャ',rig_model:'リグ',multiview_to_model:'四面図',uv_unwrap:'UV展開',import_model:'インポート',segment_model:'分割',local:'ローカル'}
let items=[],files=[],visibleItems=[],active=0,filter='all',linked=true,spin=false,solo=false,copying=false,timeout
const groups=organizer({$,refresh:list,toast,pref})
// Visibility is a per-user choice. Hidden entries stay in the library so
// existing comparisons, parent links and adoption records remain intact.
// Malformed preferences fall back per key without rewriting the stored value.
function stored(key,valid,fallback){
 try{
  const value=JSON.parse(localStorage[pref(key)]??'null')
  return value!==null&&valid(value)?value:fallback
 }catch{return fallback}
}
const strings=v=>Array.isArray(v)&&v.every(x=>typeof x==='string')
let hiddenIds=new Set(stored('astraHiddenModels',strings,[]))
const listed=a=>!hiddenIds.has(a.id)
const storedModel=a=>a.type==='local'&&a.url&&!a.file
const thumbnail=a=>a.picVersion?a.pic+'?v='+a.picVersion:a.pic
let lastScope='all',beforeHidden='all'
function setHidden(rows,hide){
 const next=new Set(hiddenIds)
 for(const {id} of rows)hide?next.add(id):next.delete(id)
 try{localStorage[pref('astraHiddenModels')]=JSON.stringify([...next])}
 catch{return toast('非表示の設定を保存できませんでした')}
 hiddenIds=next
 list()
 toast(rows.length+(hide?' 件を非表示にしました。「非表示」から戻せます':' 件を一覧に戻しました'))
}
$('#hideRows').onclick=()=>setHidden(groups.selected(),filter!=='hidden')
$('#hiddenModels').onclick=()=>{
 if(filter==='hidden')return setScope(beforeHidden)
 beforeHidden=filter
 setScope('hidden')
}
$('#localModels').onclick=()=>{
 setScope(filter==='local'?lastScope:'local')
 document.body.classList.remove('hide')
}
let repairing=false
const fav=new Set(stored('favs',strings,[])),names=stored('names',v=>typeof v==='object'&&!Array.isArray(v)&&Object.values(v).every(x=>typeof x==='string'),{})
const title=a=>names[a.id]||a.name.replace(/^(head|body)-candidate-(\d+)-.+/,(s,k,n)=>(k=='head'?'頭部':'体')+' 候補 '+n)
function toast(s){clearTimeout(timeout);$('#toast').textContent=s;$('#toast').hidden=false;timeout=setTimeout(()=>$('#toast').hidden=true,4000)}
let reviewRequest=0
function loadedPanel(p){return !!p.a&&!p.busy&&!!p.ready&&p.ready.id===p.a.id&&p.ready.url===p.a.url&&p.ready.fileVersion===p.a.fileVersion}
function savable(p){return loadedPanel(p)&&!p.reference&&!p.a.file&&!!p.a.url&&!!p.a.fileVersion&&items.some(a=>a.id===p.a.id&&a.url===p.a.url&&a.fileVersion===p.a.fileVersion)}
function updateControls(){
 $('#swap').disabled=panels.some(p=>!p.a)
 $('#save').disabled=lite||!panels.every(savable)
}
// The standard library keeps its temporary drawings in this window.
function customArt(a){
 if(!a)return
 return a.referenceFile?{url:thumbnail(a),name:a.referenceFile}:localArt.get(a.id)
}
const localArt=new Map()
// B can keep one model's drawing while A changes. Only the owner's id is
// saved: null pins the next drawing shown and false follows A.
let pinned
function readPin(){
 if(pinned!==undefined)return pinned
 try{return JSON.parse(sessionStorage.getItem(pref('artPin')))}catch{return null}
}
function setPin(value){
 if(value===pinned)return
 pinned=value
 try{sessionStorage.setItem(pref('artPin'),JSON.stringify(value))}catch{}
}
function artOwner(model){
 const id=readPin()
 if(id===false||id===null)return model
 const owner=[...files,...items].find(a=>a.id===id)
 return customArt(owner)?owner:model
}
// A new drawing takes over the pin only while its model is still in A.
function repin(model){
 if(readPin()!==false&&panels[0].a?.id===model.id)setPin(model.id)
}
function clearPanel(p){
 p.supersede()
 p.unload()
 p.a=null
 p.digest=p.ready=null
 p.busy=p.missing=false
 p.reference=false
 p.el.querySelector('b').textContent=p.el.querySelector('b').title=''
 p.el.querySelector('small').textContent=p.stats.textContent=p.msg.textContent=''
 p.el.querySelector('.modes').hidden=p.r.domElement.hidden=true
}
// A previously loaded file was removed or renamed. Drop its scene and
// readiness but keep the id, so the same model reloads when it comes back.
function missingModel(p,a){
 p.supersede()
 p.unload()
 if(a)p.a=a
 p.digest=p.ready=null
 p.busy=false;p.missing=true
 p.reference=false
 p.heading()
 p.el.querySelector('.modes').hidden=p.r.domElement.hidden=true
 p.stats.textContent=''
 p.msg.textContent='3Dファイルが見つかりません。同じファイルを戻すと自動で読み込み直します'
 if(!p.i&&!repairing&&panels[1].a?.id===p.a.id)clearPanel(panels[1])
 list()
}
function selectModel(a){
 if(repairing||solo)return panels[active].load(a)
 return compareSource(a)
}
async function compareSource(model){
 const [a,b]=panels
 repairing=false
 ++reviewRequest
 pick(0)
 if(!model||!b.reference)clearPanel(b)
 layout(false)
 if(!linked)$('#link').click()
 if(spin)$('#spin').click()
 if(!model)return
 if(!model.file)localStorage[pref('panel0')]=model.id
 const request=reviewRequest
 const current=a.a?.id===model.id&&a.a.url===model.url&&a.a.fileVersion===model.fileVersion&&!a.reference
 let loading=null
 if(!current||!a.root){
  if(current&&a.busy&&a.loadToken===a.token)loading=a.loading
  else{loading=a.load(model);a.loading=loading;a.loadToken=a.token}
 }
 displayLocalArt(model)
 await loading
 if(request!==reviewRequest||repairing||solo||a.a?.id!==model.id||!a.root)return
 b.digest=a.digest
 angle(0)
}
const liteBlocked='軽量プレビューでは使えません。通常品質に戻してください'
let savingAdoption=false
const resolvedDigests=new WeakMap()
function adoptionChanged(a){
 if(!a?.adopted||!a.url||typeof a.adoptedSha256!=='string'||!/^[0-9a-f]{64}$/.test(a.adoptedSha256))return false
 return panels.some(p=>{
  if(p.reference||!p.digest||!loadedPanel(p)||p.a.file||p.a.id!==a.id||p.a.url!==a.url||p.a.fileVersion!==a.fileVersion)return false
  const hex=resolvedDigests.get(p.digest)
  return typeof hex==='string'&&hex!==a.adoptedSha256
 })
}
function watchDigest(p,digest){
 if(!digest)return
 Promise.resolve(digest).then(hex=>{
  if(typeof hex!=='string'||!/^[0-9a-f]{64}$/.test(hex))return
  resolvedDigests.set(digest,hex)
  const item=p.digest===digest&&loadedPanel(p)&&items.find(x=>x.id===p.a.id)
  if(item&&adoptionChanged(item))list()
 },()=>{})
}
function adoptButton(a){
 const btn=document.createElement('button')
 const changed=adoptionChanged(a)
 btn.className='adopt'+(a.adopted?' chosen':'')+(changed?' changed':'')
 btn.textContent=changed?'⚠ 採用後に変更':a.adopted?'✓ 採用済み':'採用'
 btn.title=changed?title(a)+' の現在のファイルは採用時の内容（SHA-256）と異なります。押すと採用の解除を確認します':title(a)+(a.adopted?' の採用を解除':' を採用')
 if(changed)btn.setAttribute('aria-label','採用後に変更：'+title(a)+' の現在のファイルは採用時の内容と異なります。押すと採用の解除を確認します')
 btn.setAttribute('aria-pressed',String(!!a.adopted))
 btn.disabled=savingAdoption||lite
 if(lite)btn.title=liteBlocked
 btn.onclick=e=>{e.stopPropagation();choosePart(a)}
 return btn
}
function choosePart(a){
 if(savingAdoption||lite)return
 const previous=items.find(x=>x.adopted&&x.slot===a.slot)
 const remove=previous?.id===a.id
 const save=async()=>{
  if(savingAdoption)return
  const req={id:a.id,title:title(a),expected:previous?.id??null,action:remove?'remove':'adopt'}
  const shown=remove?null:panels.find(p=>!p.reference&&p.a?.id===a.id)
  const token=shown?.token,digest=shown?.digest
  if(!remove){
   req.fileVersion=a.fileVersion
   if(!a.url||a.file||!a.fileVersion)return toast('ファイルを確認できません。最新の一覧を確認してください')
   if(shown&&(shown.a.file||!loadedPanel(shown)||shown.a.url!==a.url||shown.a.fileVersion!==a.fileVersion))return toast('表示中のモデルの読み込みが完了し、最新の状態になってから採用してください')
  }
  savingAdoption=true
  try{
   if(shown){
    const hex=await Promise.resolve(digest).catch(()=>null)
    if(typeof hex!=='string'||!/^[0-9a-f]{64}$/.test(hex)||shown.token!==token||shown.a?.id!==a.id||shown.a.fileVersion!==req.fileVersion)return toast('モデルの内容を確認できませんでした。読み込み直してから採用してください')
    req.sha256=hex
   }
   const ok=await api('adopt',req)
   await library()
   toast(ok===true?(remove?title(a)+' の採用を解除しました':title(a)+' を採用しました'):'保存できませんでした。最新の一覧を確認してください')
  }catch{toast('採用状態を確認できません。アプリを開き直してください')}
  finally{savingAdoption=false;list()}
 }
 if(!previous)return save()
 const dlg=$('#adoptDialog')
 const changed=remove&&adoptionChanged(a)
 $('#adoptTitle').textContent=changed?'採用時と内容が異なるモデルの採用を解除しますか？':remove?'採用を解除しますか？':'採用する候補を変更しますか？'
 $('#adoptText').textContent=(changed?'「'+title(a)+'」の現在のファイルは採用時の内容（SHA-256）と異なります。解除すると採用時の記録は完全に削除され、元に戻せません。通常の状態に戻したい場合は、解除せずに「キャンセル」を押し、採用時のファイルに戻してください。採用し直さなくても採用済みの状態に戻ります。':remove?'「'+title(a)+'」を採用済み一覧から外します。':'「'+title(previous)+'」から「'+title(a)+'」に切り替えます。')+'モデルのファイルは残ります。'
 $('#adoptConfirm').textContent=remove?'採用を解除':'切り替える'
 $('#adoptCancel').onclick=()=>dlg.close()
 $('#adoptConfirm').onclick=()=>{dlg.close();save()}
 dlg.showModal()
}
function list(){
 const hidden=filter==='hidden',all=[...files,...items]
 $('#hiddenModels').setAttribute('aria-pressed',String(hidden))
 $('#hiddenCount').textContent=all.filter(a=>!listed(a)).length
 $('#hideRows').textContent=hidden?'一覧に戻す':'非表示にする'
 $('#localModels').setAttribute('aria-pressed',String(filter==='local'))
 $('#adoptCount').textContent=items.filter(x=>listed(x)&&x.adopted).length
 for(const p of panels){
  const heading=p.el.querySelector('.heading')
  if(p.i===1&&!repairing){
   artButton.hidden=!panels[0].a||panels[0].missing
   const foreign=p.reference&&p.artId!==panels[0].a?.id,locked=readPin()!==false
   artButton.textContent=foreign?'A用の画像を選択':p.reference?'設定画を変更':'設定画を開く'
   artButton.title=foreign?'別の画像を選んでAに関連付け、固定もその画像に切り替えます。固定中の画像はコピーしません':artTitle
   restoreArt.hidden=foreign||!customArt(panels[0].a)
   pinButton.hidden=!p.reference
   pinButton.textContent=locked?'固定中':'固定'
   pinButton.title=locked?'Aを切り替えてもこの設定画を表示します。押すと固定を外し、モデルごとの設定画に戻します':'Aを切り替えてもこの設定画を表示し続けます'
   pinButton.setAttribute('aria-pressed',String(locked))
   p.r.domElement.hidden=true
   heading.querySelector('b').textContent=p.reference?'設定画　'+p.stage.querySelector('img')?.alt:'設定画'
   p.msg.textContent=p.reference?'':panels[0].a?'このモデルには設定画がありません':'Aに合わせて設定画を表示します'
  }else if(!p.a){
   heading.querySelector('b').textContent=p.i?'修正後のモデル':'3Dモデル'
   p.msg.textContent=hidden?'一覧の目のボタンでモデルを戻せます':
    all.length&&!all.some(listed)?'すべて非表示です。「非表示」から戻せます':'ライブラリからモデルを選んでください'
   if(persistent&&!all.length&&!p.i){
    const intro=document.createElement('div')
    intro.className='emptyWork'
    intro.innerHTML=icon('box')+'<b>最初のモデルを追加</b><small>GLB・FBX・VRM をここにドロップするか、<br>ファイルを選んで Models にコピーします。</small><button class="workPrimary">'+icon('folder-open')+'ファイルを選ぶ</button>'
    intro.querySelector('button').onclick=()=>$('#open').click()
    p.msg.replaceChildren(intro)
   }
   p.el.querySelector('.modes').hidden=true
   p.r.domElement.hidden=true
  }
  for(const b of heading.querySelectorAll('button:not(.letter,.adopt,#openArt,#restoreArt)'))b.disabled=!p.a
  heading.querySelector('.adopt')?.remove()
  const item=p.a&&!p.a.file&&items.find(x=>x.id===p.a.id)
  if(!p.reference&&item?.url)heading.querySelector('.push').after(adoptButton(item))
 }
 updateControls()
 const q=$('#search').value.trim().toLowerCase()
 const scope=all.filter(a=>hidden?!listed(a):listed(a)&&(filter==='local'?storedModel(a):filter=='adopted'?a.adopted:filter=='3d'?a.url:filter=='fav'?fav.has(a.id):true))
 if(filter==='local')scope.sort((a,b)=>parseInt(b.fileVersion||'0',16)-parseInt(a.fileVersion||'0',16))
 groups.options(scope)
 const rows=scope.filter(a=>groups.visible(a)&&[title(a),a.name,groups.category(a),a.id,a.type,types[a.type],a.version].join(' ').toLowerCase().includes(q))
 visibleItems=rows
 groups.show(rows)
 $('#count').textContent=rows.length+' 件'
 $('#list').replaceChildren()
 for(const a of rows){
 const row=document.createElement('div'),letters=panels.filter(p=>p.a?.id==a.id&&!p.el.hidden&&!p.reference).map(p=>p.letter)
 row.className='item '+(letters[0]||'');row.tabIndex=0;row.role='button';row.title=title(a)+'\n'+a.id+'\n'+(a.version||'')
 row.innerHTML=(a.pic?'<img loading="lazy" src="'+esc(thumbnail(a))+'" alt="">':'<div class="thumb">'+icon(a.url?'box':'image-off')+'</div>')+'<div><b>'+esc(title(a))+'</b><div class="modelActions"><small>'+esc(types[a.type]||a.type)+' · '+(a.url?a.ext:a.pic?'画像':'情報のみ')+'</small></div></div><button title="お気に入り" class="'+(fav.has(a.id)?'fav':'')+'">'+icon('star')+'</button>'+(letters.length?'<span class="tag">'+letters.join('/')+'</span>':'')
 row.onclick=()=>{
  selectModel(a)
  if(innerWidth<=920)document.body.classList.add('hide')
 }
 row.onkeydown=e=>{if(e.key=='Enter'&&e.target==row)row.click()}
 row.querySelector('button').onclick=e=>{e.stopPropagation();fav.has(a.id)?fav.delete(a.id):fav.add(a.id);localStorage[pref('favs')]=JSON.stringify([...fav]);list()}
 const star=row.querySelector('button'),tools=document.createElement('span'),eye=document.createElement('button')
 star.setAttribute('aria-label','お気に入り')
 tools.className='rowTools'
 eye.className='visibility'
 eye.title=hidden?'一覧に戻す':'一覧から非表示にする'
 eye.setAttribute('aria-label',title(a)+'を'+eye.title)
 eye.innerHTML=icon(hidden?'eye':'eye-off')
 eye.onclick=e=>{e.stopPropagation();setHidden([a],!hidden)}
 star.replaceWith(tools);tools.append(star,eye)
 groups.decorate(row,a)
 const actions=row.querySelector('.modelActions'),small=actions.querySelector('small')
 if(a.missing)small.textContent='ファイル未取得'
 if((a.url&&!a.file||a.adopted)&&$('#bulk').hidden){
  actions.append(adoptButton(a))
  if(a.adopted)row.classList.add('selectedPart')
 }
 $('#list').append(row)
 }
 if(persistent&&!all.length)$('#list').innerHTML='<div class="empty">この作業にはまだモデルがありません。</div>'
 else if(!rows.length)$('#list').innerHTML='<div class="empty">'+(hidden&&!scope.length?'非表示にした項目はありません。':filter==='local'&&!scope.length?'Models フォルダに GLB・FBX・VRM を保存すると、ここに表示されます。':filter==='adopted'&&!scope.length?'採用したモデルはまだありません。一覧で「採用」を押すと、ここに表示されます。':'該当するモデルがありません')+'</div>'
 icons()
}
function pick(i){if(!repairing)i=0;active=i;panels.forEach((p,j)=>p.el.classList.toggle('active',i==j));if(spin)requestRender()}
function mirror(p){
 if(!linked||solo||copying)return
 copying=true
 const b=panels[1-p.i]
 b.cam.position.copy(p.cam.position);b.cam.up.copy(p.cam.up);b.orbit.target.copy(p.orbit.target);b.cam.zoom=p.cam.zoom;b.cam.updateProjectionMatrix();b.orbit.update()
 copying=false
}
const modes=[['palette','質感'],['box','形状'],['waypoints','ワイヤー'],['bone','骨格'],['image','法線'],['sun','凹凸']]
// Frees a model that is no longer shown. `images` holds the bitmaps that only
// this load decoded, including those no material ended up using.
function release(o,images){
 const all=new Set()
 o?.traverse(m=>{m.geometry?.dispose();m.skeleton?.dispose();if(m.isInstancedMesh)m.dispose();if(m.material)for(const mat of [m.userData.original||m.material].flat())all.add(mat)})
 const textures=new Set()
 all.forEach(mat=>{
  for(const t of materialTextures(mat))textures.add(t)
  mat.dispose()
 })
 textures.forEach(t=>t.dispose())
 images?.dispose()
}
// Frames are drawn on demand: setting `dirty` on a panel requests one, and
// auto rotation keeps requesting them while it runs.
const SPIN_INTERVAL=1000/(lite?30:60),SPIN_MAX_STEP=250
let frame=0,spinLast=null,spinDue=0
function requestRender(){frame||=requestAnimationFrame(render)}
class Panel{
 #dirty=false
 get dirty(){return this.#dirty}
 set dirty(value){this.#dirty=value;if(value)requestRender()}
 constructor(i){
 this.i=i;this.letter='AB'[i]
 const el=this.el=document.createElement('section');el.className=this.letter;$('#views').append(el)
 el.innerHTML='<div class="heading"><button class="letter" title="ここに表示">'+this.letter+'</button><b></b><small></small><div class="push"></div><button title="モデルIDをコピー">'+icon('copy')+'</button><button title="表示名を変更">'+icon('pencil')+'</button><button title="このモデルだけ90度回転">'+icon('rotate-cw')+'</button></div><div class="stage"><div class="msg"></div></div><div class="modes">'+modes.map(([n,t])=>'<button>'+icon(n)+t+'</button>').join('')+'</div><div class="stats"></div>'
 const find=s=>el.querySelector(s)
 this.stage=find('.stage');this.msg=find('.msg');this.stats=find('.stats')
 el.onpointerdown=()=>pick(i)
 const buttons=el.querySelectorAll('.heading button')
 buttons[0].onclick=()=>{pick(i);document.body.classList.remove('hide')}
 buttons[1].onclick=async()=>{await navigator.clipboard.writeText(this.a.id);toast('ID をコピーしました')}
 buttons[2].onclick=()=>{let s=prompt('表示名',title(this.a));if(s?.trim()){names[this.a.id]=s.trim();localStorage[pref('names')]=JSON.stringify(names);for(let p of panels)if(p.a)p.heading();list()}}
 this.buttons=el.querySelectorAll('.modes button');this.buttons.forEach((b,j)=>b.onclick=()=>this.mode(j))
 buttons[3].onclick=()=>{if(!this.root)return;let q=new T.Quaternion().setFromAxisAngle(new T.Vector3(0,1,0),Math.PI/2);this.root.position.applyQuaternion(q);this.root.quaternion.premultiply(q);this.dirty=true}
 const r=this.r=new T.WebGLRenderer({antialias:true,alpha:true,preserveDrawingBuffer:true,powerPreference:'high-performance'})
 r.setPixelRatio(Math.min(2,devicePixelRatio));this.stage.append(r.domElement)
 r.domElement.addEventListener('webglcontextrestored',()=>this.dirty=true)
 if(lite){this.tag=document.createElement('div');this.tag.className='previewTag';this.tag.hidden=true;this.stage.append(this.tag)}
 this.scene=new T.Scene();this.cam=new T.OrthographicCamera(-1,1,1,-1,.01,100);this.cam.position.z=5
 const key=new T.DirectionalLight(0xfff7f0,1.85),rim=new T.DirectionalLight(0xdbe5ff,1.7)
 key.position.set(4,6,4);rim.position.set(-4,2,-3);const fill=new T.DirectionalLight(0xfffaff,.68);fill.position.set(-1,0,4);this.scene.add(new T.HemisphereLight(0xffffff,0xb3b5d3,1.8),key,rim,fill)
 this.normalLights=this.scene.children.filter(o=>o.isLight)
 this.toonRig=toonLights();this.toonRig.visible=false;this.scene.add(this.toonRig)
 this.orbit=new OrbitControls(this.cam,r.domElement);this.orbit.minZoom=.2;this.orbit.maxZoom=30
 this.stage.addEventListener('wheel',()=>pick(i),{passive:true})
 this.orbit.addEventListener('change',()=>{this.dirty=true;mirror(this)})
 this.clay=new T.MeshStandardMaterial({color:0xc2c7db,roughness:.75,side:T.DoubleSide})
 this.wire=new T.MeshBasicMaterial({color:0x394568,wireframe:true})
 this.ghost=new T.MeshBasicMaterial({color:0x7481a6,transparent:true,opacity:.14,depthWrite:false})
 new ResizeObserver(()=>this.size()).observe(this.stage)
 }
 size(){
 const w=this.stage.clientWidth,h=this.stage.clientHeight;if(!w||!h)return
 const ratio=Math.min(2,devicePixelRatio)
 const canvas=this.r.domElement
 if(canvas.width!==Math.floor(w*ratio)||canvas.height!==Math.floor(h*ratio)||this.r.getPixelRatio()!==ratio)
  this.r.setDrawingBufferSize(w,h,ratio)
 const k=1.14/Math.min(w,h)
 Object.assign(this.cam,{left:-w*k,right:w*k,top:h*k,bottom:-h*k});this.cam.updateProjectionMatrix();this.dirty=true
 }
 heading(){
 const name=this.el.querySelector('b')
 name.title=name.textContent=title(this.a)
 this.el.querySelector('small').textContent=this.reference?'PNG':this.a.ext||(this.a.pic?'画像':'情報のみ')
 }
 mode(j){
 if(!this.root)return
 if(j==3&&!this.bones){toast('このモデルにはボーンがありません');return}
 if(j>3&&!this.normalMaps){toast('このモデルには法線マップがありません');return}
 this.current=j
 this.toonRig.visible=this.useMToon&&j===0
 this.normalLights.forEach(light=>light.visible=!this.toonRig.visible)
 this.buttons.forEach((b,k)=>b.classList.toggle('on',k==j))
 this.root.traverse(m=>{
  if(m.isMesh)m.material=j>3?this.normalView(m.userData.original,j>4?'relief':'normal'):[m.userData.original,this.clay,this.wire,this.ghost][j]
 })
 if(this.helper)this.helper.visible=j==3
 this.dirty=true
 }
 normalView(source,kind){
 if(Array.isArray(source))return source.map(mat=>this.normalView(mat,kind))
 // Outline shells would cover the surface, so they are drawn as nothing.
 const key=source.isOutline?'hidden':kind+source.uuid
 this.normalViews??=new Map()
 if(!this.normalViews.has(key))this.normalViews.set(key,key==='hidden'?new T.MeshBasicMaterial({visible:false}):normalView(source,kind))
 return this.normalViews.get(key)
 }
 // Makes any running load stale and stops its network read.
 supersede(){
 this.network?.abort();this.network=null
 return this.token=Symbol()
 }
 unload(){
 if(this.root){this.scene.remove(this.root);release(this.root,this.images);this.root=this.images=null}
 if(this.tag)this.tag.hidden=true
 if(this.helper){this.scene.remove(this.helper);this.helper.dispose();this.helper=null}
 this.vrm?.dispose();this.vrm=null
 for(const mat of this.normalViews?.values()||[])mat.dispose()
 this.normalViews=null
 this.stage.querySelector('img')?.remove()
 delete this.el.dataset.partialUpdate
 }
 async load(a,updating=false){
 if(!a||this.i&&!repairing)return
 localStorage.removeItem(pref('astraBlank'))
 const token=this.supersede()
 this.busy=true
 if(!updating){
 this.ready=null
 this.missing=false
 this.reference=false
 this.a=a;this.heading();list();if(!a.file)localStorage[pref('panel'+this.i)]=a.id
 this.unload();this.digest=null;this.el.querySelector('.modes').hidden=true
 this.r.domElement.hidden=true;this.stats.textContent='';this.msg.textContent='読み込み中…'
 }
 const preview=reason=>{
 this.busy=false
 this.msg.textContent=''
 if(a.pic){let img=new Image();img.src=thumbnail(a);this.stage.append(img)}
 else this.msg.textContent='プレビューはありません'
 this.stats.textContent=reason
 }
 if(!a.url)return preview(a.pic?'プレビュー画像のみ · 3D表示には書き出しが必要です':'モデル情報のみ · 3Dファイル未取得')
 // Only GLB files of the library are refreshed live and need image digests.
 const network=this.network=new AbortController(),images=ownedImages(a.ext==='GLB'&&!a.file)
 let made=null,shown=false
 try{
 const manager=new T.LoadingManager()
 manager.setURLModifier(u=>{
  if(u.startsWith('blob:'))images.addUrl(u)
  return u.startsWith('blob:')||u.startsWith('data:')||u.startsWith('/node_modules/')||u===a.url?u:''
 })
 manager.onLoad=()=>this.dirty=true
 const read=async()=>{
  const bytes=a.file?await a.file.arrayBuffer():await fetch(a.url,{cache:'no-store',signal:network.signal}).then(r=>{if(!r.ok)throw Error('file');return r.arrayBuffer()})
  if(token!=this.token)return {}
  if(updating&&bytes.byteLength!==a.size)throw Error('書き込み中')
  const digest=crypto.subtle?.digest('SHA-256',bytes).then(buffer=>Array.from(new Uint8Array(buffer),b=>b.toString(16).padStart(2,'0')).join('')).catch(()=>null)
  return {bytes,digest}
 }
 // The loader modules are fetched while the file is being read.
 const [{bytes,digest},parse]=await Promise.all([read(),modelParser(a.ext,manager,images,lite)])
 if(token!=this.token)return
 const o=made=await parse(bytes),avatar=parse.avatar
 if(token!=this.token){release(o,images);return}
 // Only a live GLB refresh can carry over what is already on the GPU.
 const live=updating&&a.ext==='GLB'&&this.a?.ext==='GLB'&&!!this.root&&!!this.images
 const digests=live?await Promise.all([this.images.digests(),images.digests()]):null
 if(token!=this.token){release(o,images);return}
 const group=new T.Group();group.add(o);if(a.ext=="FBX"&&a.type!="local")group.rotation.y=-Math.PI/2;group.updateMatrixWorld(true)
 let useMToon=false
 let faces=0,bones=0,textures=new Set(),normals=new Set()
 o.traverse(m=>{
 if(m.isBone)bones++
 if(!m.isMesh)return
 let g=m.geometry;faces+=(g.index||g.attributes.position).count/3
 if(!g.attributes.normal)g.computeVertexNormals()
 m.userData.original=m.material
 for(let mat of [m.material].flat()){
  if(mat.map)textures.add(mat.map.source||mat.map)
  if(hasNormalMap(mat))normals.add(mat.normalMap.source)
  if(hasToon(mat)){
   useMToon=true
   // The MToon outline uses the reverse side of the original surface.
   for(const map of [mat.map,mat.shadeMultiplyTexture,mat.shadingShiftTexture])if(map)map.anisotropy=4
   }else mat.side=T.DoubleSide
 }
 })
 const box=exactBounds(group),extent=Math.max(...box.getSize(new T.Vector3()).toArray())
 if(!faces||!Number.isFinite(extent)||!extent)throw Error('empty')
 group.scale.setScalar(2/extent);group.position.copy(box.getCenter(new T.Vector3())).multiplyScalar(-2/extent)
 // A writer can briefly leave the new file incomplete. Keep the previous
 // scene and controls intact until parsing and validation have succeeded.
 const previousMode=updating&&this.root?this.current:null
 if(updating){
  if(this.root){
   const delta=this.root.quaternion.clone().multiply(group.quaternion.clone().invert())
   group.position.applyQuaternion(delta);group.quaternion.copy(this.root.quaternion)
  }
  const partial=live?{...reuseGeometry(this.root,group),textures:reuseTextures(this.root,group,this.images,images,digests,this.r)}:null
  this.unload()
  if(partial)this.el.dataset.partialUpdate=JSON.stringify(partial)
  this.a=a;this.reference=false
  this.heading()
 }
 this.useMToon=useMToon;this.digest=digest;watchDigest(this,digest)
 this.root=group;this.images=images;shown=true
 this.scene.add(group);group.updateMatrixWorld(true)
 if(avatar)this.vrm=avatar.control(this)
 if(this.tag){
  this.tag.textContent='軽量プレビュー｜'+(images.reduced?'画像 '+images.reduced+' 枚を長辺 '+PREVIEW_SIDE+' px に縮小':'縮小した画像はありません')
  this.tag.hidden=false
 }
 this.bones=bones;this.normalMaps=normals.size
 this.buttons.forEach((b,k)=>{if(k>3)b.hidden=!normals.size})
 if(bones){this.helper=new T.SkeletonHelper(group);this.helper.material.depthTest=false;this.helper.renderOrder=10;this.scene.add(this.helper)}
 const size=a.size<1048576?['KB',(a.size/1024).toFixed(1)]:['MB',(a.size/1048576).toFixed(1)]
 this.stats.innerHTML=[['三角形',Math.round(faces).toLocaleString()],['カラー画像',textures.size],['ボーン',bones],size].map(([k,n])=>'<span><b>'+n+'</b>'+k+'</span>').join('')
 if(avatar){
  const summary=document.createElement('div')
  summary.className='polygonSummary'
  summary.textContent=this.vrm.rows.join('　｜　作者 ')
  this.stats.append(summary)
 }
 this.msg.textContent='';this.el.querySelector('.modes').hidden=false;this.r.domElement.hidden=false;this.size()
 this.mode(previousMode!=null&&(previousMode!==3||bones)&&(previousMode<4||normals.size)?previousMode:textures.size?0:1)
 const restored=this.missing;this.busy=this.missing=false;this.ready=a;if(!updating)list()
 if(updating){
  if(!repairing&&!solo&&!this.i&&panels[1].reference){
   const b=panels[1]
   b.a=a;b.digest=digest
  }else if(restored&&!repairing&&!solo&&!this.i&&!panels[1].a){
   displayLocalArt(a);panels[1].digest=digest
  }
  list()
 }
 }catch(e){
  network.abort()
  if(!shown)release(made,images)
  if(token!==this.token)return
  this.busy=false
  if(updating)throw e
  console.warn(e.message);preview('3D読込失敗 · 単体のGLB・FBX・VRMをお試しください')
 }
 }
}
const panels=[new Panel(0),new Panel(1)]
// Public inspection API. Nothing is imported or changed until a method is called.
{
 const methods=['listModels','loadModel','listParts','getCamera','setCamera','runInspectionSet','submit','getResults','cancel','compare','measureGap','checkCollision','inspect','exportReport']
 const slots=new Map([['A',0],['a',0],[0,0],['B',1],['b',1],[1,1]])
 const loadable=a=>!!a.url&&!a.missing&&['GLB','VRM','FBX'].includes(a.ext)
 const requireReady=()=>{
  if(!ready)throw Error('アプリの準備が終わっていません。少し待ってからやり直してください。')
 }
 const enterRepair=index=>{
  if(repairing)return
  ++reviewRequest
  repairing=true
  // Outside repair mode panel B only shows the reference of panel A.
  if(index===1||panels[1].reference||!panels[1].root)clearPanel(panels[1])
  pick(index)
  layout(false)
 }
 const bridge={
  listModels(){
   requireReady()
   return items.filter(loadable).map(a=>({id:a.id,name:title(a)}))
  },
  async loadModel({slot,id}={}){
   requireReady()
   if(!slots.has(slot))throw Error('読み込み先にはAまたはBを指定してください。')
   const index=slots.get(slot),panel=panels[index]
   const model=typeof id==='string'?items.find(a=>a.id===id&&loadable(a)):null
   if(!model)throw Error('指定されたIDのモデルがライブラリにありません。')
   if(panel.busy)throw Error('モデルを読み込み中です。完了してからやり直してください。')
   enterRepair(index)
   await panel.load(model)
   if(panel.a?.id!==model.id)throw Error('別のモデルが選択されたため、読み込みを中断しました。')
   if(!panel.root||panel.reference)throw Error('モデルを読み込めませんでした。')
   return {id:model.id,name:title(model)}
  }
 }
 let suite=null
 const openSuite=()=>{
  suite??=import('./inspection.js').then(module=>module.getSuite(panels,bridge)).catch(error=>{
   suite=null
   throw error
  })
  return suite
 }
 const publicApi={version:1}
 // Inspections and reports must not be made from reduced textures.
 const liteMethods=['listModels','loadModel','listParts','getCamera','setCamera','getResults','cancel']
 for(const name of methods)publicApi[name]=async(...args)=>{
  if(lite&&!liteMethods.includes(name))throw Error(liteBlocked)
  return (await openSuite())[name](...args)
 }
 Object.defineProperty(window,'PRISMD',{value:Object.freeze(publicApi),enumerable:false})
}
const artButton=document.createElement('button'),restoreArt=document.createElement('button'),pinButton=document.createElement('button')
const artFile=document.createElement('input')
artButton.id='openArt'
pinButton.id='pinArt'
const artTitle=persistent?'この作業の References に設定画をコピーします':'このモデルに手元の設定画を表示します。アプリを閉じると元に戻ります'
restoreArt.textContent=persistent?'関連付けを解除':'元に戻す'
restoreArt.title=persistent?'保存した画像を残してモデルとの関連付けを外します':'元の設定画に戻します'
restoreArt.id='restoreArt'
artFile.type='file'
artFile.accept='image/png,image/jpeg,image/webp'
artFile.hidden=true
panels[1].el.querySelector('.heading .push').after(artButton,pinButton,restoreArt,artFile)
function displayLocalArt(model){
 const b=panels[1],owner=artOwner(model),art=customArt(owner)
 if(!art){
  if(b.reference)clearPanel(b)
  return list()
 }
 if(readPin()!==false)setPin(owner.id)
 // Reuse the element while its drawing is unchanged to avoid flicker.
 let img=b.reference&&b.stage.querySelector('img')
 if(!img||img.getAttribute('src')!==art.url){
  clearPanel(b)
  img=new Image()
  img.src=art.url
  b.stage.append(img)
 }
 img.alt=art.name
 img.dataset.localName=persistent?decodeURIComponent(owner.pic):art.name
 b.a=model
 b.artId=owner.id
 b.reference=true
 b.digest=panels[0].digest
 b.stats.textContent=persistent?'設定画　｜　References に保存済み':'手元の設定画　｜　このウィンドウのみ'
 list()
}
pinButton.onclick=()=>{
 const [a,b]=panels
 if(transferring||!a.a||!b.reference||repairing||solo)return
 setPin(readPin()===false?b.artId:false)
 displayLocalArt(a.a)
}
function forgetArt(id){
 const art=localArt.get(id)
 if(art)URL.revokeObjectURL(art.url)
 localArt.delete(id)
}
artButton.onclick=()=>artFile.click()
artFile.onchange=async()=>{
 const file=artFile.files[0],model=panels[0].a,token=panels[1].token
 artFile.value=''
 if(!file||!model||repairing)return
 if(!['image/png','image/jpeg','image/webp'].includes(file.type))return toast('PNG・JPEG・WebPを選んでください')
 const img=new Image(),url=URL.createObjectURL(file)
 img.src=url
 try{await img.decode()}catch{URL.revokeObjectURL(url);return toast('画像を開けませんでした')}
 if(token!==panels[1].token||model!==panels[0].a||repairing||solo)return URL.revokeObjectURL(url)
 if(persistent){
  URL.revokeObjectURL(url)
  return changeReference(model,file)
 }
 forgetArt(model.id)
 localArt.set(model.id,{url,name:file.name})
 repin(model)
 displayLocalArt(model)
}
async function changeReference(model,file){
 if(transferring)return
 transferring=true
 artButton.disabled=restoreArt.disabled=pinButton.disabled=true
 try{
  if(file){
   await importFile(file,model.id)
   repin(model)
  }else if(await api('workspace',{action:'detach',model:model.id})!==true)throw Error('設定画を解除できませんでした')
  await library()
  toast(file?'設定画を References に保存しました':'設定画を解除しました。画像は References に残っています')
 }catch(e){toast(e.message)}
 finally{transferring=false;artButton.disabled=restoreArt.disabled=pinButton.disabled=false}
}
restoreArt.onclick=()=>{
 const model=panels[0].a
 if(!model||restoreArt.hidden)return
 if(persistent)return changeReference(model)
 forgetArt(model.id)
 compareSource(model)
}
function angle(j){
 const p=panels[active],c=p.cam
 c.position.set(...[[0,0,5],[5,0,0],[-5,0,0],[0,0,-5],[0,5,.0001]][j])
 p.orbit.target.set(0,0,0);c.zoom=1
 c.updateProjectionMatrix();p.orbit.update();p.dirty=true;mirror(p)
 $('#angles').querySelectorAll('button').forEach((b,i)=>b.classList.toggle('on',i===j))
}
$('#angles').querySelectorAll('button').forEach((b,i)=>b.onclick=()=>angle(i))
$('#reset').onclick=()=>angle(0)
$('#link').onclick=()=>{linked=!linked;$('#link').classList.toggle('on',linked);mirror(panels[active])}
$('#spin').onclick=()=>{spin=!spin;spinLast=null;$('#spin').classList.toggle('on',spin);requestRender()}
$('#swap').onclick=()=>{const [a,b]=panels.map(p=>p.a);panels[0].load(b);panels[1].load(a)}
function layout(s){
 solo=s;panels.forEach((p,i)=>p.el.hidden=s&&i!=active)
 document.body.classList.toggle('repairing',repairing)
 for(const id of ['save','swap','link'])$('#'+id).hidden=!repairing
 for(const [id,on] of [['single',solo],['double',!solo&&!repairing],['repairMode',repairing]]){
  $('#'+id).classList.toggle('on',on)
  $('#'+id).setAttribute('aria-pressed',String(on))
 }
 panels[1].el.querySelector('.letter').disabled=!repairing
 mirror(panels[active])
 list()
 requestRender()
}
$('#single').onclick=()=>{
 const chosen=panels[active].a||panels[0].a
 repairing=false
 pick(0)
 clearPanel(panels[1])
 layout(true)
 if(chosen&&(panels[0].a!==chosen||panels[0].reference))panels[0].load(chosen)
}
$('#double').onclick=()=>compareSource(panels[active].a||panels[0].a)
$('#repairMode').onclick=()=>{
 if(repairing)return
 repairing=true
 clearPanel(panels[1])
 pick(panels[0].a?1:0)
 layout(false)
 toast('A・Bの欄を選び、ライブラリからモデルを開いてください')
}
$('#search').oninput=list
function setScope(next){
 if(filter!=='hidden'&&filter!=='local')lastScope=filter
 filter=next
 groups.clear()
 $('#search').value=''
 for(const b of document.querySelectorAll('nav button')){
  const on=b.dataset.filter===filter
  b.classList.toggle('on',on)
  b.setAttribute('aria-pressed',String(on))
 }
 list()
 $('#list').scrollTop=0
}
document.querySelectorAll('nav button').forEach(b=>b.onclick=()=>setScope(b.dataset.filter))
$('#menu').onclick=()=>document.body.classList.toggle('hide')
const compact=matchMedia('(max-width:920px)')
let wideHidden=document.body.classList.contains('hide')
if(compact.matches)document.body.classList.add('hide')
compact.addEventListener('change',e=>{
 if(e.matches)wideHidden=document.body.classList.contains('hide')
 document.body.classList.toggle('hide',e.matches||wideHidden)
})
let transferring=false,selectionSaving=false
async function addModels(selected){
 if(transferring||!ready)return toast('読み込みが終わってから追加してください')
 transferring=true
 const open=$('#open'),names=[],errors=[]
 open.disabled=true
 try{
  for(const [i,file] of selected.entries()){
   open.lastChild.textContent='コピー中 '+(i+1)+' / '+selected.length
   try{names.push(await importFile(file))}
   catch(e){errors.push(file.name+'　'+e.message)}
  }
  if(names.length){
   await library()
   const added=names.map(name=>items.find(a=>a.id===name)).filter(Boolean)
   setScope('local')
   if(repairing&&added.length>1){pick(0);panels[1].load(added[1])}
   if(added.length)selectModel(added[0])
   if(innerWidth<=920)document.body.classList.add('hide')
  }
  toast(errors.length?(errors.length+'件を追加できませんでした　'+errors[0]):names.length+'件を Models に保存しました')
 }catch{toast('作業フォルダを読み込めませんでした。保存先を確認してください')}
 finally{transferring=false;open.disabled=false;open.lastChild.textContent='モデルを追加'}
}
function local(fs){
 let added=Array.from(fs).filter(f=>/\.(glb|fbx|vrm)$/i.test(f.name)).map(f=>({id:f.name+'-'+f.lastModified,file:f,name:f.name,type:'local',ext:f.name.split('.').pop().toUpperCase(),size:f.size,url:'local'}))
 if(!added.length)return toast('GLB・FBX・VRM を選んでください')
 if(persistent)return addModels(added.map(a=>a.file))
 files=[...added,...files.filter(f=>!added.some(a=>a.id===f.id))]
 if(repairing&&added.length>1){layout(false);pick(0);panels[1].load(added[1])}
 selectModel(added[0]);$('#search').value='';$('nav button').click()
}
$('#open').onclick=()=>$('#file').click()
$('#file').onchange=e=>{local(e.target.files);e.target.value=''}
window.ondragover=e=>e.preventDefault();window.ondrop=e=>{
 e.preventDefault()
 if(document.querySelector('dialog[open]')||switching||transferring||selectionSaving||savingAdoption)return toast('ダイアログを閉じ、保存や切り替えが終わってから追加してください')
 local(e.dataTransfer.files)
}
if(persistent){
 $('#open').lastChild.textContent='モデルを追加'
 $('#open').title='選んだ GLB・FBX・VRM を作業フォルダの Models にコピーします'
 $('#localModels').title='この作業の Models にあるファイルを更新順で表示'
}
onLibraryChange(()=>scheduleRefresh())
let refreshTimer,stateTimer,retry=0,reading=false,revision,ready=false
const localState=$('#localState')
function scheduleRefresh(delay=250){
 clearTimeout(refreshTimer)
 refreshTimer=setTimeout(async()=>{
  if(!ready||reading||transferring||document.querySelector('dialog[open]'))return scheduleRefresh(800)
  reading=true
  clearTimeout(stateTimer)
  localState.textContent='確認中…'
  try{
   const count=await library(true)
   retry=0
   localState.textContent=count?count+' 件更新':'自動同期'
   if(count)stateTimer=setTimeout(()=>localState.textContent='自動同期',10000)
  }catch{
   localState.textContent='再確認中'
   scheduleRefresh(Math.min(30000,1000*2**Math.min(retry++,5)))
  }finally{reading=false}
 },delay)
}
async function heartbeat(){
 try{
  const ping=await api('ping')
  if(!ping)throw Error('folder')
  const {stamp}=ping
  if(localState.textContent==='接続待ち'||revision!=null&&stamp!==revision)scheduleRefresh()
  revision=stamp
 }catch{localState.textContent='接続待ち'}
}
async function watchLocal(){
 await heartbeat()
 setTimeout(watchLocal,document.hidden?20000:2200)
}
let libraryRequest=0
async function library(auto=false){
 const request=++libraryRequest
 const next=await api('library',auto?true:null)
 if(request!==libraryRequest)return 0
 if(!Array.isArray(next))throw Error('library')
 const old=new Map(items.map(a=>[a.id,a]))
 let count=0
 next.forEach((a,i)=>{
  a.ext=a.url?.split('.').pop().toUpperCase()
  const previous=old.get(a.id)
  if(previous&&JSON.stringify(previous)===JSON.stringify(a))next[i]=previous
  else if(listed(a)&&storedModel(a)&&a.fileVersion!==previous?.fileVersion)count++
 })
 items=next
 items.sort((a,b)=>Number(!!b.url)-Number(!!a.url))
 list()
 await Promise.all(panels.map(async p=>{
  if(!p.a||p.a.file||p.i&&!repairing)return
  const a=items.find(x=>x.id===p.a.id)
  if(!a?.url&&(p.missing||p.a.url)){
   if(!p.missing)missingModel(p,a)
   else if(a&&p.a!==a){p.a=a;p.heading()}
   return
  }
  if(!a||p.a===a)return
  if(a.url&&(p.missing||a.fileVersion!==p.a.fileVersion||a.url!==p.a.url)){
   await p.load(a,true)
   if(request!==libraryRequest)return
  }
  if(p.a?.id!==a.id)return
  p.a=a;p.heading()
  if(!repairing&&panels[1].reference)panels[1].a=a
  if(!p.root&&p.stage.querySelector('img')&&a.pic)p.stage.querySelector('img').src=thumbnail(a)
 }))
 if(request!==libraryRequest)return count
 // The pinned drawing may have changed even when A did not.
 const [a]=panels
 if(a.a&&!a.missing&&!repairing&&!solo)displayLocalArt(a.a)
 else list()
 return count
}
setupReview({$,panels,title,toast,request:input=>api('review',input)})
setupVision({panels})
$('#reviewEditor').addEventListener('close',requestRender)
document.addEventListener('visibilitychange',()=>spinLast=null)
$('#save').onclick=async()=>{
 if(selectionSaving)return
 const picked=panels.map(p=>({p,a:p.a,token:p.token,digest:p.digest,ok:savable(p)}))
 if(picked.some(x=>!x.a||x.a.file))return toast('Models フォルダに保存後、「ローカル」から開いてください')
 if(picked.some(x=>!x.ok))return toast('2つの3Dモデルの読み込みが完了し、最新の状態になってから保存してください')
 selectionSaving=true
 try{
 const digests=await Promise.all(picked.map(x=>Promise.resolve(x.digest).catch(()=>null)))
 if(digests.some(d=>typeof d!=='string'||!/^[0-9a-f]{64}$/.test(d)))return toast('モデルの内容を確認できませんでした。読み込み直してから保存してください')
 if(picked.some(x=>x.p.token!==x.token||x.p.a?.id!==x.a.id||x.p.a.fileVersion!==x.a.fileVersion))return toast('表示中のモデルが変わりました。もう一度保存してください')
 const ok=await api('selection',picked.map((x,i)=>({id:x.a.id,fileVersion:x.a.fileVersion,sha256:digests[i]})))
 if(ok===true)toast('A・B を Selection.json に保存しました。')
 else{
  await library().catch(()=>0)
  toast('ファイルが更新されたか内容を確認できないため保存できませんでした。最新のモデルを読み込んでから保存してください')
 }
 }catch{toast('保存できませんでした')}
 finally{selectionSaving=false}
}
$('#exit').onclick=async()=>{
 if(transferring||selectionSaving||savingAdoption)return toast('保存・取り込みの処理中です。完了してから終了してください')
 const b=$('#exit')
 b.disabled=true
 try{await api('exit')}catch{b.disabled=false;return toast('終了できませんでした。このタブを閉じて PRISM-D を終了してください')}
 spin=false
 document.body.innerHTML='<h3>PRISM-D を終了しました。タブを閉じてください。</h3>';window.close()
}
const hasTemporaryFiles=()=>files.length||localArt.size
const canSwitch=()=>ready&&!transferring&&!selectionSaving&&!savingAdoption
const startProject=setupProjects({$,toast,hasTemporaryFiles,canSwitch})
{
 const dialog=$('#previewDialog'),busy='読み込みや保存が終わってから切り替えてください'
 if(lite){
  $('#quality').classList.add('lite')
  $('#qualityState').textContent='軽量プレビュー中'
  $('#previewToggle').textContent='通常品質に戻す'
  $('#previewTitle').textContent='通常品質に戻しますか？'
  $('#previewText').textContent='元の解像度のテクスチャで読み込み直します。CV・検証・採用・比較の保存も使えるようになります。'
  $('#previewConfirm').textContent='通常品質で開く'
  for(const id of ['visionOpen','inspectionOpen','save']){$('#'+id).disabled=true;$('#'+id).title=liteBlocked}
 }
 $('#previewToggle').onclick=()=>{
  if(!canSwitch())return toast(busy)
  $('#previewTemporary').hidden=!hasTemporaryFiles()
  dialog.showModal()
 }
 $('#previewCancel').onclick=()=>dialog.close()
 $('#previewConfirm').onclick=()=>{
  if(canSwitch())return switchQuality()
  dialog.close()
  toast(busy)
 }
}
// Turns by elapsed time, so the speed does not depend on the refresh rate.
// Long stalls are not caught up.
function turn(p,now){
 if(now<spinDue-1)return
 const step=spinLast===null?0:Math.min(now-spinLast,SPIN_MAX_STEP)
 spinLast=now
 spinDue=Math.max(spinDue+SPIN_INTERVAL,now)
 p.orbit.autoRotate=true;p.orbit.update(step/1000);p.orbit.autoRotate=false
}
function render(now){
 frame=0
 const p=panels[active],turning=spin&&p.root&&!p.el.hidden&&!$('#reviewEditor').open
 if(turning)turn(p,now)
 else spinLast=null
 for(const p of panels)if(p.vrm?.swaying&&!p.el.hidden&&!p.reference){
  // The springs move every frame; they stand still during inspections.
  p.vrm.tick(now)
  requestRender()
 }
 for(const p of panels)if(p.dirty&&!p.el.hidden&&p.root&&!p.reference){
  if(p.toonRig.visible)p.toonRig.quaternion.copy(p.cam.quaternion)
  p.r.render(p.scene,p.cam);p.dirty=false
 }
 if(turning)requestRender()
}
icons();pick(0);requestRender()
async function start(){
 if(!await startProject())return
 if(!host){
  await heartbeat()
  setTimeout(watchLocal,2200)
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)heartbeat()})
 }
 await library()
 ready=true
 const startupItems=items.filter(listed)
 layout(false)
 setScope('all')
 if(!localStorage[pref('astraBlank')]&&startupItems.length){
  const first=startupItems.find(a=>a.id===localStorage[pref('panel0')])||startupItems[0]
  await compareSource(first)
 }
}
try{await start()}catch{
 ready=true
 toast('ライブラリを開けませんでした。上部の作業フォルダから保存先を確認してください')
}
