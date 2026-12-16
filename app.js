import * as T from 'three'
import {project,pref,host,api,onLibraryChange,setupProjects,importFile,rust,persistent,switching} from './project.js'
import {organizer,versionFilter,reviewKind} from './groups.js'
import {assemblyEntry,assemblyWorkspace} from './assembly.js'
import {setupReview} from './review.js'
import {OrbitControls} from 'three/addons/controls/OrbitControls.js'
import {FBXLoader} from 'three/addons/loaders/FBXLoader.js'
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js'
import {withMToon,hasToon,toonLights} from './mtoon.js'
import {DRACOLoader} from 'three/addons/loaders/DRACOLoader.js'
import {MeshoptDecoder} from 'three/addons/libs/meshopt_decoder.module.js'
const $=s=>document.querySelector(s),icons=()=>lucide.createIcons(),icon=n=>'<i data-lucide="'+n+'"></i>',esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const types={texture:'テクスチャ',rig_model:'リグ',multiview_to_model:'四面図',uv_unwrap:'UV展開',import_model:'インポート',segment_model:'分割',local:'ローカル'}
let items=[],files=[],visibleItems=[],active=0,filter=rust?'all':'outfit',linked=true,spin=false,solo=false,copying=false,timeout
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
let lastScope=rust?'all':'outfit',beforeHidden=rust?'all':'outfit'
function setHidden(rows,hide){
 const next=new Set(hiddenIds)
 for(const {id} of rows)hide?next.add(id):next.delete(id)
 try{localStorage[pref('astraHiddenModels')]=JSON.stringify([...next])}
 catch{return toast('非表示の設定を保存できませんでした')}
 hiddenIds=next
 versions.index(items,listed)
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
const frillRevision=key=>key==='frillColor'||key==='frillMesh'||key==='frillRetopo'
// A twisted quad can cross itself when FBXLoader projects it into 2D.
// Preserve both triangles in the Tripo preview. Parsing is synchronous.
function parseWardrobeFBX(manager,bytes,a){
 const loader=new FBXLoader(manager)
 if(a.frill!=='frillRetopo')return loader.parse(bytes,'')
 const triangulate=T.ShapeUtils.triangulateShape
 try{
  T.ShapeUtils.triangulateShape=(points,holes)=>{
   if(points.length!==4||holes.length)return triangulate(points,holes)
   const split=triangulate(points.slice(),holes)
   if(split.length===2)return split
   return points[0].distanceToSquared(points[2])<=points[1].distanceToSquared(points[3])
    ?[[0,1,2],[0,2,3]]:[[0,1,3],[1,2,3]]
  }
  return loader.parse(bytes,'')
 }finally{T.ShapeUtils.triangulateShape=triangulate}
}
let repairing=false
let reviewVersion='toon'
const versions=versionFilter({$,change:(key,open)=>{
 if(frillRevision(key)||['toon','r3','r2'].includes(key))reviewVersion=key
 setScope('outfit')
 if(open&&frillRevision(key)){
  const models=revisions()
  const chosen=models.find(a=>a.part===panels[active].a?.part)||models[0]
  if(chosen)repairing?openReview('shape',chosen.id):selectModel(chosen)
 }
}})
const fav=new Set(stored('favs',strings,[])),names=stored('names',v=>typeof v==='object'&&!Array.isArray(v)&&Object.values(v).every(x=>typeof x==='string'),{})
const title=a=>names[a.id]||a.name.replace(/^(head|body)-candidate-(\d+)-.+/,(s,k,n)=>(k=='head'?'頭部':'体')+' 候補 '+n)
// The badge already carries the revision. Keep the full label for search,
// title hints, adoption, and any names chosen by the user.
const partTitle=a=>a.frill&&!names[a.id]?a.name.split(' ・')[0]:a.repair&&!names[a.id]?a.name.replace(/ ・(?:MToon|軽量版|四面図調整版|修正版)$/,''):title(a)
function toast(s){clearTimeout(timeout);$('#toast').textContent=s;$('#toast').hidden=false;timeout=setTimeout(()=>$('#toast').hidden=true,4000)}
const comparisons=document.createElement('div')
comparisons.id='comparisons'
$('#list').before(comparisons)

const trials=document.createElement('div')
trials.id='trials'
trials.innerHTML='<button aria-label="前のパーツを比較">‹</button><select aria-label="新旧比較するパーツ"></select><button aria-label="次のパーツを比較">›</button>'
comparisons.append(trials)
const [prevTrial,trialMenu,nextTrial]=trials.children
// R2 and R3 each compare against their original or the preceding version.
const review=document.createElement('div')
review.id='fitReview'
review.hidden=true
review.innerHTML='<strong>修正前後</strong><div class="fitNav"><button aria-label="前の修正パーツ">‹</button><select aria-label="四面図調整版のパーツ"></select><button aria-label="次の修正パーツ">›</button></div><div class="group" role="group" aria-label="左側の比較対象"><button data-review="shape">形状四面図</button><button data-review="original" title="修正時に採用していた原本">修正元</button><button data-review="previous">前回の修正 R1</button></div><span>→　今回の修正 R2</span><button id="latestList" title="今回の修正だけをライブラリに表示">'+icon('list')+'R2 一覧</button>'
$('#bar').after(review)
$('#latestList').onclick=()=>{
 document.body.classList.remove('hide')
 const key=latestRevision()
 versions.select(key)
 $('#versions [data-revision="'+key+'"]').focus()
 revealComparison()
}
const [fitPrev,fitMenu,fitNext]=review.querySelector('.fitNav').children
let reviewMode='original',reviewRequest=0,viewIndex=0
const latestRevision=()=>items.some(x=>listed(x)&&x.mtoon&&x.url)?'toon':items.some(x=>listed(x)&&x.light&&x.url)?'r3':'r2'
const revisions=()=>items.filter(x=>listed(x)&&reviewKind(x)===reviewVersion&&x.url)
function loadedPanel(p){return !!p.a&&!p.busy&&!!p.ready&&p.ready.id===p.a.id&&p.ready.url===p.a.url&&p.ready.fileVersion===p.a.fileVersion}
function savable(p){return loadedPanel(p)&&!p.reference&&!p.a.file&&!!p.a.url&&!!p.a.fileVersion&&items.some(a=>a.id===p.a.id&&a.url===p.a.url&&a.fileVersion===p.a.fileVersion)}
function updateReview(){
 if(!revisions().length)reviewVersion=latestRevision()
 const revisionsHere=revisions()
 const [a,b]=panels
 const hasShape=!!a.geometryRef
 const now=!solo&&reviewKind(b.a)===reviewVersion&&!b.reference
 const selected=now?(hasShape&&a.a?.id===b.a.id?'shape':!a.reference&&a.a?.id===b.a.parent?'original':!a.reference&&a.a?.id===b.a.previous?'previous':''):''
 review.classList.toggle('matched',!!selected)
 review.hidden=!repairing||solo||filter==='avatar'||!revisionsHere.length||!['outfit','adopted'].includes(filter)&&!selected
 $('#swap').disabled=hasShape||panels.some(p=>!p.a)
 $('#save').disabled=hasShape||!panels.every(savable)
 $('#angles button:last-child').disabled=hasShape&&!solo
 if(review.hidden)return
 const frill=frillRevision(reviewVersion),light=reviewVersion==='r3',painted=reviewVersion==='toon'||reviewVersion==='frillColor'
 const retopo=reviewVersion==='frillRetopo'
 const frillName=retopo?'Tripo リトポ':painted?'フリル 着色':'フリル 形状'
 fitMenu.setAttribute('aria-label',frill?frillName+'のパーツ':painted?'R3 MToonのパーツ':light?'軽量版のパーツ':'四面図調整版のパーツ')
 review.querySelector('[data-review=shape]').textContent=painted?'元絵四面図':'形状四面図'
 const original=review.querySelector('[data-review=original]')
 original.textContent=frill?(painted?'未着色 FBX':'Tripo原本'):painted?'R3 未着色':'修正元'
 original.title=frill&&painted?'フリル修正版のFBX':painted?'着色前のR3メッシュ':'修正時に採用していた原本'
 review.querySelector('[data-review=previous]').textContent=retopo?'リトポ前':frill?'修正前 R3':painted?'Tripo原本':light?'四面図調整 R2':'初回修正 R1'
 review.querySelector(':scope > span').textContent=frill?'→　'+frillName:painted?'→　R3 MToon':light?'→　軽量版 R3':'→　四面図調整 R2'
 $('#latestList').lastChild.textContent=(latestRevision()==='toon'?'MToon':latestRevision().toUpperCase())+' 一覧'
 const id=selected?b.a.id:revisionsHere.find(x=>x.part===panels[active].a?.part)?.id||fitMenu.value
 if(revisionsHere.length!==fitMenu.length||revisionsHere.some((a,i)=>a.id!==fitMenu.options[i]?.value))
  fitMenu.replaceChildren(...revisionsHere.map(a=>new Option(a.name.split(' ・')[0],a.id)))
 if(revisionsHere.some(x=>x.id===id))fitMenu.value=id
 if(selected)reviewMode=selected
 for(const btn of review.querySelectorAll('[data-review]')){
  btn.classList.toggle('on',btn.dataset.review===selected)
  btn.setAttribute('aria-pressed',String(btn.dataset.review===selected))
 }
}
async function openReview(mode=reviewMode,which=fitMenu.value,j=viewIndex){
 if(j>4)j=0
 const revision=items.find(x=>reviewKind(x)&&x.id===which)
 if(!revision)return
 reviewVersion=reviewKind(revision)
 const before=mode==='shape'?revision:items.find(x=>x.id===(mode==='original'?revision.parent:revision.previous))
 if(!before?.url)return toast('比較対象のファイルが見つかりません')
 const request=++reviewRequest
 reviewMode=mode
 repairing=true
 layout(false);pick(1)
 if(!linked)$('#link').click()
 if(spin)$('#spin').click()
 if(innerWidth<=920)document.body.classList.add('hide')
 const [a,b]=panels
 await Promise.all([a.load(before,mode==='shape'),b.load(revision)])
 if(request!==reviewRequest||a.a?.id!==before.id||b.a?.id!==revision.id||!a.root||!b.root)return
 if(mode==='shape'){
  if(j===4)j=0
  a.showRef(j,true)
 }
 angle(j)
 updateReview()
 revealComparison()
}
function revealComparison(){
 if(document.body.classList.contains('hide'))return
 const row=$('#list .item.B')||$('#list .item.A')
 if(row)row.scrollIntoView({block:'nearest'})
}
fitMenu.onchange=()=>openReview()
for(const [btn,d] of [[fitPrev,-1],[fitNext,1]])btn.onclick=()=>{
 fitMenu.selectedIndex=(fitMenu.selectedIndex+d+fitMenu.length)%fitMenu.length
 openReview()
}
for(const button of review.querySelectorAll('[data-review]'))button.onclick=()=>openReview(button.dataset.review)
function updateTrials(){
 const options=items.filter(a=>listed(a)&&!reviewKind(a)&&(a.repair||a.method==='smart'&&a.variant===2)&&a.url&&items.some(b=>b.id===a.parent&&b.url)).sort((a,b)=>Number(!!b.repair)-Number(!!a.repair))
 trials.hidden=filter!=='outfit'||options.length<2
 if(trials.hidden)return
 trialMenu.replaceChildren(new Option('以前の比較を開く',''),...options.map(a=>{
  const part=a.name.split(' ・')[0]
  const opt=new Option((a.repair?'R1｜':'案2｜')+part,a.id)
  opt.title=part+(a.repair?' の修正元とR1を比較':' の初版と案2を比較')
  return opt
 }))
 if(!solo&&!panels.some(p=>p.reference)&&options.some(a=>a.id===panels[1].a?.id&&a.parent===panels[0].a?.id))trialMenu.value=panels[1].a.id
}
trialMenu.onchange=()=>{if(trialMenu.value)compareVariant(items.find(a=>a.id===trialMenu.value));else updateTrials()}
for(const [button,step] of [[prevTrial,-1],[nextTrial,1]])button.onclick=()=>{
 const n=trialMenu.length-1
 trialMenu.selectedIndex=1+((trialMenu.selectedIndex||(step>0?0:1))-1+step+n)%n
 trialMenu.onchange()
}
// The standard library keeps its temporary drawings in this window.
function customArt(a){
 if(!a)return
 return a.referenceFile?{url:thumbnail(a),name:a.referenceFile}:localArt.get(a.id)
}
const localArt=new Map()
function clearPanel(p){
 p.token=Symbol()
 p.unload()
 p.a=null
 p.digest=p.ready=null
 p.busy=p.missing=false
 p.reference=p.geometryRef=p.fullPlate=false
 p.assemblyView=null
 p.el.classList.remove('sourcePanel','fringePanel')
 p.el.querySelector('.versionBadge')?.remove()
 p.el.querySelector('b').textContent=p.el.querySelector('b').title=''
 p.el.querySelector('small').textContent=p.stats.textContent=p.msg.textContent=''
 p.el.querySelector('.modes').hidden=p.r.domElement.hidden=true
}
// A previously loaded file was removed or renamed. Drop its scene and
// readiness but keep the id, so the same model reloads when it comes back.
function missingModel(p,a){
 p.token=Symbol()
 p.unload()
 if(a)p.a=a
 p.digest=p.ready=null
 p.busy=false;p.missing=true
 p.reference=p.geometryRef=p.fullPlate=false
 p.ref.classList.remove('on')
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
async function compareSource(model,full=false){
 const [a,b]=panels
 repairing=false
 ++reviewRequest
 pick(0)
 clearPanel(b)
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
 if(customArt(model))displayLocalArt(model)
 else if(model.part||model.artViews){
  b.a=model
  b.fullPlate=full
  b.showRef(0,!!(model.artViews||reviewKind(model)))
 }
 await loading
 if(request!==reviewRequest||repairing||solo||a.a?.id!==model.id||!a.root)return
 b.digest=a.digest
 const side=isPortrait(model)&&model.portraitRevision>=2&&model.art45?5:
  isCascade(model)&&!isPortrait(model)?3:model.plateFraction&&viewIndex<4?viewIndex:0
 portraitDetail=''
 if(isFringe(model)){fringeAll=isCascade(model)&&!isPortrait(model);fringeTips=false;portraitEyes=false}
 angle(side)
}
async function compareVariant(next,original=items.find(x=>x.id===next?.parent&&x.url)){
 if(!original?.url||!next?.url)return toast('比較するファイルがありません')
 repairing=true
 layout(false);pick(1)
 if(!linked)$('#link').click()
 if(spin)$('#spin').click()
 if(innerWidth<=920)document.body.classList.add('hide')
 await Promise.all([panels[0].load(original),panels[1].load(next)])
 if(panels[0].a?.id===original.id&&panels[1].a?.id===next.id)angle(0)
}
function avatarTake(part,kind){
 if(part==='Portrait'&&kind==='assembly'){
  return items.filter(a=>listed(a)&&a.avatar===part&&a.take===kind&&a.url)
   .sort((a,b)=>(b.portraitRevision||1)-(a.portraitRevision||1))[0]
 }
 if(part==='MaidTPose'&&kind==='adjusted'){
  const revision=items.find(a=>listed(a)&&a.avatar===part&&a.take===kind&&a.url&&a.previous)
  if(revision)return revision
 }
 return items.find(a=>listed(a)&&a.avatar===part&&a.take===kind&&a.url)
}
function maidVersions(){
 const current=avatarTake('MaidTPose','adjusted')
 const previous=current?.previous&&items.find(a=>a.id===current.previous&&a.url&&a.avatar==='MaidTPose')
 return {current,previous}
}
$('#maidProgress').onclick=()=>{
 const {current,previous}=maidVersions()
 if(previous)compareVariant(current,previous)
}
const isPortrait=a=>a?.avatar==='Portrait'
const isCascade=a=>a?.avatar==='Cascade'||isPortrait(a)
const isFringe=a=>a?.avatar==='Fringe'||isCascade(a)
let fringeAll=false,fringeTips=false,portraitEyes=false,portraitDetail=''
async function showAvatar(part){
 const model=avatarTake(part,'assembly')||avatarTake(part,'adjusted')||avatarTake(part,'tripo')
 if(!model)return
 if(model.plateFraction||isFringe(model))return compareArt(model)
 if(model.take!=='assembly'&&model.parent)return compareVariant(model)
 repairing=false
 pick(0);layout(true)
 if(spin)$('#spin').click()
 if(innerWidth<=920)document.body.classList.add('hide')
 await panels[0].load(model)
 if(panels[0].a===model&&panels[0].root)angle(0)
}
for(const b of document.querySelectorAll('#avatarTools [data-avatar]'))b.onclick=()=>showAvatar(b.dataset.avatar)
$('#avatarProgress').onclick=()=>compareVariant(avatarTake('Final','assembly'),avatarTake('Fit','assembly'))
$('#portraitProgress').onclick=async()=>{
 const newer=avatarTake('Likeness','assembly'),older=avatarTake('Final','assembly')
 await compareVariant(newer,older)
 if(!solo&&panels[0].a===older&&panels[1].a===newer&&panels.every(p=>p.root)){
  avatarZoom($('#avatarZooms [data-focus=front]'))
 }
}
function referenceModel(){
 const visible=panels[active]?.a
 if(visible?.artViews)return visible
 if(visible?.avatar==='BodyTPose'||(!solo&&panels.some(p=>p.a?.avatar==='BodyTPose')))return
 return avatarTake('Likeness','assembly')||avatarTake('Final','assembly')
}
$('#avatarSheet').onclick=()=>compareArt(referenceModel())
$('#fullPlate').onclick=()=>compareArt(referenceModel(),!panels[1].fullPlate)
function compareArt(final,full=false){
 if(!final?.artViews)return
 if(innerWidth<=920)document.body.classList.add('hide')
 return compareSource(final,full)
}
function avatarControls(){
 const final=avatarTake('Final','assembly'),fit=avatarTake('Fit','assembly')
 const [a,b]=panels
 const newer=avatarTake('Likeness','assembly'),guide=referenceModel()
 $('#fullPlate').hidden=!guide?.plateFraction
 $('#fullPlate').textContent=b.fullPlate&&b.reference?'パーツ設定画':'全身設定画'
 $('#avatarPortrait').hidden=!newer
 $('#tPoseVersions').hidden=!avatarTake('MaidTPose','adjusted')&&!avatarTake('BodyTPose','adjusted')
 const {current,previous}=maidVersions()
 $('#maidProgress').hidden=!previous
 $('#maidProgress').setAttribute('aria-pressed',String(!!previous&&!solo&&!a.reference&&!b.reference&&a.a===previous&&b.a===current))
 $('[data-avatar="Fringe"]').hidden=!avatarTake('Fringe','assembly')
 $('[data-avatar="Cascade"]').hidden=!avatarTake('Cascade','assembly')
 $('[data-avatar="Portrait"]').hidden=!avatarTake('Portrait','assembly')
 $('#hairVersions').hidden=!avatarTake('Fringe','assembly')&&!avatarTake('Cascade','assembly')&&!avatarTake('Portrait','assembly')
 $('#portraitProgress').hidden=!final||!newer
 $('#portraitProgress').setAttribute('aria-pressed',String(!solo&&!a.reference&&!b.reference&&a.a===final&&b.a===newer))
 $('#avatarSheet').hidden=!guide?.artViews
 $('#avatarSheet').title=guide?'四面図と「'+guide.name+'」を比較':''
 $('#avatarProgress').hidden=!final||!fit
 $('#avatarSheet').setAttribute('aria-pressed',String(!solo&&b.reference&&a.a===guide&&b.a===guide))
 $('#avatarProgress').setAttribute('aria-pressed',String(!solo&&a.a===fit&&b.a===final))
 const visible=solo?[panels[active]]:repairing?panels:[panels[0]]
 const fringe=visible.every(p=>isFringe(p.a))
 const cascade=visible.every(p=>isCascade(p.a))
 const portrait=visible.every(p=>isPortrait(p.a))
 setPortraitButtons(visible)
 $('#cascadePreview').hidden=!cascade
 if(cascade)for(const b of document.querySelectorAll('[data-flow]')){
  b.setAttribute('aria-pressed',String(Number(b.dataset.flow)===(visible.at(-1).flow||0)))
 }
 $('#fringePreview').hidden=!fringe
 if(fringe)for(const b of document.querySelectorAll('#fringePreview button')){
  b.setAttribute('aria-pressed',String(b.dataset.hairKey===(visible.at(-1).hairKey||'')))
 }
 const assembled=filter==='avatar'&&(fringe||visible.every(p=>p.a?.take==='assembly'&&!isFringe(p.a)))
 const maid=filter==='avatar'&&visible.every(p=>p.a?.avatar==='MaidTPose')
 $('#avatarZooms').hidden=!assembled&&!maid
 $('#mouseHint').hidden=assembled||maid
 for(const btn of document.querySelectorAll('#avatarZooms [data-fringe]')){
  const key=btn.dataset.fringe
  btn.hidden=!fringe||key==='eyes'&&!portrait||
   (key==='far'||key==='ear')&&(!portrait||!visible.every(p=>p.a.portraitRevision>=2&&p.a.art45))||
   (key==='tips'||key==='rear45')&&!cascade||
   (key==='rear45'?!visible.every(p=>p.a.artRear45):key.endsWith('45')&&!visible.every(p=>p.a.art45))
 }
 const dressed=visible.every(p=>['Likeness','Final','Optimized','Fit'].includes(p.a?.avatar))
 for(const btn of document.querySelectorAll('#avatarZooms [data-focus]')){
  btn.hidden=maid!==btn.hasAttribute('data-maid')||fringe||!dressed&&['waist','hand','shoe'].includes(btn.dataset.focus)
 }
}
function avatarZoom(button){
 const p=panels[active],cam=p.cam
 const maid=p.a?.avatar==='MaidTPose'
 if(!p.root||maid!==button.hasAttribute('data-maid')||!maid&&p.a?.take!=='assembly')return
 const bare=['Identity','Assembly'].includes(p.a.avatar)
 const height=bare?1.333:1.404
 const focus={
  sleeves:[0,-.024,.816,-.232,.422],cuffs:[0,-.023,.812,-.370,.217],
  neckline:[0,.026,.800,0,.265],flounce:[0,.012,.687,0,.237],hem:[0,0,.544,0,.427],
  front:[0,0,height,.018,.475],three:[0,0,height,.018,.49],
  hair:[3,0,bare?1.12:1.21,-.083,.9],
  waist:[0,0,.986,.036,.71],hand:[0,.26,.841,.009,.245],shoe:[0,0,.152,.017,.39]
 }
 const key=button.dataset.focus,[j,x,y,z,span]=focus[key]
 if(spin)$('#spin').click()
 angle(j)
 p.assemblyView=null
 const target=p.root.localToWorld(new T.Vector3(x,y,z))
 const dir=key==='three'?new T.Vector3(1,0,1):new T.Vector3(0,0,j===3?-1:1)
 const turn=maid&&!(solo?[p]:panels).some(q=>q.reference)
 if(turn&&key==='cuffs')dir.set(.83,.36,1)
 if(turn&&key==='sleeves')dir.set(.20,.11,1)
 cam.position.copy(dir.setLength(5)).add(target)
 p.orbit.target.copy(target)
 cam.zoom=2.28/(p.root.scale.x*span)
 if(maid){
  const w=p.stage.clientWidth,h=p.stage.clientHeight
  if(w&&h)cam.zoom*=Math.min(w,1.35*h)/Math.min(w,h)
 }
 cam.updateProjectionMatrix();p.orbit.update();p.dirty=true;mirror(p)
 button.classList.add('on')
 if(dir.x)$('#angles button').classList.remove('on')
}
for(const b of document.querySelectorAll('#fringePreview button'))b.onclick=()=>{
 // Local comparison only. A reload restores the unmodified bind pose.
 for(const p of panels){
  if(!isFringe(p.a)||!p.root)continue
  p.hairKey=b.dataset.hairKey
  poseFringe(p)
 }
 avatarControls()
}
function poseFringe(p){
  p.root.traverse(m=>{
   const keys=m.morphTargetDictionary
   if(!keys||!m.morphTargetInfluences)return
   for(const [key,i] of Object.entries(keys)){
    if(key.startsWith('Fringe.'))m.morphTargetInfluences[i]=Number(key===p.hairKey)
   }
  })
  p.dirty=true
}
// The two gaze pivots are independent. Use exactly one blink per eye,
// and at most one lip shape, even after changing direction or camera.
function neutralPortrait(){
 return {LeftEye:'centre',RightEye:'centre',target:'both',lids:'open',mouth:'rest',expression:'rest',bare:false}
}
function posePortrait(p){
 const s=p.portrait,weights={}
 if(s.lids==='shut'||s.lids==='half')weights.eye_close=s.lids==='shut'?1:.5
 if(s.lids==='L'||s.lids==='R')weights['eye_close_'+s.lids]=1
 if(s.lids==='smile')weights.eye_smile_L=weights.eye_smile_R=1
 if(s.expression==='worry')weights.brow_worry=1
 if(s.expression==='brow')weights.brow_up_L=weights.brow_up_R=1
 if(s.mouth!=='rest')weights[s.mouth]=1
 else if(s.expression==='smile')weights.smile=1
 p.root.traverse(m=>{
  if(m.isBone&&(m.name==='LeftEye'||m.name==='RightEye')){
   m.userData.portraitRest??=m.quaternion.clone()
   m.quaternion.copy(m.userData.portraitRest)
   const [yaw,pitch]={left:[-8,0],right:[8,0],centre:[0,0],up:[0,6],down:[0,-6]}[s[m.name]]
   m.rotateZ(T.MathUtils.degToRad(yaw));m.rotateX(T.MathUtils.degToRad(-pitch))
  }
  if(!m.isMesh)return
  m.visible=!s.bare||m.userData.original?.name?.startsWith('Portrait')
  if(m.userData.original?.name==='Portrait | Contour')m.visible=p.current===0
  if(!m.morphTargetDictionary)return
  for(const [key,index] of Object.entries(m.morphTargetDictionary)){
   if(!key.startsWith('Fringe.'))m.morphTargetInfluences[index]=weights[key]||0
  }
 })
 p.root.updateMatrixWorld(true);p.dirty=true
}
function setPortraitButtons(visible){
 const on=visible.every(p=>isPortrait(p.a))
 const el=$('#portraitPreview')
 el.hidden=!on
 if(!on)return
 const s=visible.at(-1).portrait||neutralPortrait()
 $('#gazeTarget').value=s.target
 const gaze=s.target!=='both'?s[s.target]:s.LeftEye===s.RightEye?s.LeftEye:''
 for(const key of ['gaze','lids','mouth','expression']){
  for(const b of el.querySelectorAll('[data-'+key+']'))b.setAttribute('aria-pressed',String(b.dataset[key]===(key==='gaze'?gaze:s[key])))
 }
 $('#faceOnly').setAttribute('aria-pressed',String(s.bare))
}
function updatePortrait(event){
 const button=event.target.closest('button, select')
 if(!button)return
 const {gaze,lids,mouth,expression}=button.dataset
 for(const p of panels){
  if(!isPortrait(p.a)||!p.root)continue
  const s=p.portrait
  if(button.id==='faceReset')p.portrait=neutralPortrait()
  else if(button.id==='gazeTarget')s.target=button.value
  else if(button.id==='faceOnly')s.bare=!s.bare
  else if(gaze){
   for(const eye of ['LeftEye','RightEye'])if(s.target==='both'||s.target===eye)s[eye]=gaze
  }else if(lids)s.lids=lids
  else if(mouth)s.mouth=mouth
  else if(expression){
   if(s.lids==='smile')s.lids='open'
   s.expression=s.expression===expression?'rest':expression
   if(s.expression==='smile')s.lids='smile'
  }
  posePortrait(p)
 }
 avatarControls()
}
$('#portraitPreview').addEventListener('click',e=>{if(e.target.closest('button'))updatePortrait(e)})
$('#gazeTarget').addEventListener('change',updatePortrait)
// Preview the two poses measured by cascade_motion.py. Restore the bind
// quaternion before every change so repeated clicks never accumulate.
for(const b of document.querySelectorAll('#cascadePreview [data-flow]'))b.onclick=()=>{
 const t=Number(b.dataset.flow)
 for(const p of panels){
  if(!isCascade(p.a)||!p.root)continue
  p.flow=t
  poseFlow(p,t)
 }
 avatarControls()
}
function poseFlow(p,t){
  p.root.traverse(m=>{
   if(!m.isBone)return
   const match=/^Back(?:Center|Outer|Inner)0([1-4])[LR]?$/.exec((m.userData.name||m.name).replaceAll('.',''))
   if(!match)return
   const i=Number(match[1])-1
   m.userData.flowRest??=m.quaternion.clone()
   m.quaternion.copy(m.userData.flowRest)
   if(t){
    m.rotateX(T.MathUtils.degToRad([.45,.9,1.1,.8][i]))
     // Match the direction seen from behind the avatar, the opening view.
     m.rotateZ(T.MathUtils.degToRad(-t*[-1.9,-1.45,1.35,1.7][i]))
   }
  })
  p.root.updateMatrixWorld(true)
  p.dirty=true
}
for(const b of document.querySelectorAll('#avatarZooms [data-focus]'))b.onclick=()=>avatarZoom(b)
for(const b of document.querySelectorAll('#avatarZooms [data-fringe]'))b.onclick=()=>{
 const key=b.dataset.fringe
 const cascade=isCascade(panels[active].a)
 const detail=key==='far'||key==='ear'
 if(detail)portraitDetail=portraitDetail===key?'':key
 else if(key!=='left45'&&key!=='right45')portraitDetail=''
 fringeTips=key==='tips'
 portraitEyes=key==='eyes'
 fringeAll=key==='all'||key==='rear45'||fringeTips
 if(spin)$('#spin').click()
 const keep=viewIndex<4||viewIndex===7&&fringeAll
 if(detail){
  const right=viewIndex===6||viewIndex===2
  const side=key==='ear'&&(viewIndex===1||viewIndex===2)
  angle(side?viewIndex:right?6:5)
  return
 }
 angle(key==='left45'?5:key==='right45'?6:key==='rear45'?7:
       cascade&&(key==='face'||key==='eyes')&&viewIndex>=3?0:cascade&&fringeAll&&![1,2,3,7].includes(viewIndex)?3:keep?viewIndex:0)
}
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
 btn.disabled=savingAdoption
 btn.onclick=e=>{e.stopPropagation();choosePart(a)}
 return btn
}
function choosePart(a){
 if(savingAdoption)return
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
 $('[data-filter=avatar]').hidden=!items.some(a=>listed(a)&&a.avatar)&&filter!=='avatar'
 $('#avatarTools').hidden=filter!=='avatar'
 avatarControls()
 for(const b of document.querySelectorAll('#avatarTools [data-avatar]')){
  const part=b.dataset.avatar
  b.disabled=!items.some(a=>listed(a)&&a.avatar===part&&a.url)
  const showing=solo?panels[active].a?.avatar===part:panels.every(p=>p.a?.avatar===part)||
   (part==='BodyTPose'&&panels.some((p,i)=>p.a?.avatar===part&&p.a.parent===panels[1-i].a?.id))
  const reviewing=part==='MaidTPose'&&$('#maidProgress').getAttribute('aria-pressed')==='true'
  b.setAttribute('aria-pressed',String(showing&&!reviewing))
 }
 $('#adoptCount').textContent=items.filter(x=>listed(x)&&x.adopted).length
 $('#assemblyCount').textContent=items.filter(a=>a.build&&listed(a)).length
 if(persistent){
  $('[data-filter=assembly]').hidden=filter!=='assembly'&&!items.some(a=>a.build)
  $('[data-filter=outfit]').hidden=!items.some(a=>a.part)
 }
 for(const p of panels){
  const heading=p.el.querySelector('.heading')
  if(p.i===1&&!repairing){
   artButton.hidden=!panels[0].a||panels[0].missing
   artButton.textContent=p.reference?'設定画を変更':'設定画を開く'
   restoreArt.hidden=!customArt(panels[0].a)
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
    intro.innerHTML=icon('box')+'<b>最初のモデルを追加</b><small>GLB・FBX をここにドロップするか、<br>ファイルを選んで Models にコピーします。</small><button class="workPrimary">'+icon('folder-open')+'ファイルを選ぶ</button>'
    intro.querySelector('button').onclick=()=>$('#open').click()
    p.msg.replaceChildren(intro)
   }
   p.el.querySelector('.modes').hidden=true
   p.r.domElement.hidden=true
  }
  for(const b of heading.querySelectorAll('button:not(.letter,.adopt,#openArt,#restoreArt)'))b.disabled=!p.a
  heading.querySelector('.adopt')?.remove()
  const item=p.a&&!p.a.file&&items.find(x=>x.id===p.a.id)
  if(!p.reference&&item?.url&&item.take!=='assembly')heading.querySelector('.push').after(adoptButton(item))
 }
 comparisons.hidden=!repairing||filter!=='outfit'
 updateTrials()
 updateReview()
 const q=$('#search').value.trim().toLowerCase()
 const scope=all.filter(a=>hidden?!listed(a):listed(a)&&(filter==='local'?storedModel(a):filter==='assembly'?a.build:filter=='adopted'?a.adopted:filter=='3d'?a.url:filter=='avatar'?a.avatar:filter=='outfit'?a.part:filter=='fav'?fav.has(a.id):true))
 if(filter==='local')scope.sort((a,b)=>parseInt(b.fileVersion||'0',16)-parseInt(a.fileVersion||'0',16))
 if(filter==='avatar')scope.sort((a,b)=>a.displayOrder-b.displayOrder)
 if(filter==='assembly')scope.sort((a,b)=>b.build.order-a.build.order||b.id.localeCompare(a.id,'ja',{numeric:true}))
 const subset=versions.filter(scope,filter)
 groups.options(subset)
 const latest=latestRevision()
 const rows=subset.filter(a=>groups.visible(a)&&[title(a),a.name,a.build?.label,a.build?.step,versions.info(a)?.label,a.frill==='frillRetopo'?'リトポロジー':a.repair?'C++修正版':'',reviewKind(a)===latest?'最新':'',groups.category(a),a.part,a.id,a.type,types[a.type],a.version].join(' ').toLowerCase().includes(q))
 assembly.sync(rows,filter==='assembly')
 visibleItems=rows
 groups.show(rows)
 $('#count').textContent=rows.length+' 件'
 $('#list').replaceChildren()
 for(const a of rows){
 const row=document.createElement('div'),letters=filter==='assembly'?[]:panels.filter(p=>p.a?.id==a.id&&!p.el.hidden&&!p.reference).map(p=>p.letter)
 row.className='item '+(letters[0]||'');row.tabIndex=0;row.role='button';row.title=title(a)+'\n'+a.id+'\n'+(a.version||'')
 if(filter==='assembly'){
  row.classList.toggle('buildSelected',assembly.chosen(a))
  row.setAttribute('aria-current',String(assembly.chosen(a)))
 }
 row.innerHTML=(a.pic?'<img loading="lazy" src="'+esc(thumbnail(a))+'" alt="">':'<div class="thumb">'+icon(a.url?'box':'image-off')+'</div>')+'<div><b>'+esc(filter==='assembly'?a.build.step+'　'+(names[a.id]||a.build.label):partTitle(a))+'</b><div class="modelActions"><small>'+esc(types[a.type]||a.type)+' · '+(a.url?a.ext:a.pic?'画像':'情報のみ')+'</small></div></div><button title="お気に入り" class="'+(fav.has(a.id)?'fav':'')+'">'+icon('star')+'</button>'+(letters.length?'<span class="tag">'+letters.join('/')+'</span>':'')
 row.onclick=()=>{
  if(filter==='assembly')assembly.select(a)
  else selectModel(a)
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
 const badge=versions.badge(a)
 if(badge){
  row.dataset.revision=badge.dataset.revision
  row.title=badge.textContent+'　'+row.title
 }
 groups.decorate(row,a,badge)
 const actions=row.querySelector('.modelActions'),small=actions.querySelector('small')
 if(a.missing)small.textContent='ファイル未取得'
 else if(badge)small.hidden=true
 if((a.url&&!a.file||a.adopted)&&a.take!=='assembly'&&$('#bulk').hidden){
  actions.append(adoptButton(a))
  if(a.adopted)row.classList.add('selectedPart')
 }
 if(a.part&&!a.repair&&host&&$('#bulk').hidden){
 const again=document.createElement('button')
 again.className='again';again.textContent='再生成';again.title=title(a)+'を再生成'
 again.onclick=e=>{e.stopPropagation();confirmGeneration(a)}
 small.after(again)
 }
 if(a.parent&&a.url&&$('#bulk').hidden){
 const compare=document.createElement('button')
 compare.className='compareVariant';compare.textContent=a.frill?'設定画と比較':a.take==='assembly'?'前工程と比較':a.avatar?'Tripoと比較':a.mtoon?'着色前と比較':a.repair?'修正元と比較':'元モデルと比較'
 compare.onclick=e=>{e.stopPropagation();if(reviewKind(a))openReview(a.frill?'shape':'original',a.id);else compareVariant(a)}
 if(a.repair)actions.prepend(compare);else actions.append(compare)
 }
 $('#list').append(row)
 }
 if(persistent&&!all.length)$('#list').innerHTML='<div class="empty">この作業にはまだモデルがありません。</div>'
 else if(!rows.length)$('#list').innerHTML='<div class="empty">'+(hidden&&!subset.length?'非表示にした項目はありません。':filter==='local'&&!subset.length?'Models フォルダに GLB・FBX を保存すると、ここに表示されます。':filter==='adopted'&&!subset.length?'採用したモデルはまだありません。衣装や3Dの一覧で「採用」を押すと、ここに表示されます。':'該当するモデルがありません')+'</div>'
 icons()
}
function pick(i){if(!repairing)i=0;active=i;panels.forEach((p,j)=>p.el.classList.toggle('active',i==j))}
function mirror(p){
 if(p.geometryRef&&p.a?.artViews)p.fitImage()
 if(!linked||solo||copying)return
 copying=true
 const b=panels[1-p.i]
 b.assemblyView=p.assemblyView
 b.cam.position.copy(p.cam.position);b.cam.up.copy(p.cam.up);b.orbit.target.copy(p.orbit.target);b.cam.zoom=p.cam.zoom;b.cam.updateProjectionMatrix();b.orbit.update()
 if(b.geometryRef&&b.a?.artViews)b.fitImage()
 copying=false
}
const draco=new DRACOLoader().setDecoderPath('/node_modules/three/examples/jsm/libs/draco/')
const modes=[['palette','質感'],['box','形状'],['waypoints','ワイヤー'],['bone','骨格']]
function release(o){
 const all=new Set()
 o?.traverse(m=>{m.geometry?.dispose();m.skeleton?.dispose();if(m.material)for(const mat of [m.userData.original||m.material].flat())all.add(mat)})
 const textures=new Set()
 all.forEach(mat=>{
  for(const t of [...Object.values(mat),mat.map,mat.shadeMultiplyTexture,mat.shadingShiftTexture])if(t?.isTexture)textures.add(t)
  mat.dispose()
 })
 textures.forEach(t=>t.dispose())
}
class Panel{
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
 this.ref=document.createElement('button')
 this.ref.textContent='元絵'
 this.ref.title='この欄を元の四面図に切り替え'
 this.ref.hidden=true
 find('.modes').append(this.ref)
 this.ref.onclick=()=>{pick(i);if(this.reference)this.mode(this.current);else{this.showRef(0);angle(0)}}
 buttons[3].onclick=()=>{if(!this.root)return;let q=new T.Quaternion().setFromAxisAngle(new T.Vector3(0,1,0),Math.PI/2);this.root.position.applyQuaternion(q);this.root.quaternion.premultiply(q);this.dirty=true}
 const r=this.r=new T.WebGLRenderer({antialias:true,alpha:true,preserveDrawingBuffer:true})
 r.setPixelRatio(Math.min(2,devicePixelRatio));this.stage.append(r.domElement)
 this.scene=new T.Scene();this.cam=new T.OrthographicCamera(-1,1,1,-1,.01,100);this.cam.position.z=5
 const key=new T.DirectionalLight(0xfff7f0,1.85),rim=new T.DirectionalLight(0xdbe5ff,1.7)
 key.position.set(4,6,4);rim.position.set(-4,2,-3);const fill=new T.DirectionalLight(0xfffaff,.68);fill.position.set(-1,0,4);this.scene.add(new T.HemisphereLight(0xffffff,0xb3b5d3,1.8),key,rim,fill)
 this.normalLights=this.scene.children.filter(o=>o.isLight)
 this.lightBase=this.normalLights.map(o=>o.intensity)
 this.toonRig=toonLights();this.toonRig.visible=false;this.scene.add(this.toonRig)
 this.orbit=new OrbitControls(this.cam,r.domElement);this.orbit.minZoom=.2;this.orbit.maxZoom=30
 this.stage.addEventListener('wheel',()=>pick(i),{passive:true})
 this.orbit.addEventListener('start',()=>{
  this.assemblyView=null
  if(this.a?.take!=='assembly'&&this.a?.avatar!=='MaidTPose')return
  for(const button of document.querySelectorAll('#avatarZooms button.on')){
   button.classList.remove('on')
   if(button.dataset.fringe)button.setAttribute('aria-pressed','false')
  }
 })
 this.orbit.addEventListener('change',()=>{this.dirty=true;mirror(this)})
 this.clay=new T.MeshStandardMaterial({color:0xc2c7db,roughness:.75,side:T.DoubleSide})
 this.wire=new T.MeshBasicMaterial({color:0x394568,wireframe:true})
 this.ghost=new T.MeshBasicMaterial({color:0x7481a6,transparent:true,opacity:.14,depthWrite:false})
 new ResizeObserver(()=>this.size()).observe(this.stage)
 }
 size(){
 const w=this.stage.clientWidth,h=this.stage.clientHeight;if(!w||!h)return
 // Render fine line work above CSS resolution. Keep a bounded drawing
 // buffer in side-by-side view, and avoid reallocation on repeated layouts.
 const base=Math.min(2,devicePixelRatio)
 const ratio=this.a?.take==='assembly'?Math.max(base,Math.min(2,Math.sqrt(2850000/(w*h)))):base
 const canvas=this.r.domElement
 if(canvas.width!==Math.floor(w*ratio)||canvas.height!==Math.floor(h*ratio)||this.r.getPixelRatio()!==ratio)
  this.r.setDrawingBufferSize(w,h,ratio)
 const k=1.14/Math.min(w,h)
 if(this.assemblyView!=null&&this.root&&this.a?.take==='assembly'){
  const {panel,side}=this.assemblyView
  this.cam.zoom=assemblyZoom(panel,side,w,h)
 }
 Object.assign(this.cam,{left:-w*k,right:w*k,top:h*k,bottom:-h*k});this.cam.updateProjectionMatrix();this.dirty=true
 this.fitImage()
 }
 fitImage(){
 const img=this.stage.querySelector('.geometryImage')
 if(!this.geometryRef||!img||!img.naturalWidth)return
 const w=this.stage.clientWidth,h=this.stage.clientHeight
 const modelRoot=this.root||panels[0].root
 if(this.a.artViews&&modelRoot){
  if(this.a.plateFraction){
   const face=this.a.avatar==='RestartHead',j=this.sourceIndex
   const [x,y,span]=!this.fullPlate?[.5,.5,this.a.plateFraction]:
    face?[[100,55,58],[302-200,52,54],[98,52,54],[100,55,58]][j].map((n,i)=>n/(i?440:200)):
    [[100,119,188],[84,109,174],[116,109,174],[100,119,188]][j].map((n,i)=>n/(i?440:200))
   this.cam.updateMatrixWorld()
   const anchor=new T.Vector3().project(this.cam)
   const py=2*h*this.cam.zoom/((this.cam.top-this.cam.bottom)*span),px=py*img.naturalWidth/img.naturalHeight
   Object.assign(img.style,{width:px+'px',height:py+'px',left:((1+anchor.x)*w/2-px*x)+'px',top:((1-anchor.y)*h/2-py*y)+'px'})
   return
  }
  // Each reference is an orthographic plate. Its scale and vertical offset
  // are the same as in the artist's scene, including the two side views.
  const diagonal=this.sourceIndex>4
  const rear=this.sourceIndex===7
  const {height,center,centerX=0}=rear?this.a.artRear45:diagonal?this.a.art45:this.a.artViews[this.sourceIndex]
  this.cam.updateMatrixWorld()
  const anchor=modelRoot.localToWorld(new T.Vector3(0,center,0)).project(this.cam)
  const py=height*modelRoot.scale.x*h*this.cam.zoom/(this.cam.top-this.cam.bottom)
  const px=py*img.naturalWidth/img.naturalHeight
  // At 45° the left camera sees the right-facing portrait on the right half.
  // Keep both offsets in screen space, independent of the model's orbit target.
  // The supplementary sheet has different local landmarks. Pan its crop
  // to the selected feature, retaining the same scale in both panels.
  const detail=diagonal&&!rear&&isPortrait(this.a)&&this.a.portraitRevision>=2?portraitDetail:''
  const focusX=detail==='far'?centerX-.0072:centerX
  const focusY=detail==='ear'?-.0056*py/height:0
  const offset=diagonal&&!rear?(this.sourceIndex===5?1:-1)*(focusX*py/height-px/4):centerX*py/height
  Object.assign(img.style,{width:px+'px',height:py+'px',left:((1+anchor.x)*w-px)/2+offset+'px',top:((1-anchor.y)*h-py)/2+focusY+'px'})
  return
 }
 if(!this.a.framing)return
 const {span,centres}=this.a.framing,[x,y]=centres[this.sourceIndex]
 const scale=Math.min(w,h)/(1.14*span)
 Object.assign(img.style,{width:img.naturalWidth*scale+'px',height:img.naturalHeight*scale+'px',left:w/2-scale*x+'px',top:h/2-scale*y+'px'})
 }
 heading(){
 const source=this.geometryRef
 this.el.classList.toggle('sourcePanel',!!source)
 this.el.classList.toggle('fringePanel',isFringe(this.a))
 this.el.querySelector('.versionBadge')?.remove()
 const badge=!this.reference&&versions.badge(this.a)
 if(badge)this.el.querySelector('.letter').after(badge)
 const name=this.el.querySelector('b')
 name.title=source&&this.a.artViews?'ライカ　元絵四面図':source?this.a.name.split(' ・')[0]+(this.a.mtoon?' ・元絵四面図':' ・形状四面図'):title(this.a)
 if(source&&this.sourceIndex>4)name.title='ライカ　補助設定画'
 name.textContent=badge?partTitle(this.a):name.title
 if(name.title!==name.textContent){
  const suffix=document.createElement('span')
  suffix.className='versionSuffix'
  suffix.textContent=name.title.slice(name.textContent.length)
  name.append(suffix)
 }
 this.el.querySelector('small').textContent=this.reference?'PNG':(badge?'':this.a.method==='smart'?'Smart Mesh P2 · ':this.a.part?'HD v3.1 · ':'')+(this.a.ext||'Tripo')
 }
 showRef(j,geometry=false){
 if(!(this.a.part||this.a.artViews)||(!this.root&&(repairing||!this.i)))return
 this.reference=true
 this.sourceIndex=j
 if(!geometry)localStorage.removeItem(pref('wardrobeReview'))
 this.geometryRef=geometry
 this.heading()
 this.r.domElement.hidden=true
 this.buttons.forEach(b=>b.classList.remove('on'))
 this.ref.classList.add('on')
 let img=this.stage.querySelector('img')||new Image()
 img.classList.toggle('geometryImage',geometry)
 img.removeAttribute('style')
 img.onload=()=>this.fitImage()
 img.onerror=()=>{
  if(!repairing&&this.i&&this.stage.contains(img)){
   clearPanel(this)
   list()
   this.msg.textContent='設定画を読み込めませんでした'
  }
 }
 const shapeOnly=geometry&&!this.a.mtoon&&!this.a.artViews
 const views=this.a.plateFraction&&this.fullPlate?avatarTake('Final','assembly')?.artViews:this.a.artViews
 if(j>4){
  img.style.clipPath=j===5?'inset(0 0 0 50%)':'inset(0 50% 0 0)'
  img.src=(j===7?this.a.artRear45:this.a.art45).path
  img.alt='補助設定画 '+(j===7?'後ろ45°':j===5?'左45°':'右45°')
 }else{
  img.src=views?.[j]?.path||'thumbs/'+(shapeOnly?'Geometry/':'')+this.a.part+'_'+['Front','Left','Right','Back'][j]+'.png'
  img.alt=(shapeOnly?'形状四面図':'元絵')+' '+['正面','左側','右側','背面'][j]
 }
 this.stage.append(img)
 this.stats.textContent=img.alt+'　｜　下の方向ボタンで切り替え'
 list()
 }
 mode(j){
 if(!this.root)return
 if(j==3&&!this.bones){toast('このモデルにはボーンがありません');return}
 if(this.reference){
 localStorage.removeItem(pref('wardrobeReview'))
 this.reference=false;this.geometryRef=false;this.heading();this.ref.classList.remove('on');this.stage.querySelector('img')?.remove()
 this.r.domElement.hidden=false;this.stats.innerHTML=this.details
 list()
 }
 this.current=j
 this.toonRig.visible=this.useMToon&&j===0
 const cloth=this.a?.avatar==='MaidTPose'
 this.r.domElement.style.background=cloth?'radial-gradient(ellipse at 50% 43%,#adb7c7,#8d99ad)':''
 this.normalLights.forEach((light,i)=>{
  light.visible=!this.toonRig.visible
  light.intensity=this.lightBase[i]*(cloth&&j===0 ? .72 : 1)
 })
 this.buttons.forEach((b,k)=>b.classList.toggle('on',k==j))
 this.root.traverse(m=>{
  if(!m.isMesh)return
  m.material=[m.userData.original,this.clay,this.wire,this.ghost][j]
  if(m.userData.original?.name==='Portrait | Contour')m.visible=j===0
 })
 if(this.helper)this.helper.visible=j==3
 this.dirty=true
 }
 unload(){
 if(this.root){this.scene.remove(this.root);release(this.root);this.root=null}
 if(this.helper){this.scene.remove(this.helper);this.helper.dispose();this.helper=null}
 this.stage.querySelector('img')?.remove()
 this.midpoints=this.fitZoom=null
 }
 async load(a,transient=false,updating=false){
 if(!a||this.i&&!repairing)return
 localStorage.removeItem(pref('astraBlank'))
 const token=this.token=Symbol()
 this.busy=true
 if(!updating){
 this.hairKey=''
 this.ready=null
 this.missing=false
 this.portrait=neutralPortrait()
 this.flow=0
 this.assemblyView=null
 localStorage.removeItem(pref('wardrobeReview'))
 this.reference=false;this.geometryRef=false;this.ref.hidden=!a.part;this.ref.classList.remove('on')
 this.a=a;this.heading();list();if(!a.file&&!transient)localStorage[pref('panel'+this.i)]=a.id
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
 try{
 const manager=new T.LoadingManager()
 manager.setURLModifier(u=>u.startsWith('blob:')||u.startsWith('data:')||u.startsWith('/node_modules/')||u===a.url?u:'')
 manager.onLoad=()=>this.dirty=true
 const bytes=a.file?await a.file.arrayBuffer():await fetch(a.url,{cache:'no-store'}).then(r=>{if(!r.ok)throw Error('file');return r.arrayBuffer()})
 if(token!=this.token)return
 if(updating&&bytes.byteLength!==a.size)throw Error('書き込み中')
 const digest=crypto.subtle?.digest('SHA-256',bytes).then(buffer=>Array.from(new Uint8Array(buffer),b=>b.toString(16).padStart(2,'0')).join('')).catch(()=>null)
 let o=a.ext=='FBX'?parseWardrobeFBX(manager,bytes,a):(await withMToon(new GLTFLoader(manager)).setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder).parseAsync(bytes,'')).scene
 if(token!=this.token){release(o);return}
 const group=new T.Group();group.add(o);if((a.part&&!a.mtoon)||a.ext=="FBX"&&(a.type!="local"||a.avatar))group.rotation.y=-Math.PI/2;group.updateMatrixWorld(true)
 let useMToon=false
 let faces=0,bones=0,textures=new Set()
 o.traverse(m=>{
 if(m.isBone)bones++
 if(!m.isMesh)return
 let g=m.geometry;faces+=(g.index||g.attributes.position).count/3
 if(!g.attributes.normal)g.computeVertexNormals()
 m.userData.original=m.material
 for(let mat of [m.material].flat()){
  if(mat.map)textures.add(mat.map.source||mat.map)
  if(hasToon(mat)){
   useMToon=true
   // The MToon outline uses the reverse side of the original surface.
   for(const map of [mat.map,mat.shadeMultiplyTexture,mat.shadingShiftTexture])if(map)map.anisotropy=a.take==='assembly'?8:4
   }else if(mat.name!=='Portrait | Contour')mat.side=T.DoubleSide
 }
 })
 if(a.mtoon&&(!useMToon||!textures.size)){release(group);throw Error('MToon or base texture missing')}
 const box=new T.Box3().setFromObject(group,true),extent=Math.max(...box.getSize(new T.Vector3()).toArray())
 if(!faces||!Number.isFinite(extent)||!extent){release(group);throw Error('empty')}
 group.scale.setScalar(2/extent);group.position.copy(box.getCenter(new T.Vector3())).multiplyScalar(-2/extent)
 // A writer can briefly leave the new file incomplete. Keep the previous
 // scene and controls intact until parsing and validation have succeeded.
 const ref=updating&&this.reference,geometry=this.geometryRef
 const previousMode=updating&&this.root?this.current:null
 if(updating){
  if(this.root){
   const delta=this.root.quaternion.clone().multiply(group.quaternion.clone().invert())
   group.position.applyQuaternion(delta);group.quaternion.copy(this.root.quaternion)
  }
  this.unload()
  this.a=a;this.reference=false;this.geometryRef=false;this.ref.hidden=!a.part;this.ref.classList.remove('on')
  this.heading()
 }
 this.useMToon=useMToon;this.digest=digest;watchDigest(this,digest)
 this.root=group;this.scene.add(group);group.updateMatrixWorld(true)
 if(reviewKind(a)&&a.angles){
  const dims=new T.Box3().setFromObject(group,true).getSize(new T.Vector3())
  let span=Math.max(dims.x,dims.z)
  const v=new T.Vector3()
  this.midpoints=a.angles.map((deg,j)=>{
   const rad=deg*Math.PI/180,cos=Math.cos(rad),sin=Math.sin(rad)
   let lo=Infinity,hi=-Infinity
   group.traverse(obj=>{if(obj.isMesh){
    const positions=obj.geometry.attributes.position
    for(let i=0;i<positions.count;i++){
     v.fromBufferAttribute(positions,i).applyMatrix4(obj.matrixWorld)
     const y=cos*v.y-sin*(j===0?v.z:j===1?-v.x:j===2?v.x:-v.z)
     lo=Math.min(lo,y);hi=Math.max(hi,y)
    }
   }})
   span=Math.max(span,hi-lo)
   return (hi+lo)/2
  })
  this.fitZoom=2/span
 }
 this.bones=bones
 if(bones){this.helper=new T.SkeletonHelper(group);this.helper.material.depthTest=false;this.helper.renderOrder=10;this.scene.add(this.helper)}
 const size=a.size<1048576?['KB',(a.size/1024).toFixed(1)]:['MB',(a.size/1048576).toFixed(1)]
 this.stats.innerHTML=[['三角形',Math.round(faces).toLocaleString()],['カラー画像',textures.size],['ボーン',bones],size].map(([k,n])=>'<span><b>'+n+'</b>'+k+'</span>').join('')
 const poly=a.polygons
 if(a.take==='assembly'&&a.editQuads&&this.useMToon){
  const summary=document.createElement('div')
  summary.className='polygonSummary'
  summary.textContent='MToon 1.0　｜　Angelo版　四角形 '+a.editQuads.toLocaleString()+'面'
  this.stats.append(summary)
 }
 if(a.mtoon&&this.useMToon){
  const summary=document.createElement('div')
  summary.className='polygonSummary'
  summary.textContent='MToon 1.0　'+a.textureSize+' × '+a.textureSize+'　｜　R3 四角形 '+a.sourceQuads.toLocaleString()+'面'
  this.stats.append(summary)
 }
 if(poly){
  const limit=a.face_limit
  const summary=document.createElement('div')
  summary.className='polygonSummary'
  summary.textContent='FBX '+poly.faces.toLocaleString()+'面（四角形 '+poly.quads.toLocaleString()+'・三角形 '+poly.triangles.toLocaleString()+'）'
  if(limit)summary.textContent+='　'+(poly.faces>limit?'上限超過':'上限')+' '+limit.toLocaleString()
  if(limit&&poly.faces>limit)summary.style.color='#ad3908'
  if(a.editBase)summary.textContent+='　修正ベース'
  if(a.frill==='frillRetopo'&&a.meshNote){
   const note=document.createElement('span')
   note.style.color='#a4490e'
   note.textContent='　'+a.meshNote
   summary.append(note)
  }
  this.stats.append(summary)
 }
 this.details=this.stats.innerHTML
 this.msg.textContent='';this.el.querySelector('.modes').hidden=false;this.r.domElement.hidden=false;this.size()
 this.mode(previousMode!=null&&(previousMode!==3||bones)?previousMode:textures.size||a.previewMaterials||a.take==='assembly'?0:1)
 const restored=this.missing;this.busy=this.missing=false;this.ready=a;if(!updating)list()
 if(updating){
  if(this.hairKey&&isFringe(a))poseFringe(this)
  if(this.flow&&isCascade(a))poseFlow(this,this.flow)
  if(isPortrait(a))posePortrait(this)
  if(ref)this.showRef(this.sourceIndex,geometry)
  if(!repairing&&!solo&&!this.i&&panels[1].reference){
   const b=panels[1]
   b.a=a;b.digest=digest
   if(!customArt(a))b.showRef(b.sourceIndex,b.geometryRef)
  }else if(restored&&!repairing&&!solo&&!this.i&&!panels[1].a){
   if(customArt(a)){displayLocalArt(a);panels[1].digest=digest}
   else if(a.part||a.artViews){
    panels[1].a=a
    panels[1].showRef(0,!!(a.artViews||reviewKind(a)))
    panels[1].digest=digest
   }
  }
  list()
 }
 }catch(e){
  if(token!==this.token)return
  this.busy=false
  if(updating)throw e
  console.warn(e.message);preview('3D読込失敗 · 単体のGLBまたはFBXをお試しください')
 }
 }
}
const panels=[new Panel(0),new Panel(1)]
const artButton=document.createElement('button'),restoreArt=document.createElement('button')
const artFile=document.createElement('input')
artButton.id='openArt'
artButton.title=persistent?'この作業の References に設定画をコピーします':'このモデルに手元の設定画を表示します。アプリを閉じると元に戻ります'
restoreArt.textContent=persistent?'解除':'元に戻す'
restoreArt.title=persistent?'保存した画像を残してモデルとの関連付けを外します':'元の設定画に戻します'
restoreArt.id='restoreArt'
artFile.type='file'
artFile.accept='image/png,image/jpeg,image/webp'
artFile.hidden=true
panels[1].el.querySelector('.heading .push').after(artButton,restoreArt,artFile)
function displayLocalArt(model){
 const b=panels[1],art=customArt(model)
 clearPanel(b)
 b.a=model
 b.reference=true
 b.digest=panels[0].digest
 const img=new Image()
 img.src=art.url
 img.alt=art.name
 img.dataset.localName=persistent?decodeURIComponent(model.pic):art.name
 b.stage.append(img)
 b.stats.textContent=persistent?'設定画　｜　References に保存済み':'手元の設定画　｜　このウィンドウのみ'
 list()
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
 displayLocalArt(model)
}
async function changeReference(model,file){
 if(transferring)return
 transferring=true
 artButton.disabled=restoreArt.disabled=true
 try{
  if(file)await importFile(file,model.id)
  else if(await api('workspace',{action:'detach',model:model.id})!==true)throw Error('設定画を解除できませんでした')
  await library()
  toast(file?'設定画を References に保存しました':'設定画を解除しました。画像は References に残っています')
 }catch(e){toast(e.message)}
 finally{transferring=false;artButton.disabled=restoreArt.disabled=false}
}
restoreArt.onclick=()=>{
 const model=panels[0].a
 if(persistent)return changeReference(model)
 forgetArt(model.id)
 compareSource(model)
}
const assembly=assemblyWorkspace({$,release,refresh:list,openInComparison:a=>{
 setScope('3d')
 selectModel(a)
 if(innerWidth<=920)document.body.classList.add('hide')
}})
function assemblyZoom(panel,side,w,h){
 if(isFringe(panel.a)&&panel.root){
  // Preserve a fixed vertical span unless the narrow panel would cut off the sides.
  const tips=fringeTips&&isCascade(panel.a)
  const portrait=isPortrait(panel.a),eyes=portrait&&portraitEyes
  if(portrait&&portraitDetail){
   const size=portraitDetail==='ear' ? .111 : .091
   return 2.28/(size*panel.root.scale.x)
  }
  const span=eyes ? .163 : tips ? .36 : fringeAll ? .86 : portrait ? .334 : .37
  const width=eyes ? .216 : tips ? (side===1||side===2 ? .30 : side===7 ? .43 : .485) : fringeAll ? .56 : .29
  return 2.28*Math.min(h/span,w/width)/(Math.min(w,h)*panel.root.scale.x)
 }
 const art=panel.a?.artViews?.[side]
 const zoom=Math.min(h,w*2.13)/Math.min(w,h)
 return zoom*(art&&panel.root?2.28/(art.height*panel.root.scale.x):1.075)
}
function angle(j){
 viewIndex=j
 if(j!==5&&j!==6&&!(portraitDetail==='ear'&&(j===1||j===2)))portraitDetail=''
 for(const b of document.querySelectorAll('#avatarZooms button'))b.classList.remove('on')
 let p=panels[active],c=p.cam
 const fringe=isFringe(p.a)
 if(fringe){
  const key=j===5?'left45':j===6?'right45':j===4?'':isPortrait(p.a)&&portraitEyes?'eyes':fringeTips?'tips':j===7?'rear45':fringeAll?'all':'face'
  for(const btn of document.querySelectorAll('#avatarZooms [data-fringe]')){
   const selected=btn.dataset.fringe===portraitDetail||key===btn.dataset.fringe&&(!portraitDetail||j>4)
   btn.classList.toggle('on',selected)
   btn.setAttribute('aria-pressed',String(selected))
  }
 }
 for(let panel of panels)if(panel.reference&&(repairing||!customArt(panel.a))&&(panel===p||linked&&!solo)){
 if(j<4||j>4&&(j===7?panel.a.artRear45:panel.a.art45))panel.showRef(j,panel.geometryRef);else if(repairing)panel.mode(panel.current)
 }
 const match=p.a?.part&&panels.find(q=>q.a?.part===p.a.part&&reviewKind(q.a)&&q.root&&(p===q||linked&&!solo))
 const handsFit=p.a?.build||/^(?:Laika147_Stockings|05_RightStocking|06_LeftStocking)_LegFit02_MToon\.glb$/.test(p.a?.id)||/^Laika147_Inner_Trim_(?:02|03|04)_Hands01_MToon\.glb$/.test(p.a?.id)
 const rad=(match?.a.angles?.[j]||0)*Math.PI/180,side=p.a?.part||p.a?.avatar||handsFit?-5:5
 c.position.set(...[[0,0,5],[side,0,0],[-side,0,0],[0,0,-5],[0,5,.0001],[side,0,5],[-side,0,5],[-side,0,-5]][j])
 if(j>4)c.position.setLength(5)
 if(j<4){c.position.multiplyScalar(Math.cos(rad));c.position.y=5*Math.sin(rad)}
 p.orbit.target.set(0,0,0);c.zoom=1
 p.assemblyView=null
 if(j!==4&&p.a?.take==='assembly'&&p.root){
  const w=p.stage.clientWidth,h=p.stage.clientHeight
  const art=p.a.artViews?.[j]
  if(w&&h){
   p.assemblyView={panel:p,side:j}
   c.zoom=assemblyZoom(p,j,w,h)
   if(fringe){
    const cascade=isCascade(p.a),tips=cascade&&fringeTips
    const eyes=isPortrait(p.a)&&portraitEyes
    const y=eyes?-.006:tips?-.456:fringeAll?(cascade?-.218:-.20):isPortrait(p.a)?-.006:-.015
    p.orbit.target.copy(p.root.localToWorld(new T.Vector3(0,y,eyes ? .048 : tips ? -.165 : 0)))
    if(isPortrait(p.a)&&portraitDetail){
     // One world-space target and scale for both panes. Only the camera moves.
     const facing=(j===5||j===1)?1:-1
     const target=portraitDetail==='ear'?new T.Vector3(-facing*.081,-.009,-.016):new T.Vector3(facing*.037,0,.065)
     p.orbit.target.copy(p.root.localToWorld(target))
    }
    if(fringeAll&&!tips)p.orbit.target.z=0
    c.position.add(p.orbit.target)
   }else if(art){
    p.orbit.target.copy(p.root.localToWorld(new T.Vector3(0,art.center,0)))
    c.position.add(p.orbit.target)
   }
  }
 }
 const fitMid=j<4?match?.midpoints?.[j]:NaN
 if(Number.isFinite(fitMid)&&Number.isFinite(match.fitZoom)&&match.fitZoom>0&&panels.some(p=>p.geometryRef)&&!solo&&linked){
  c.lookAt(0,0,0)
  p.orbit.target.set(0,fitMid,0).applyQuaternion(c.quaternion)
  c.position.add(p.orbit.target);c.zoom=match.fitZoom
 }
 c.updateProjectionMatrix();p.orbit.update();p.dirty=true;mirror(p)
 $('#angles').querySelectorAll('button').forEach((b,i)=>b.classList.toggle('on',i===j))
 const [a,b]=panels
 if(!solo&&linked&&reviewKind(b.a)&&b.root&&a.root&&!b.reference){
  const mode=a.geometryRef&&a.a.id===b.a.id?'shape':!a.reference&&a.a.id===b.a.parent?'original':!a.reference&&a.a.id===b.a.previous?'previous':''
  if(mode)localStorage[pref('wardrobeReview')]=JSON.stringify({id:b.a.id,mode,side:j})
 }
}
$('#angles').querySelectorAll('button').forEach((b,i)=>b.onclick=()=>angle(i))
$('#reset').onclick=()=>angle(0)
$('#link').onclick=()=>{linked=!linked;$('#link').classList.toggle('on',linked);mirror(panels[active])}
$('#spin').onclick=()=>{spin=!spin;$('#spin').classList.toggle('on',spin)}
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
document.querySelectorAll('nav button').forEach(b=>b.onclick=()=>{
 setScope(b.dataset.filter)
 if(filter==='assembly'&&innerWidth<=920)document.body.classList.add('hide')
 if(filter==='avatar')showAvatar(['Portrait','Cascade','Fringe','Likeness','Final','Optimized','Fit','Identity','Assembly'].find(k=>avatarTake(k,'assembly')))
})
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
 let added=Array.from(fs).filter(f=>/\.(glb|fbx)$/i.test(f.name)).map(f=>({id:f.name+'-'+f.lastModified,file:f,name:f.name,type:'local',ext:f.name.split('.').pop().toUpperCase(),size:f.size,url:'local'}))
 if(!added.length)return toast('GLB または FBX を選んでください')
 if(persistent)return addModels(added.map(a=>a.file))
 files=[...added,...files.filter(f=>!added.some(a=>a.id===f.id))]
 if(repairing&&added.length>1){layout(false);pick(0);panels[1].load(added[1])}
 selectModel(added[0]);$('#search').value='';$('nav button').click()
}
$('#open').onclick=()=>$('#file').click()
$('#file').onchange=e=>{local(e.target.files);e.target.value=''}
window.ondragover=e=>e.preventDefault();window.ondrop=e=>{
 e.preventDefault()
 if(document.querySelector('dialog[open]')||switching||transferring||selectionSaving||savingAdoption||busy||$('#sync').disabled)return toast('ダイアログを閉じ、保存や切り替えが終わってから追加してください')
 local(e.dataTransfer.files)
}
if(persistent){
 $('#open').lastChild.textContent='モデルを追加'
 $('#open').title='選んだ GLB・FBX を作業フォルダの Models にコピーします'
 $('#localModels').title='この作業の Models にあるファイルを更新順で表示'
}
if(rust)$('#sync').hidden=true
let busy=false,job=null
const jobStatus=document.createElement('button')
jobStatus.id='regenStatus';jobStatus.hidden=true;$('#list').before(jobStatus)
const phases={upload:'四面図を送信中',gen:'3Dモデルを生成中',generated:'書き出しの準備中',export:'モデルを書き出し中',download:'モデルを保存中','gen-pending':'生成の受付を確認中','export-pending':'書き出しの受付を確認中'}
async function updateStatus(){
 if(!host||project)return
 job=await api('pending')
 jobStatus.hidden=!job&&!busy
 jobStatus.disabled=busy
 if(job){
 const a=items.find(x=>x.id===job.source)
 jobStatus.textContent=(a?title(a):'衣装')+'　'+(busy?phases[job.phase]:'処理を再開')
 }
}
jobStatus.onclick=()=>{const a=items.find(x=>x.id===job?.source);if(a)confirmGeneration(a)}
const splitRules=[
 ['身頃と上下のフリル','青い編み上げ・白黒の切り替え・縫い目'],
 ['スカートの広がりと大きなプリーツ','黒い布と白い裾の色分け・細かい陰影'],
 ['前掛けの丸みと外周のフリル','布のたるみ・細かなしわ'],
 ['袖の膨らみと袖口の形','黒いライン・切り替え・ギャザーの陰影'],
 ['脚とつま先の輪郭','黒い履き口・生地の透け感'],
 ['脚とつま先の輪郭','生地の陰影・履き口の仕上げ'],
 ['アーチとひだの輪郭','黒い芯と白い布の塗り分け'],
 ['襟の開口と上下のひだ','布目と細かな折り目'],
 ['前開きと後ろの長い裾','黒い縁取り・布の陰影'],
 ['しずくの厚み・金具の輪','青いガラスと金色の反射'],
 ['太ももの輪と上下のフリル','黒帯の色・細かいしわ'],
 ['足首の輪と上下のフリル','黒帯の色・細かいしわ'],
 ['厚底・ヒール・交差するストラップ','黒革の光沢・縫い目'],
 ['結び目と重なる垂れ','青と黒の配色・折り目の陰影'],
 ['横幅のある輪と短い垂れ','青色・結び目の陰影'],
 ['二重の輪と長い垂れ','青と黒の色分け・細い折り目']
]
function confirmGeneration(a){
 if(busy||$('#sync').disabled)return toast('進行中の処理が終わるまでお待ちください')
 if(job&&job.source!==a.id)return toast('先に一覧上部の「処理を再開」で前の処理を確認してください')
 const dialog=$('#regenDialog'),resume=job?.request
 $('#regenTitle').textContent=title(a)+(resume?' の処理を再開':' を再生成')
 $('#sources').replaceChildren()
 $('#paintViews').replaceChildren()
 const [shape,paint]=splitRules[Number(a.part.slice(0,2))-1]
 $('#separation').textContent='立体にする部分　'+shape+'\n塗りで表す部分　'+paint
 for(const [i,side] of ['Front','Left','Right','Back'].entries()){
 const f=document.createElement('figure'),img=new Image()
 const file=a.part+'_'+side+'.png'
 img.src='thumbs/Geometry/'+file
 const color=new Image();color.src='thumbs/'+file;$('#paintViews').append(color)
 f.append(img,['正面','左','右','背面'][i]);$('#sources').append(f)
 }
 const method=$('#meshMethod')
 method.disabled=!!resume
 method.value=job?.method||'smart'
 method.onchange=()=>{
 const smart=method.value==='smart'
 $('#recipe').textContent=resume&&job.phase!=='upload'?'受付済みの処理を確認し、保存まで続けます。新たな生成は行いません。':'四角形・最大20,000ポリゴンを指定して無着色の形状を1点生成します。出力には三角形が混ざる場合や、指定面数を超える場合があります。基本'+(smart?'100':'15')+'クレジットが目安です。'
 }
 method.onchange()
 $('#cancelRegen').onclick=()=>dialog.close()
 $('#runRegen').textContent=resume?'再開する':'1点を再生成'
 $('#runRegen').onclick=async()=>{
 if(busy)return
 dialog.close();busy=true;$('#sync').disabled=true;jobStatus.hidden=false;jobStatus.disabled=true
 jobStatus.textContent='Tripo に接続中…'
 const timer=setInterval(updateStatus,5000)
 try{
 const result=await api('regenerate',{source:a.id,confirm:'one',resume,method:method.value})
 if(!result?.model){
 toast(({upload:'四面図を送信できませんでした。Tripoの接続を確認してください',failed:'生成が終了しましたがモデルを取得できませんでした',export:'生成済みです。書き出しを再開してください',pending:'結果が未確定です。「処理を再開」で確認してください'})[result?.error]||'Tripoとの接続を確認してください')
 return
 }
 groups.inherit(a.id,result.model)
 await library()
 const next=items.find(x=>x.id===result.model)
 if(!next)return toast('再読み込みしてください')
 $('#search').value='';repairing=true
 versions.select('all');layout(false);pick(1)
 if(!linked)$('#link').click()
 await Promise.all([panels[0].load(a),panels[1].load(next)]);angle(0)
 toast('A に元のモデル、B に新しい候補を表示しました')
 }finally{clearInterval(timer);busy=false;$('#sync').disabled=false;await updateStatus()}
 }
 dialog.showModal()
}
onLibraryChange(()=>scheduleRefresh())
let refreshTimer,stateTimer,retry=0,reading=false,revision,ready=false
const localState=$('#localState')
function scheduleRefresh(delay=250){
 clearTimeout(refreshTimer)
 refreshTimer=setTimeout(async()=>{
  if(!ready||reading||transferring||$('#sync').disabled||document.querySelector('dialog[open]'))return scheduleRefresh(800)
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
  const build=assemblyEntry(a)
  if(build)a.build=build
  if(a.frill==='frillColor')a.mtoon=true
  const previous=old.get(a.id)
  if(previous&&JSON.stringify(previous)===JSON.stringify(a))next[i]=previous
  else if(listed(a)&&storedModel(a)&&a.fileVersion!==previous?.fileVersion)count++
 })
 items=next
 items.sort((a,b)=>Number(!!b.url)-Number(!!a.url)||(a.part||'z').localeCompare(b.part||'z')||(a.variant||1)-(b.variant||1))
 versions.index(items,listed)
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
  const artChanged=persistent&&!repairing&&!solo&&!p.i&&(p.a.referenceFile!==a.referenceFile||p.a.picVersion!==a.picVersion)
  if(a.url&&(p.missing||a.fileVersion!==p.a.fileVersion||a.url!==p.a.url)){
   await p.load(a,true,true)
   if(request!==libraryRequest)return
  }
  if(artChanged&&p.a?.id===a.id&&!repairing&&!solo){
   p.a=a
   if(customArt(a))displayLocalArt(a)
   else{clearPanel(panels[1]);list()}
  }
  if(p.a?.id!==a.id)return
  p.a=a;p.heading()
  if(!repairing&&panels[1].reference)panels[1].a=a
  if(p.reference&&p.root)p.showRef(p.sourceIndex,p.geometryRef)
  else if(!p.root&&p.stage.querySelector('img')&&a.pic)p.stage.querySelector('img').src=thumbnail(a)
 }))
 if(request===libraryRequest)list()
 return count
}
setupReview({$,panels,title,toast,request:input=>api('review',input)})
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
 if(ok===true)toast('A・B を Selection.json に保存しました。チャットでAstraに依頼できます。')
 else{
  await library().catch(()=>0)
  toast('ファイルが更新されたか内容を確認できないため保存できませんでした。最新のモデルを読み込んでから保存してください')
 }
 }catch{toast('保存できませんでした')}
 finally{selectionSaving=false}
}
$('#sync').onclick=async()=>{
 if(rust)return
 if(project){
  const dialog=$('#projectSync')
  dialog.returnValue=''
  dialog.showModal()
  await new Promise(done=>dialog.addEventListener('close',done,{once:true}))
  if(dialog.returnValue!=='sync')return
 }
 const b=$('#sync');b.disabled=true;b.lastChild.textContent='同期中…'
 let stage='sync'
 try{if(!await api('sync'))throw Error();stage='library';await library()
 for(let p of panels){if(p.i&&!repairing)continue;let a=items.find(x=>x.id===p.a?.id);if(a?.url&&!p.missing&&!p.busy&&(!p.root||a.url!==p.a.url))p.load(a)}
 toast('同期完了　Tripo '+items.filter(a=>a.type!='local').length+' 件')}
 catch{toast(stage==='sync'?'同期できませんでした。一部のダウンロード失敗、別の処理によるファイル使用中、または Codex の Tripo ログインが原因の可能性があります。しばらくしてからもう一度お試しください':'同期後にライブラリを更新できませんでした。一部のモデルが取得できていない可能性があります。もう一度同期してください')}
 finally{b.disabled=false;b.lastChild.textContent='Tripo と同期'}
}
$('#exit').onclick=async()=>{
 if(transferring||selectionSaving||savingAdoption||busy||$('#sync').disabled)return toast('保存・取り込み・同期・再生成の処理中です。完了してから終了してください')
 const b=$('#exit')
 b.disabled=true
 try{await api('exit')}catch{b.disabled=false;return toast('終了できませんでした。このタブを閉じて Astra を終了してください')}
 document.body.innerHTML='<h3>Astra を終了しました。タブを閉じてください。</h3>';window.close()
}
const startProject=setupProjects({
 $,toast,
 hasTemporaryFiles:()=>files.length||localArt.size,
 canSwitch:()=>ready&&!transferring&&!selectionSaving&&!savingAdoption&&!busy&&!$('#sync').disabled
})
function render(){
 for(let p of panels)if(filter!=='assembly'&&!p.el.hidden&&p.root){
 if(spin&&p.i==active&&!$('#reviewEditor').open){p.orbit.autoRotate=true;p.orbit.update();p.orbit.autoRotate=false}
 if(p.dirty&&!p.reference){
  if(p.toonRig.visible)p.toonRig.quaternion.copy(p.cam.quaternion)
  p.r.render(p.scene,p.cam);p.dirty=false
 }
 }
 requestAnimationFrame(render)
}
icons();pick(0);render()
async function start(){
 if(!await startProject())return
 if(!host){
  await heartbeat()
  setTimeout(watchLocal,2200)
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)heartbeat()})
 }
 await library()
 await updateStatus()
 ready=true
 const startupItems=items.filter(listed)
 layout(false)
 if(persistent||localStorage[pref('astraBlank')]||!startupItems.some(a=>a.part))setScope('all')
 if(!localStorage[pref('astraBlank')]&&startupItems.length){
  const first=startupItems.find(a=>a.id===localStorage[pref('panel0')])||
   startupItems.find(a=>a.url&&(a.part||a.artViews))||startupItems[0]
  await compareSource(first)
 }
}
try{await start()}catch{
 ready=true
 toast('ライブラリを開けませんでした。上部の作業フォルダから保存先を確認してください')
}
