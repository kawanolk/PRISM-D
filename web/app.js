import * as T from 'three'
import {memoryDialog} from './resources.js'
import {workbench} from './workbench.js'
import {setupModelDiff} from './model-diff.js'
import {meshDisplay} from './mesh-display.js'
import {setupTags} from './tags.js'
import {setupViewpoints,views} from './viewpoints.js'
import {setupLayout} from './layout.js'
import {setupPopouts} from './popout.js'
import {setupDesktop} from './desktop.js'
import {setupRubric} from './rubric.js'
import {reviewRequest} from './review-api.js'
import {project,pref,host,workspaceDialog,directModels,api,onLibraryChange,setupProjects,importFile,persistent,switching,lite,switchQuality} from './project.js'
import {libraryTree} from './library.js'
import {setupProposal,libraryPlan} from './proposal.js'
import {organizer} from './groups.js'
import {setupReview} from './review.js'
import {setupVision} from './vision.js'
import {OrbitControls} from 'three/addons/controls/OrbitControls.js'
import {hasToon,toonLights,normalView,hasNormalMap} from './mtoon.js'
import {modelParser} from './loaders.js'
import {ownedImages,PREVIEW_SIDE,materialTextures,reuseGeometry,reuseTextures,shareGeometry} from './textures.js'
import {exactBounds} from './bounds.js'
const $=s=>document.querySelector(s),icons=()=>lucide.createIcons(),icon=n=>'<i data-lucide="'+n+'"></i>',esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const types={texture:'テクスチャ',rig_model:'リグ',multiview_to_model:'四面図',uv_unwrap:'UV展開',import_model:'インポート',segment_model:'分割',local:'ローカル'}
let items=[],files=[],active=0,filter='all',linked=true,spin=false,copying=false,timeout
let session,difference,restoring=false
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
let byDate=false,beforeHidden='all'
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
 byDate=!byDate;list();$('#list').scrollTop=0
 document.body.classList.remove('hide')
}
const letters='ABCDEF'
const tree=libraryTree({list:$('#list'),search:$('#search'),pref,refresh:list})
$('#organizeToggle').onclick=()=>{
 const panel=$('#organize')
 panel.hidden=!panel.hidden
 $('#organizeToggle').setAttribute('aria-expanded',String(!panel.hidden))
 if(panel.hidden&&($('#group').value||$('#tagFilter').value)){$('#group').value=$('#tagFilter').value='';list()}
}
setupProposal({button:$('#proposal'),getItems:()=>items.filter(listed),isDirect:()=>directModels,toast})
const fav=new Set(stored('favs',strings,[])),names=stored('names',v=>typeof v==='object'&&!Array.isArray(v)&&Object.values(v).every(x=>typeof x==='string'),{})
const title=a=>names[a.id]||a.name.replace(/^(head|body)-candidate-(\d+)-.+/,(s,k,n)=>(k=='head'?'頭部':'体')+' 候補 '+n)
const tags=setupTags({$,api,toast,refresh:list,items:()=>[...files,...items],title})
function toast(s){clearTimeout(timeout);$('#toast').textContent=s;$('#toast').hidden=false;timeout=setTimeout(()=>$('#toast').hidden=true,4000)}
function loadedPanel(p){return !!p.a&&!p.busy&&!!p.ready&&p.ready.id===p.a.id&&p.ready.url===p.a.url&&p.ready.fileVersion===p.a.fileVersion}
function savable(p){return loadedPanel(p)&&!p.reference&&!p.a.file&&!!p.a.url&&!!p.a.fileVersion&&items.some(a=>a.id===p.a.id&&a.url===p.a.url&&a.fileVersion===p.a.fileVersion)}
function updateControls(){
 difference?.refresh()
 const shown=models.filter(p=>!p.el.hidden)
 const pair=panels.every(p=>!p.el.hidden)
 $('#swap').hidden=$('#save').hidden=!pair
 $('#link').hidden=shown.length<2
 for(const id of ['reset','spin'])$('#'+id).hidden=!shown.length
 $('#angles').hidden=!shown.length&&drawing.hidden
 for(const id of ['visionOpen','inspectionOpen']){
  const button=$('#'+id)
  button.disabled=lite||panels[0].el.hidden
  button.title=lite?liteBlocked:panels[0].el.hidden?'A を開いてから使えます':id==='visionOpen'?'OpenCV 画像比較':'A のモデルを検証'
 }
 $('#swap').disabled=panels.some(p=>!p.a||p.busy)
 $('#save').disabled=lite||!panels.every(savable)
}
// Each owner can have one drawing for each named camera position. A legacy
// single image is the front drawing only. Do not show it at another angle.
let viewpoint=views[0]
const localArt=new Map()
function customArt(a,key=viewpoint.key){
 if(!a)return
 const saved=a.references?.[key]
 if(saved)return {name:saved.name,url:saved.version?saved.url+'?v='+saved.version:saved.url}
 if(!a.references&&key==='front'&&a.referenceFile)return {url:thumbnail(a),name:a.referenceFile}
 return localArt.get(a.id)?.get(key)
}
const directionsOf=a=>new Set(views.filter(v=>customArt(a,v.key)).map(v=>v.key))
// A drawing opened before any model remains local to this tab.
const standalone={id:'@standalone',name:'一時設定画'}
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
 return directionsOf(owner).size?owner:model
}
// A new drawing takes over the pin only while its model is still in A.
function repin(model){
 if(readPin()!==false&&selectedModel(panels[0])?.id===model.id)setPin(model.id)
}
function clearPanel(p){
 p.supersede()
 p.unload()
 p.releaseRenderer()
 p.a=null
 p.digest=p.ready=null
 p.busy=p.missing=false
 p.reference=false
 p.el.querySelector('b').textContent=p.el.querySelector('b').title=''
 p.el.querySelector('small').textContent=p.stats.textContent=p.msg.textContent=''
 p.el.querySelector('.modes').hidden=p.canvas.hidden=true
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
 p.el.querySelector('.modes').hidden=p.canvas.hidden=true
 p.stats.textContent=''
 p.msg.textContent='3Dファイルが見つかりません。同じファイルを戻すと自動で読み込み直します'
 list()
}
const liteBlocked='軽量プレビューでは使えません。通常品質に戻してください'
function list(){
 const hidden=filter==='hidden',all=[...files,...items]
 $('#hiddenModels').setAttribute('aria-pressed',String(hidden))
 $('#hiddenCount').textContent=all.filter(a=>!listed(a)).length
 $('#hideRows').textContent=hidden?'一覧に戻す':'非表示にする'
 $('#localModels').setAttribute('aria-pressed',String(byDate))
 syncDrawing()
 for(const p of models){
  if(p.el.hidden)continue
  const heading=p.el.querySelector('.heading')
  if(!p.a){
   heading.querySelector('b').textContent='3Dモデル'
   p.msg.textContent=hidden?'一覧の目のボタンでモデルを戻せます':
    all.length&&!all.some(listed)?'すべて非表示です。「非表示」から戻せます':'ライブラリからモデルを選んでください'
   if(persistent&&!all.length&&!p.i){
    const intro=document.createElement('div')
    intro.className='emptyWork'
    intro.innerHTML=icon('box')+'<b>最初のモデルを追加</b><small>GLB・FBX・VRM をここにドロップするか、<br>ファイルを選んで作業フォルダにコピーします。</small><button class="workPrimary">'+icon('folder-open')+'ファイルを選ぶ</button>'
    intro.querySelector('button').onclick=()=>$('#open').click()
    p.msg.replaceChildren(intro)
   }
   p.el.querySelector('.modes').hidden=true
   p.canvas.hidden=true
  }
  heading.querySelector('.modelMenu').hidden=!p.a
 }
 updateControls()
 const q=$('#search').value.trim().normalize().toLowerCase()
 const scope=all.filter(a=>hidden?!listed(a):listed(a)&&(filter==='fav'?fav.has(a.id):filter==='3d'?!!a.url:true))
 $('#onlyModels').hidden=filter!=='3d'&&all.every(a=>!!a.url)
 if(byDate)scope.sort((a,b)=>parseInt(b.fileVersion||'0',16)-parseInt(a.fileVersion||'0',16))
 groups.options(scope);tags.options(scope)
 const rows=scope.filter(a=>groups.visible(a)&&tags.visible(a)&&(!q||tree.matches(a,q)||[title(a),a.name,groups.category(a),...(a.tags||[]),a.id,a.type,types[a.type],a.version].join(' ').normalize().toLowerCase().includes(q)))
 groups.show(rows)
 $('#count').textContent=rows.length+' 件'
 const empty=!all.length?'この作業にはまだモデルがありません。':hidden&&!scope.length?'非表示にした項目はありません。':'該当するモデルがありません'
 const shown=models.filter(p=>p.a&&!p.el.hidden)
 tree.render(rows,a=>modelRow(a,shown,hidden),empty,shown.map(p=>p.a.id))
 lucide.createIcons({root:$('#views')})
 for(const p of [...models,reference])if(p.separate)lucide.createIcons({root:p.el})
}
function modelRow(a,shown,hidden){
 const row=document.createElement('div'),assigned=shown.filter(p=>p.a?.id===a.id).map(p=>p.letter)
 row.className='item '+(assigned[0]||'')
 if(assigned.length)row.classList.add('placed')
 row.tabIndex=0;row.role='button';row.title=title(a)+'\n'+a.id+'\n'+(a.version||'')
 const thumb=a.pic?'<img loading="lazy" decoding="async" src="'+esc(thumbnail(a))+'" alt="">':'<div class="thumb">'+icon(a.url?({VRM:'person-standing',FBX:'bone',GLB:'box'}[a.ext]||'shapes'):'image-off')+'</div>'
 row.innerHTML=thumb+'<div class="modelInfo"><b>'+esc(title(a))+'</b><div class="modelActions"><small></small></div></div><span class="targets"></span><span class="rowTools"></span>'
 row.querySelector('small').textContent=a.missing?'ファイル未取得':a.url?a.ext:a.pic?'画像':'情報のみ'
 if(a.referenceFile)row.querySelector('.modelActions').insertAdjacentHTML('beforeend',icon('image'))
 const tool=(group,label,html,click,pressed)=>{
  const b=document.createElement('button')
  b.title=label;b.setAttribute('aria-label',title(a)+'を'+label)
  if(pressed!=null)b.setAttribute('aria-pressed',String(pressed))
  b.innerHTML=html
  b.onclick=e=>{e.stopPropagation();click()}
  row.querySelector(group).append(b)
  return b
 }
 const favorite=fav.has(a.id)
 tool('.rowTools',favorite?'お気に入りから外す':'お気に入りに追加',icon('star'),()=>{
  favorite?fav.delete(a.id):fav.add(a.id)
  localStorage[pref('favs')]=JSON.stringify([...fav]);list()
 },favorite).classList.toggle('fav',favorite)
 tool('.rowTools',hidden?'一覧に戻す':'非表示にする',icon(hidden?'eye':'eye-off'),()=>setHidden([a],!hidden)).className='visibility'
 if(a.url){
  for(const {i,letter} of models.slice(0,models.length>3?2:3))
   tool('.targets',letter+' に配置',letter,()=>togglePlacement(a,i),assigned.includes(letter))
  if(models.length>3&&$('#bulk').hidden){
   const extra=document.createElement('select')
   extra.setAttribute('aria-label',title(a)+'の配置先')
   extra.add(new Option(assigned.filter(c=>c>'B').join('/')||'＋',''))
   for(const p of models.slice(2))extra.add(new Option(p.letter+' に配置',p.i))
   extra.onclick=e=>e.stopPropagation()
   extra.onchange=()=>{if(extra.value)togglePlacement(a,Number(extra.value))}
   row.querySelector('.targets').append(extra)
  }
 }
 row.onclick=()=>place(a,active)
 row.onkeydown=e=>{if((e.key==='Enter'||e.key===' ')&&e.target===row){e.preventDefault();row.click()}}

 tags.decorate(row,a,!$('#bulk').hidden)
 groups.decorate(row,a)
 return row
}
function togglePlacement(model,index){
 const panel=models[index]
 if(panel.el.hidden||panel.a?.id!==model.id)return place(model,index)
 clearPanel(panel)
 panel.savedId=null
 localStorage.removeItem(pref('panel'+index))
 if(!index)localStorage.setItem(pref('astraBlank'),'1')
 pick(index)
 list()
}
async function place(model,index){
 const panel=models[index]
 if(panel.el.hidden)setOpen(panel,true,false)
 pick(index)
 if(innerWidth<=920)document.body.classList.add('hide')
 if(loadedPanel(panel)&&panel.a===model&&panel.root)return
 await panel.load(model)
}
function pick(i){
 active=i
 for(const p of models){
  p.el.classList.toggle('active',i===p.i&&!p.el.hidden)
  p.el.querySelector('.letter').setAttribute('aria-pressed',String(i===p.i&&!p.el.hidden))
 }
 if(spin)requestRender()
}
function mirror(p){
 if(!linked||copying||p.el.hidden||restoring)return
 copying=true
 try{
  for(const b of models){
   if(b===p||b.el.hidden)continue
   b.cam.position.copy(p.cam.position);b.cam.up.copy(p.cam.up);b.orbit.target.copy(p.orbit.target)
   b.cam.zoom=p.cam.zoom;b.cam.updateProjectionMatrix();b.orbit.update()
  }
 }finally{copying=false}
}
const modes=[
 ['palette','質感'],['box','形状'],['triangle','三角','三角形ワイヤーフレーム'],['bone','骨格'],
 ['image','法線'],['sun','凹凸'],['grid-2x2','四角','推定四角形ワイヤーフレーム'],
 ['swatch-book','色分け','パーツの束ごとに色分け'],['unfold-horizontal','UV','UV展開図'],
 ['grid-3x3','UV格子','立体に UV 格子を貼り、伸び・うねり・ねじれを確認']
]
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
let frame=0,frameHost=window,spinLast=null,spinDue=0
function requestRender(){
 const source=document.hidden&&models.find(p=>p.separate&&!p.el.ownerDocument.hidden)
 const target=(source&&source.el.ownerDocument.defaultView)||window
 if(frame&&target===frameHost)return
 if(frame&&!frameHost.closed)frameHost.cancelAnimationFrame(frame)
 frameHost=target
 frame=target.requestAnimationFrame(render)
}
class Panel{
 #dirty=false
 get dirty(){return this.#dirty}
 set dirty(value){this.#dirty=value;if(value)requestRender()}
 constructor(i){
 this.i=i;this.letter=letters[i]
 const el=this.el=document.createElement('section')
 el.className=this.letter;el.id='view'+this.letter
 $('#views').append(el)
 el.innerHTML='<div class="heading"><button class="letter" title="この画面に配置">'+this.letter+'</button><b></b><small></small><div class="push"></div>'+
  '<details class="modelMenu"><summary aria-label="モデルの操作" title="モデルの操作">'+icon('ellipsis')+'</summary><div>'+
  '<button class="copyId">'+icon('copy')+'IDをコピー</button><button class="rename">'+icon('pencil')+'表示名を変更</button>'+
  '<button class="rotate">'+icon('rotate-cw')+'90度回転</button></div></details>'+
  '<button class="closePane" title="'+this.letter+' を閉じる" aria-label="'+this.letter+' を閉じる">'+icon('x')+'</button></div>'+
  '<div class="stage"><div class="msg"></div></div><div class="modes">'+modes.map(([n,t,label],i)=>'<button data-mode="'+i+'" title="'+(label||t)+'">'+icon(n)+t+'</button>').join('')+'</div><div class="stats"></div>'
 const find=s=>el.querySelector(s)
 this.stage=find('.stage');this.msg=find('.msg');this.stats=find('.stats')
 el.onpointerdown=()=>pick(i)
 find('.letter').setAttribute('aria-label',this.letter+' にモデルを配置')
 find('.letter').onclick=()=>{pick(i);document.body.classList.remove('hide')}
 find('.closePane').onclick=()=>setOpen(this,false)
 find('.closePane').onpointerdown=e=>e.stopPropagation()
 const menu=find('.modelMenu')
 menu.onkeydown=e=>{if(e.key==='Escape'){menu.open=false;find('summary').focus()}}
 menu.onclick=e=>{if(e.target.closest('button'))menu.open=false}
 find('.copyId').onclick=async()=>{
  try{await navigator.clipboard.writeText(this.a.id);toast('ID をコピーしました')}
  catch{toast('ID をコピーできませんでした')}
 }
 find('.rename').onclick=()=>{
  const s=prompt('表示名',title(this.a))
  if(!s?.trim())return
  names[this.a.id]=s.trim();localStorage[pref('names')]=JSON.stringify(names)
  for(const p of models)if(p.a)p.heading()
  list()
 }
 this.buttons=el.querySelectorAll('.modes button');this.buttons.forEach((b,j)=>b.onclick=()=>this.mode(j))
 find('.rotate').onclick=()=>{
  if(!this.root)return
  const q=new T.Quaternion().setFromAxisAngle(new T.Vector3(0,1,0),Math.PI/2)
  this.root.position.applyQuaternion(q);this.root.quaternion.premultiply(q);this.dirty=true
 }
 // A drawing or an empty slot needs no full-size MSAA/depth buffers.
 this.r=null
 this.canvas=this.newCanvas()
 this.stage.append(this.canvas)
 el.addEventListener('partchange',()=>session?.schedule())
 if(lite){this.tag=document.createElement('div');this.tag.className='previewTag';this.tag.hidden=true;this.stage.append(this.tag)}
 this.scene=new T.Scene();this.cam=new T.OrthographicCamera(-1,1,1,-1,.01,100);this.cam.position.z=5
 const key=new T.DirectionalLight(0xfff7f0,1.85),rim=new T.DirectionalLight(0xdbe5ff,1.7)
 key.position.set(4,6,4);rim.position.set(-4,2,-3);const fill=new T.DirectionalLight(0xfffaff,.68);fill.position.set(-1,0,4);this.scene.add(new T.HemisphereLight(0xffffff,0xb3b5d3,1.8),key,rim,fill)
 this.normalLights=this.scene.children.filter(o=>o.isLight)
 this.toonRig=toonLights();this.toonRig.visible=false;this.scene.add(this.toonRig)
 this.orbit=new OrbitControls(this.cam,this.canvas);this.orbit.minZoom=.2;this.orbit.maxZoom=30
 this.stage.addEventListener('wheel',()=>pick(i),{passive:true})
 this.orbit.addEventListener('change',()=>{this.dirty=true;mirror(this);if(!spin)session?.schedule()})
 this.clay=new T.MeshStandardMaterial({color:0xc2c7db,roughness:.75,side:T.DoubleSide})
 this.wire=new T.MeshBasicMaterial({color:0x394568,wireframe:true})
 this.ghost=new T.MeshBasicMaterial({color:0x7481a6,transparent:true,opacity:.14,depthWrite:false})
 this.display=meshDisplay(this,{toast})
 new ResizeObserver(()=>this.size()).observe(this.stage)
 }
 newCanvas(){
  const canvas=this.stage.ownerDocument.createElement('canvas')
  canvas.width=canvas.height=1;canvas.hidden=true
  canvas.addEventListener('webglcontextrestored',()=>this.dirty=true)
  return canvas
 }
 releaseRenderer(){
  if(!this.r)return
  this.r.dispose()
  this.r.forceContextLoss()
  this.r=null
  this.orbit.disconnect()
  const next=this.newCanvas()
  this.canvas.replaceWith(next)
  this.canvas=next
  this.orbit.connect(next)
 }
 size(){
 const w=this.stage.clientWidth,h=this.stage.clientHeight
 const canvas=this.canvas
 if(!this.r)return
 if(!this.root||!w||!h||this.el.hidden||canvas.hidden){
  if(canvas.width!==1||canvas.height!==1)this.r.setDrawingBufferSize(1,1,1)
  return
 }
 const ratio=Math.min(2,devicePixelRatio)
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
 mode(j,options){
 if(!this.root)return
 if(j==3&&!this.bones){toast('このモデルにはボーンがありません');return}
 if((j===4||j===5)&&!this.normalMaps){toast('このモデルには法線マップがありません');return}
 if(this.i===1)this.clearModelDiff?.()
 this.current=j
 this.toonRig.visible=this.useMToon&&j===0
 this.normalLights.forEach(light=>light.visible=!this.toonRig.visible)
 this.buttons.forEach((b,k)=>{b.classList.toggle('on',k===j);b.setAttribute('aria-pressed',String(k===j))})
 if(this.helper)this.helper.visible=j===3
 this.dirty=true
 if(!this.display.show(j,options))this.root.traverse(m=>{
  if(m.isMesh)m.material=j>3?this.normalView(m.userData.original,j>4?'relief':'normal'):[m.userData.original,this.clay,this.wire,this.ghost][j]
 })
 this.display.applySelection()
 session?.schedule()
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
 unload(replacing=false){
 this.clearModelDiff?.()
 this.display.clear()
 if(this.root){
  this.scene.remove(this.root);release(this.root,this.images);this.root=this.images=null
  // No subsequent frame may run to evict the previous meshes from three's list.
  this.r.renderLists.dispose()
  if(!replacing)this.size()
 }
 if(this.tag)this.tag.hidden=true
 if(this.helper){this.scene.remove(this.helper);this.helper.dispose();this.helper=null}
 this.vrm?.dispose();this.vrm=null
 for(const mat of this.normalViews?.values()||[])mat.dispose()
 this.normalViews=null
 this.stage.querySelector('img')?.remove()
 delete this.el.dataset.partialUpdate
 }
 async load(a,updating=false){
 if(!a||this.el.hidden)return
 if(!this.i)localStorage.removeItem(pref('astraBlank'))
 const token=this.supersede()
 this.busy=true
 if(!updating){
 this.ready=null
 this.missing=false
 this.reference=false
 this.a=a;this.heading();list();if(!a.file)localStorage[pref('panel'+this.i)]=a.id
 this.unload();this.digest=null;this.el.querySelector('.modes').hidden=true
 this.canvas.hidden=true;this.stats.textContent='';this.msg.textContent='読み込み中…'
 }
 const preview=reason=>{
 this.busy=false
 updateControls()
 this.msg.textContent=''
 if(a.pic){let img=new Image();img.src=thumbnail(a);this.stage.append(img)}
 else this.msg.textContent='プレビューはありません'
 this.stats.textContent=reason
 }
 if(!a.url)return preview(a.pic?'プレビュー画像のみ · 3D表示には書き出しが必要です':'モデル情報のみ · 3Dファイル未取得')
 // Model panels share decoded GLB/VRM images, including live updates.
 const network=this.network=new AbortController(),images=ownedImages(a.ext!=='FBX',network.signal)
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
 const previousChecker=previousMode===9?this.display.checkerOptions():undefined
 // Share only byte-equivalent attributes with another panel. The old live
 // update path must leave these shared buffers untouched.
 const peer=models.find(p=>p!==this&&p.root&&p.a?.url===a.url&&p.a.id===a.id&&p.a.fileVersion===a.fileVersion)
 if(peer)shareGeometry(peer.root,group)
 this.r??=new T.WebGLRenderer({canvas:this.canvas,antialias:true,alpha:true,preserveDrawingBuffer:true,powerPreference:'high-performance'})
 if(updating){
  if(this.root){
   const delta=this.root.quaternion.clone().multiply(group.quaternion.clone().invert())
   group.position.applyQuaternion(delta);group.quaternion.copy(this.root.quaternion)
  }
  const partial=live?{...reuseGeometry(this.root,group),textures:reuseTextures(this.root,group,this.images,images,digests,this.r)}:null
  this.unload(true)
  if(partial)this.el.dataset.partialUpdate=JSON.stringify(partial)
  this.a=a;this.reference=false
  this.heading()
 }
 this.useMToon=useMToon;this.digest=digest
 this.root=group;this.images=images;shown=true
 this.scene.add(group);group.updateMatrixWorld(true)
 if(avatar){
  this.vrm=avatar.control(this)
  if(peer?.vrm?.bytes && digest && peer.digest){
   const source=peer.vrm.bytes, control=this.vrm
   Promise.all([digest,peer.digest]).then(([a,b])=>{
    if(a&&a===b&&this.vrm===control)control.bytes=source
   }).catch(()=>{})
  }
 }
 if(this.tag){
  this.tag.textContent='軽量プレビュー｜'+(images.reduced?'画像 '+images.reduced+' 枚を長辺 '+PREVIEW_SIDE+' px に縮小':'縮小した画像はありません')
  this.tag.hidden=false
 }
 this.bones=bones;this.normalMaps=normals.size
 this.buttons.forEach((b,k)=>{if(k===4||k===5)b.hidden=!normals.size})
 if(bones){this.helper=new T.SkeletonHelper(group);this.helper.material.depthTest=false;this.helper.renderOrder=10;this.scene.add(this.helper)}
 const size=a.size<1048576?['KB',(a.size/1024).toFixed(1)]:['MB',(a.size/1048576).toFixed(1)]
 this.stats.innerHTML=[['三角形',Math.round(faces).toLocaleString()],['カラー画像',textures.size],['ボーン',bones],size].map(([k,n])=>'<span><b>'+n+'</b>'+k+'</span>').join('')
 if(avatar){
  const summary=document.createElement('div')
  summary.className='polygonSummary'
  summary.textContent=this.vrm.rows.join('　｜　作者 ')
  this.stats.append(summary)
 }
 this.msg.textContent='';this.el.querySelector('.modes').hidden=false;this.canvas.hidden=false;this.size()
 this.display.loaded()
 this.mode(previousMode!=null&&!this.buttons[previousMode]?.disabled&&(previousMode!==3||bones)&&(![4,5].includes(previousMode)||normals.size)?previousMode:textures.size?0:1,previousChecker)
 this.busy=this.missing=false;this.ready=a
 list();session?.schedule()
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
// The inspection API retains the same two model instances for its lifetime.
const panels=[new Panel(0),new Panel(1)]
const models=panels.slice(),comparison=panels.slice()
panels[1].el.hidden=true
document.addEventListener('pointerdown',event=>{
 for(const menu of document.querySelectorAll('.modelMenu[open]'))if(!menu.contains(event.target))menu.open=false
})
// Public inspection API. Nothing is imported or changed until a method is called.
{
 const methods=['listModels','loadModel','listParts','getCamera','setCamera','runInspectionSet','submit','getResults','cancel','compare','measureGap','checkCollision','inspect','exportReport']
 const slots=new Map([...letters].flatMap((c,i)=>[[c,i],[c.toLowerCase(),i],[i,i]]))
 const loadable=a=>!!a.url&&!a.missing&&['GLB','VRM','FBX'].includes(a.ext)
 const requireReady=()=>{
  if(!ready)throw Error('アプリの準備が終わっていません。少し待ってからやり直してください。')
 }
 const bridge={
  listModels(){
   requireReady()
   return items.filter(loadable).map(a=>({id:a.id,name:title(a)}))
  },
  async loadModel({slot,id}={}){
   requireReady()
   if(!slots.has(slot))throw Error('読み込み先は A〜F です。')
   const index=slots.get(slot)
   const model=typeof id==='string'?items.find(a=>a.id===id&&loadable(a)):null
   if(!model)throw Error('指定されたIDのモデルがライブラリにありません。')
   const panel=ensurePanel(index)
   if(panel.busy)throw Error('モデルを読み込み中です。完了してからやり直してください。')
   if(panel.el.hidden)setOpen(panel,true,false)
   pick(index)
   if(!loadedPanel(panel)||!panel.root||panel.a!==model)await panel.load(model)
   if(panel.a?.id!==model.id)throw Error('別のモデルが選択されたため、読み込みを中断しました。')
   if(!panel.root||panel.reference)throw Error('モデルを読み込めませんでした。')
   await session?.save()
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
 const publicApi={
  version:1,
  setReviewCharacter({character,criteria}) {
   return reviewRequest('save',{character,criteria})
  },
  async proposeLibrary(input){
   requireReady()
   return libraryPlan(items.filter(listed),input,directModels)
  }
 }
 // Inspections and reports must not be made from reduced textures.
 const liteMethods=['listModels','loadModel','listParts','getCamera','setCamera','getResults','cancel']
 for(const name of methods)publicApi[name]=async(...args)=>{
  if(lite&&!liteMethods.includes(name))throw Error(liteBlocked)
  if(name==='loadModel'&&!items.some(a=>a.id===args[0]?.id))await library()
  if(name==='loadModel'&&slots.get(args[0]?.slot)>=2){
   const answer=await bridge.loadModel(args[0])
   return {slot:args[0].slot,...answer}
  }
  return (await openSuite())[name](...args)
 }
 for(const name of ['getLiveEdges','listBundles','getSelectedParts','selectParts','getLayout','setLayout','setDisplay','captureView','getMemory','compareChanges']){
  publicApi[name]=async(input={})=>{
   requireReady()
   if(!session)throw Error('表示の準備中です。')
   return session.commands[name](input)
  }
 }
 Object.defineProperty(window,'PRISMD',{value:Object.freeze(publicApi),enumerable:false})
}
const artButton=document.createElement('button'),restoreArt=document.createElement('button'),pinButton=document.createElement('button')
const artFile=document.createElement('input')
artButton.id='openArt'
pinButton.id='pinArt'
const artTitle=persistent?'この作業の References に設定画をコピーします':'このモデルに手元の設定画を表示します。アプリを閉じると元に戻ります'
restoreArt.id='restoreArt'
artFile.type='file'
artFile.accept='image/png,image/jpeg,image/webp'
artFile.hidden=true
// An image never needs a third WebGL renderer. Closing A leaves its drawing
// usable, including edits to the association, while its mesh is unloaded.
const drawing=document.createElement('section')
drawing.id='viewArt'
drawing.className='reference'
drawing.innerHTML='<div class="heading">'+icon('image')+'<b>設定画</b><div class="push"></div><button id="moveArt" aria-label="設定画の位置を変更">'+icon('between-vertical-start')+'</button><button class="closePane" title="設定画を閉じる" aria-label="設定画を閉じる">'+icon('x')+'</button></div><div class="stage"><div class="msg"></div></div><div class="stats"></div>'
$('#views').append(drawing)
const reference={el:drawing,stage:drawing.querySelector('.stage'),msg:drawing.querySelector('.msg'),stats:drawing.querySelector('.stats'),letter:'設定画',reference:true}
const artTools=document.createElement('div')
artTools.className='artTools'
artTools.append(artButton,pinButton,restoreArt,artFile)
reference.stats.before(artTools)
const showViews=setupViewpoints({angles:$('#angles'),heading:drawing.querySelector('.heading'),onChange:angle})
function visiblePanels(){
 return [...models,reference].filter(p=>!p.el.hidden&&!p.separate)
}
const popouts=setupPopouts({views:$('#views'),refresh:layout,toast,redraw:requestRender})
function selectedModel(p){
 if(!p.el.hidden)return p.missing?null:p.a
 return p.savedId&&(items.find(a=>a.id===p.savedId)||files.find(a=>a.id===p.savedId))
}
function syncDrawing(){
 const p=reference
 const model=selectedModel(panels[0])
 const pinnedOwner=artOwner(model)
 const temporary=!!customArt(standalone)
 const owner=temporary?standalone:pinnedOwner,art=customArt(owner)
 const assigned=directionsOf(pinnedOwner)
 for(const key of localArt.get(standalone.id)?.keys()||[])assigned.add(key)
 showViews(viewpoint.key,assigned)
 if(drawing.hidden){
  p.stage.querySelector('img')?.remove()
  p.a=p.artId=null
  return
 }
 const locked=readPin()!==false,foreign=!!owner&&!temporary&&owner.id!==model?.id
 p.a=art?owner:null
 p.artId=assigned.size?owner?.id:null
 const heading=p.el.querySelector('.heading b')
 heading.textContent=heading.title=art?art.name:'設定画'
 artButton.hidden=false
 artButton.title=viewpoint.name+'　'+(!model?'一時表示します。画像は作業フォルダにコピーしません':foreign?'別の画像を選んで A に関連付け、固定もその画像に切り替えます':artTitle)
 const label=(foreign||temporary)&&model?'A用の画像を選択':art?'設定画を変更':'設定画を開く'
 if(artButton.textContent!==label)artButton.innerHTML=icon('image-plus')+label
 restoreArt.hidden=!art||!!foreign
 restoreArt.textContent=temporary?'一時画像を外す':persistent?'関連付けを解除':'元に戻す'
 restoreArt.title=viewpoint.name+'の画像だけを外します。保存済みのファイルは残ります。'
 pinButton.hidden=!assigned.size||temporary||!p.artId||!model
 const pin=locked?'固定中':'固定'
 if(pinButton.textContent!==pin)pinButton.innerHTML=icon(locked?'pin-off':'pin')+pin
 pinButton.title=locked?'固定を外し、A のモデルごとの設定画に戻す':'A を切り替えてもこの画像を表示する'
 pinButton.setAttribute('aria-pressed',String(locked))
 let img=p.stage.querySelector('img')
 if(!art){
  img?.remove()
  p.msg.textContent=viewpoint.name+'の設定画をここにドロップ'
  p.stats.textContent=assigned.size?assigned.size+' / 10 方向を登録済み':model?(panels[0].el.hidden?'関連付け先　'+title(model):'PNG・JPEG・WebP'):'モデル未選択のため、このタブに一時表示します'
  return
 }
 if(locked&&!temporary)setPin(owner.id)
 if(!img||img.getAttribute('src')!==art.url){
  img?.remove()
  img=new Image()
  img.src=art.url
  p.stage.append(img)
 }
 img.alt=art.name
 img.dataset.localName=persistent&&!temporary?decodeURIComponent(art.url.split('?')[0]):art.name
 p.msg.textContent=''
 p.stats.textContent=assigned.size+' / 10 方向　'+(temporary?'一時表示中　このタブのみ':foreign?'固定元　'+title(owner):panels[0].el.hidden?'関連付け先　'+title(owner):persistent?'References に保存済み':'このウィンドウのみ')
}
pinButton.onclick=()=>{
 const p=reference
 if(transferring||!p.artId||p.artId===standalone.id)return
 setPin(readPin()===false?p.artId:false)
 list()
}
function forgetArt(id,key){
 const drawings=localArt.get(id)
 if(!drawings)return
 for(const [direction,art] of drawings){
  if(key&&key!==direction)continue
  URL.revokeObjectURL(art.url)
  drawings.delete(direction)
 }
 if(!drawings.size)localArt.delete(id)
}
function rememberArt(id,key,art){
 forgetArt(id,key)
 if(!localArt.has(id))localArt.set(id,new Map())
 localArt.get(id).set(key,art)
}
let fileView
artButton.onclick=()=>{fileView=viewpoint;artFile.click()}
artFile.onchange=()=>{openDrawing(artFile.files[0],fileView||viewpoint);artFile.value='';fileView=null}
artFile.oncancel=()=>fileView=null
let drawingRequest=0
async function openDrawing(file,view=viewpoint){
 if(!file)return
 if(transferring)return toast('読み込みが終わってから設定画を開いてください')
 const model=selectedModel(panels[0]),request=++drawingRequest
 if(drawing.hidden)setOpen(reference,true)
 if(!['image/png','image/jpeg','image/webp'].includes(file.type))return toast('PNG・JPEG・WebPを選んでください')
 const img=new Image(),url=URL.createObjectURL(file)
 img.src=url
 try{await img.decode()}catch{URL.revokeObjectURL(url);return toast('画像を開けませんでした')}
 if(request!==drawingRequest||model!==selectedModel(panels[0])||drawing.hidden)return URL.revokeObjectURL(url)
 if(!model){
  rememberArt(standalone.id,view.key,{url,name:file.name})
  return list()
 }
 if(persistent){
  URL.revokeObjectURL(url)
  return changeReference(model,file,view)
 }
 forgetArt(standalone.id,view.key)
 rememberArt(model.id,view.key,{url,name:file.name})
 repin(model)
 list()
}
async function changeReference(model,file,view=viewpoint){
 if(transferring)return
 transferring=true
 artButton.disabled=restoreArt.disabled=pinButton.disabled=true
 try{
  if(file){
   await importFile(file,model.id,view.key)
   forgetArt(standalone.id,view.key)
   repin(model)
  }else if(await api('workspace',{action:'detach',model:model.id,view:view.key})!==true)throw Error('設定画を解除できませんでした')
  await library()
  toast(file?view.name+'の設定画を References に保存しました':view.name+'の設定画を解除しました。画像は References に残っています')
 }catch(e){toast(e.message)}
 finally{transferring=false;artButton.disabled=restoreArt.disabled=pinButton.disabled=false}
}
restoreArt.onclick=()=>{
 if(customArt(standalone)){forgetArt(standalone.id,viewpoint.key);return list()}
 const model=selectedModel(panels[0])
 if(!model||restoreArt.hidden)return
 if(persistent)return changeReference(model)
 forgetArt(model.id,viewpoint.key)
 list()
}
function angle(j){
 viewpoint=views[j]
 const p=models[active],c=p.cam
 c.position.set(...viewpoint.position)
 p.orbit.target.set(0,0,0);c.zoom=1
 c.updateProjectionMatrix();p.orbit.update();p.dirty=true;mirror(p)
 syncDrawing()
 lucide.createIcons({root:artTools})
}
$('#reset').onclick=()=>angle(0)
$('#link').onclick=()=>{linked=!linked;$('#link').classList.toggle('on',linked);$('#link').setAttribute('aria-pressed',String(linked));mirror(models[active])}
$('#spin').onclick=()=>{spin=!spin;spinLast=null;$('#spin').classList.toggle('on',spin);$('#spin').setAttribute('aria-pressed',String(spin));requestRender()}
$('#swap').onclick=()=>{const [a,b]=panels.map(p=>p.a);panels[0].load(b);panels[1].load(a)}
function layout(){
 const visible=visiblePanels()
 $('#closedViews').hidden=!!visible.length
 $('#views').dataset.count=visible.length
 arrangement.refresh()
 for(const p of [...models,reference]){
  const button=p.toggle,open=!p.el.hidden
  button.setAttribute('aria-pressed',String(open))
  button.setAttribute('aria-expanded',String(open))
  button.classList.toggle('on',open)
  button.title=p.letter+(p.separate?' を元の画面に戻す':open?' を閉じる':' を開く')
 }
 $('#addView').disabled=models.length===letters.length
 $('#addView').title=models.length===letters.length?'モデル画面は最大 '+letters.length+' 枚です':letters[models.length]+' を追加'
 // CV and the inspection dialog compare A with the image when B is closed.
 comparison[1]=panels[1].el.hidden&&!drawing.hidden?reference:panels[1]
 list()
 requestRender()
}
function setOpen(p,open,restore=true){
 if(p.el.hidden===!open)return
 const wasActive=models[active]
 p.el.hidden=!open
 if(!open&&p!==reference){
  p.savedId=p.a?.id
  p.el.querySelector('.modelMenu').open=false
  clearPanel(p)
 }
 if(p!==reference){
  if(open)pick(p.i)
  else if(wasActive===p)pick(models.find(m=>!m.el.hidden)?.i??0)
 }
 if(!models.some(m=>!m.el.hidden)&&spin)$('#spin').click()
 layout()
 if(open&&p!==reference){
  if(wasActive!==p&&!wasActive.el.hidden)mirror(wasActive)
  if(restore&&p.savedId){
   const old=items.find(a=>a.id===p.savedId)||files.find(a=>a.id===p.savedId)
   if(old)p.load(old)
   else toast('前回のモデルが見つかりません。ライブラリから選んでください')
  }
 }
 if(open)p.el.scrollIntoView({block:'nearest',inline:'nearest'})
}
function toggleFor(p,button){
 popouts.bind(p)
 p.toggle=button
 button.setAttribute('aria-controls',p.el.id)
 button.onclick=()=>p.separate?popouts.dock(p):setOpen(p,p.el.hidden)
}
toggleFor(panels[0],$('#toggleA'))
toggleFor(panels[1],$('#repairMode'))
toggleFor(reference,$('#double'))
drawing.querySelector('.closePane').onclick=()=>setOpen(reference,false)
function addPane(){
 const closed=models.find(p=>p.el.hidden)
 if(closed)return setOpen(closed,true)
 if(models.length<letters.length)return $('#addView').click()
 if(drawing.hidden)return setOpen(reference,true)
 const separate=models.find(p=>p.separate)||reference
 popouts.dock(separate)
}
const arrangement=setupLayout({views:$('#views'),bar:$('#bar'),pref,visiblePanels,detach:popouts.detach,addPane,toast})
function ensurePanel(index){
 if(!Number.isInteger(index)||index<0||index>=letters.length)throw Error('配置先は A〜F を選んでください。')
 while(models.length<=index){
  const p=new Panel(models.length),button=document.createElement('button')
  p.el.hidden=true
  models.push(p)
  button.id='toggle'+p.letter
  button.textContent=p.letter
  $('#addView').before(button)
  toggleFor(p,button)
 }
 return models[index]
}
$('#addView').onclick=()=>{
 if(models.length<letters.length)setOpen(ensurePanel(models.length),true)
}
function setScope(next){
 filter=next
 groups.clear()
 for(const b of document.querySelectorAll('nav [data-filter]')){
  const on=b.dataset.filter===filter
  b.classList.toggle('on',on)
  b.setAttribute('aria-pressed',String(on))
 }
 list()
 $('#list').scrollTop=0
}
document.querySelectorAll('nav [data-filter]').forEach(b=>b.onclick=()=>setScope(b.dataset.filter))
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
   byDate=true
   setScope('all')
   placeImported(added)
   if(innerWidth<=920)document.body.classList.add('hide')
  }
  toast(errors.length?(errors.length+'件を追加できませんでした　'+errors[0]):names.length+'件を'+(directModels?'作業フォルダ':' Models ')+'に保存しました')
 }catch{toast('作業フォルダを読み込めませんでした。保存先を確認してください')}
 finally{transferring=false;open.disabled=false;open.lastChild.textContent='モデルを追加'}
}
function placeImported(added){
 const targets=models.filter(p=>!p.el.hidden)
 if(added.length>1&&targets.length>1){
  pick(targets[0].i)
  targets.forEach((p,i)=>{if(added[i])p.load(added[i])})
 }else if(added.length)place(added[0],active)
}
function local(fs){
 let added=Array.from(fs).filter(f=>/\.(glb|fbx|vrm)$/i.test(f.name)).map(f=>({id:f.name+'-'+f.lastModified,file:f,name:f.name,type:'local',ext:f.name.split('.').pop().toUpperCase(),size:f.size,url:'local'}))
 if(!added.length)return toast('GLB・FBX・VRM を選んでください')
 if(persistent)return addModels(added.map(a=>a.file))
 files=[...added,...files.filter(f=>!added.some(a=>a.id===f.id))]
 placeImported(added);setScope('all')
}
$('#open').onclick=()=>$('#file').click()
$('#file').onchange=e=>{local(e.target.files);e.target.value=''}
window.ondragover=e=>e.preventDefault();window.ondrop=e=>{
 e.preventDefault()
 if(document.querySelector('dialog[open]')||switching||transferring||selectionSaving)return toast('ダイアログを閉じ、保存や切り替えが終わってから追加してください')
 const dropped=e.dataTransfer.files
 if(dropped.length===1&&dropped[0].type.startsWith('image/'))return openDrawing(dropped[0])
 const target=models.find(p=>p.el.contains(e.target))
 if(target)pick(target.i)
 local(dropped)
}
if(persistent){
 $('#open').lastChild.textContent='モデルを追加'
 $('#open').title='選んだ GLB・FBX・VRM を作業フォルダの Models にコピーします'
 $('#localModels').title='フォルダ内を更新の新しい順に並べ替え'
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
 await Promise.all(models.map(async p=>{
  if(!p.a||p.a.file||p.el.hidden)return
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
  if(!p.root&&p.stage.querySelector('img')&&a.pic)p.stage.querySelector('img').src=thumbnail(a)
 }))
 if(request!==libraryRequest)return count
 list()
 return count
}
const review=setupReview({$,panels:comparison,reference,visiblePanels,title,toast,request:input=>api('review',input)})
difference=setupModelDiff({panels,bar:$('#bar'),toast,lite})
memoryDialog(models)
session=workbench({models,reference,ensure:ensurePanel,items:()=>items,project,pref,api,toast,lite,layout,arrangement,popouts,review,difference,angle,pick,setOpen,
 state:()=>({active:letters[active],linked,spin,view:viewpoint.key,pin:readPin(),sidebar:!document.body.classList.contains('hide')}),
 configure(data){
  if(data.view)viewpoint=views.find(v=>v.key===data.view)||views[0]
  if(data.pin===false||data.pin===null||typeof data.pin==='string')setPin(data.pin)
  if(typeof data.sidebar==='boolean'&&!compact.matches){
   wideHidden=!data.sidebar
   document.body.classList.toggle('hide',wideHidden)
  }
  if(typeof data.linked==='boolean'&&data.linked!==linked)$('#link').click()
  if(typeof data.spin==='boolean'&&data.spin!==spin)$('#spin').click()
 },
})
setupVision({panels:comparison})
$('#inspectionOpen').insertAdjacentHTML('afterbegin',icon('scan-search'))
$('#visionOpen').insertAdjacentHTML('afterbegin',icon('scan-eye'))
$('#reviewEditor').addEventListener('close',requestRender)
document.addEventListener('visibilitychange',()=>{spinLast=null;requestRender()})
$('#save').onclick=async()=>{
 if(selectionSaving)return
 const picked=panels.map(p=>({p,a:p.a,token:p.token,digest:p.digest,ok:savable(p)}))
 if(picked.some(x=>!x.a||x.a.file))return toast('作業フォルダに保存後、ライブラリから開いてください')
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
 if(transferring||selectionSaving)return toast('保存・取り込みの処理中です。完了してから終了してください')
 const b=$('#exit')
 b.disabled=true
 try{await session.save();await api('exit')}catch{b.disabled=false;return toast('終了できませんでした。このタブを閉じて PRISM-D を終了してください')}
 spin=false
 document.body.innerHTML='<h3>PRISM-D を終了しました。タブを閉じてください。</h3>';window.close()
}
const hasTemporaryFiles=()=>files.length||localArt.size
const canSwitch=()=>ready&&!transferring&&!selectionSaving
const startProject=setupProjects({$,toast,hasTemporaryFiles,canSwitch})
{
 const dialog=$('#previewDialog'),busy='読み込みや保存が終わってから切り替えてください'
 if(lite){
  $('#quality').classList.add('lite')
  $('#qualityState').textContent='軽量プレビュー中'
  $('#previewToggle').textContent='通常品質に戻す'
  $('#previewTitle').textContent='通常品質に戻しますか？'
  $('#previewText').textContent='元の解像度のテクスチャで読み込み直します。CV・検証・比較の保存も使えるようになります。'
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
 const p=models[active],turning=spin&&p.root&&!p.el.hidden&&!$('#reviewEditor').open
 if(turning)turn(p,now)
 else spinLast=null
 for(const p of models)if(p.vrm?.swaying&&!p.el.hidden&&!p.reference){
  // The springs move every frame; they stand still during inspections.
  p.vrm.tick(now)
  requestRender()
 }
 for(const p of models)if(p.dirty&&!p.el.hidden&&p.root&&!p.reference){
  if(p.toonRig.visible)p.toonRig.quaternion.copy(p.cam.quaternion)
  p.r.render(p.scene,p.cam);p.dirty=false
 }
 if(turning)requestRender()
}
setupRubric()
icons();pick(0);requestRender()
async function start(){
 if(!await startProject())return
 if(directModels)$('#open').title='選んだモデルを作業フォルダ直下にコピーします'
 if(!host){
  await heartbeat()
  setTimeout(watchLocal,2200)
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)heartbeat()})
 }
 await library()
 ready=true
 const startupItems=items.filter(listed)
 layout()
 setScope('all')
 restoring=true
 let restored=false
 try{restored=await session.start()}catch(error){console.warn(error);toast('前回の画面を復元できませんでした。')}finally{restoring=false}
 if(!restored&&!localStorage[pref('astraBlank')]&&startupItems.length){
  const first=startupItems.find(a=>a.id===localStorage[pref('panel0')])||startupItems[0]
  await panels[0].load(first)
  angle(0)
 }
 session.schedule()
 setupDesktop({project,api:window.PRISMD,chooseEngine:engine=>workspaceDialog('engine',{engine})})
}
try{await start()}catch{
 ready=true
 toast('ライブラリを開けませんでした。上部の作業フォルダから保存先を確認してください')
}
