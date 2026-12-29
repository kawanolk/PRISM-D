import {paintStage} from './review.js'
import {memoryInfo} from './resources.js'
import {views} from './viewpoints.js'

const modeKeys=['texture','clay','triangle','skeleton','normal','relief','quad','bundles','uv','uvChecker']
const letters='ABCDEF'
function key(value){
 if(value==='reference'||value==='設定画')return '設定画'
 const slot=String(value).toUpperCase()
 if(!/^[A-F]$/.test(slot))throw Error('画面は A〜F または reference を指定してください。')
 return slot
}
function camera(p){
 return {position:p.cam.position.toArray(),up:p.cam.up.toArray(),target:p.orbit.target.toArray(),
  zoom:p.cam.zoom,rotation:p.root?.quaternion.toArray()}
}
function vector(a,length=3){
 return Array.isArray(a)&&a.length===length&&a.every(v=>Number.isFinite(v)&&Math.abs(v)<1e7)
}
function restoreCamera(p,c){
 if(!c||!vector(c.position)||!vector(c.up)||!vector(c.target)||!(c.zoom>=0.2&&c.zoom<=30))return
 p.cam.position.fromArray(c.position)
 p.cam.up.fromArray(c.up)
 p.orbit.target.fromArray(c.target)
 p.cam.zoom=c.zoom
 p.cam.updateProjectionMatrix()
 p.orbit.update()
 if(p.root&&vector(c.rotation,4)){
  const q=p.root.quaternion.clone().fromArray(c.rotation).normalize()
  p.root.position.applyQuaternion(p.root.quaternion.clone().invert()).applyQuaternion(q)
  p.root.quaternion.copy(q)
  p.root.updateMatrixWorld(true)
 }
 p.dirty=true
}

export function workbench({models,reference,ensure,items,project,pref,api,toast,lite,layout,arrangement,
 popouts,review,difference,state,configure,angle,pick,setOpen}){
 let enabled=false,suspended=false,managed=!!window.__prismConnection?.managed&&!sessionStorage.getItem('prismTakenOver')
 let last='',saving=Promise.resolve(),changed,timer
 const storedKey=pref('savedViewer')
 const savedId=p=>p.a?.file?null:p.el.hidden?p.savedId||null:p.a?.id||null
 const snapshot=()=>({
  version:1,project,...state(),layout:arrangement.snapshot(),diff:difference.snapshot(modeKeys),
  panels:models.map(p=>({slot:p.letter,open:!p.el.hidden,id:savedId(p),fileVersion:p.a?.fileVersion,
   mode:modeKeys[p.current],camera:camera(p),selection:p.display.snapshot(),window:popouts.bounds(p)})),
  reference:{open:!reference.el.hidden,id:reference.artId,window:popouts.bounds(reference)}
 })
 function save(force=false){
  if(!enabled||suspended||managed&&!force||models.some(p=>p.busy))return saving
  const value=snapshot(),text=JSON.stringify(value)
  if(!force&&last===text)return saving
  if(new TextEncoder().encode(text).length>60000){toast('選択が多すぎるため作業状態を保存できません');return saving}
  last=text
  try{sessionStorage.setItem(storedKey,text)}catch{}
  saving=saving.then(async()=>{
   if(await api('workspace',{action:'saveViewState',state:value})!==true)throw Error()
  }).catch(()=>{last='';toast('作業状態を保存できませんでした。保存先を確認してください')})
  return saving
 }
 function schedule(){
  if(!enabled||suspended||managed)return
  clearTimeout(changed)
  changed=setTimeout(()=>save(),380)
 }
 async function start(){
  let value
  if(!managed){
   try{value=JSON.parse(sessionStorage.getItem(storedKey))}catch{}
   if(!value)try{value=await api('workspace',{action:'viewState'})}catch{}
  }
  const restored=await restore(value)
  enabled=true
  // Only serialize a lightweight description, never scene data or images.
  timer=setInterval(()=>save(),3000)
  for(const event of ['click','change','pointerup','wheel'])document.addEventListener(event,schedule,{capture:true,passive:true})
  // The pop-out manager closes children on pagehide. Snapshot before that
  // teardown, otherwise all detached panes appear docked on next startup.
  window.addEventListener('beforeunload',()=>save())
  window.addEventListener('pagehide',()=>{clearInterval(timer);clearTimeout(changed)},{once:true})
  window.addEventListener('prism-takeover',()=>{managed=false;schedule()})
  window.__prismFlush=()=>save()
  return restored
 }
 async function restore(value){
  if(value?.version!==1||value.project!==project||!Array.isArray(value.panels)||!value.panels.length||
     value.panels.length>6||!value.panels.every((p,i)=>p?.slot===letters[i]&&typeof p.open==='boolean'))return false
  suspended=true
  const warnings=[]
  try{
   ensure(value.panels.length-1)
   configure({linked:false,view:value.view,pin:value.pin})
   const panes=[...value.panels,value.reference]
   for(const [i,p] of [...models,reference].entries()){
    const row=panes[i]
    p.el.hidden=!row?.open
    if(p!==reference)p.savedId=typeof row.id==='string'?row.id:null
   }
   arrangement.apply(value.layout)
   layout()
   // Restore sequentially to avoid six simultaneous parses and texture uploads.
   for(const [i,s] of value.panels.entries()){
    const p=models[i]
    if(!s.open||!s.id)continue
    const a=items().find(item=>item.id===s.id&&!item.file&&item.url)
    if(!a){warnings.push(p.letter+' のモデルがありません');continue}
    await p.load(a)
    if(!p.root){warnings.push(p.letter+' を復元できません');continue}
    const prior=i===1&&value.diff?.show?value.diff.before:null
    const j=modeKeys.indexOf(prior?.mode??s.mode)
    if(j>=0&&!p.buttons[j].disabled&&!p.buttons[j].hidden&&(j!==3||p.bones))p.mode(j)
    restoreCamera(p,s.camera)
    const selection=prior?.selection??s.selection
    if(selection&&a.fileVersion===s.fileVersion){
     try{await p.display.restore(selection)}catch{warnings.push(p.letter+' の選択を解除しました')}
    }else if(s.selection?.ids?.length)warnings.push(p.letter+' は更新されているため選択を解除しました')
   }
   configure({linked:value.linked!==false,spin:!!value.spin,sidebar:value.sidebar})
   const focus=models.find(p=>p.letter===value.active&&!p.el.hidden)||models.find(p=>!p.el.hidden)
   pick(focus?.i??0)
   layout()
   if(!lite&&value.diff?.show&&models[0].root&&models[1].root){
    try{await difference.compare({show:true,thresholdMm:value.diff.thresholdMm})}catch{warnings.push('差分を再計算できませんでした')}
   }
   for(const [i,p] of [...models,reference].entries()){
    const bounds=panes[i]?.window
    if(!p.el.hidden&&bounds)popouts.detach(p,null,bounds)
   }
   if(warnings.length)toast(warnings.join('。'))
   return true
  }finally{suspended=false}
 }
 function target(input,requireModel=true){
  const s=key(input.slot)
  const p=s==='設定画'?reference:models[letters.indexOf(s)]
  if(!p||p.el.hidden)throw Error(s+' が閉じています。先に画面を開いてください。')
  if(requireModel&&(p.reference||!p.root||p.busy||p.missing))throw Error('対象のモデルの読み込みが完了していません。')
  if(input.id&&input.id!==p.a?.id)throw Error('表示中のモデル ID が異なります。')
  return p
 }
 async function result(p,fn){
  const token=p.token
  const value=await fn()
  const sha256=await p.digest
  if(token!==p.token)throw Error('操作中にモデルが変わりました。')
  return {slot:p.letter,id:p.a.id,sha256,...value}
 }
 async function setLayout(input){
  if(input.mode&&!['strip','split','quad'].includes(input.mode))throw Error('レイアウトを確認してください。')
  const order=input.order?.map(key),bottom=input.bottom&&key(input.bottom),open=input.open?.map(key)
  if(open&&new Set(open).size!==open.length)throw Error('同じ画面が重複しています。')
  if(open){
   if(models.some(p=>p.busy))throw Error('モデルの読み込み中です。')
   ensure(Math.max(1,...open.map(s=>letters.indexOf(s))))
   for(const p of [...models,reference]){
    const visible=open.includes(p.letter)
    if(visible===!p.el.hidden)continue
    if(!visible&&p.separate)popouts.dock(p)
    const id=p.savedId
    setOpen(p,visible,false)
    if(visible&&id&&!p.reference){
     const a=items().find(x=>x.id===id)
     if(a)await p.load(a)
    }
   }
  }
  if(typeof input.linked==='boolean')configure({linked:input.linked})
  arrangement.apply({...input,order,bottom})
  layout()
  await save()
  return snapshot()
 }
 const commands={
  async listBundles(input){const p=target(input);return result(p,()=>p.display.listBundles(input))},
  async selectParts(input){
   const p=target(input)
   if(lite)throw Error('選択指示には通常品質を使用してください。')
   if(p===models[1])await difference.clear()
   const answer=await result(p,()=>p.display.selectParts(input))
   await save()
   return answer
  },
  async getSelectedParts(input){const p=target(input);return result(p,()=>p.display.getSelectedParts())},
  async getLiveEdges(){return review.liveEdges()},
  async getLayout(){return snapshot()},
  setLayout,
  async setDisplay(input){
   const p=target(input),i=modeKeys.indexOf(input.mode),v=views.findIndex(d=>d.key===input.view)
   if(input.mode&&(i<0||p.buttons[i].disabled||p.buttons[i].hidden||i===3&&!p.bones))throw Error('指定した表示モードを利用できません。')
   if(input.view&&v<0)throw Error('この方向には対応していません。')
   if(i!==9&&(input.uvChannel!==undefined||input.checkerRepeat!==undefined))throw Error('UV 格子の設定は mode に uvChecker を指定してください。')
   const options=i===9?p.display.checkerOptions(input):undefined
   pick(p.i)
   if(i>=0)p.mode(i,options)
   if(v>=0)angle(v)
   await save()
   return snapshot().panels[p.i]
  },
  async getMemory(){return memoryInfo(models)},
  async compareChanges(input){
   const data=await difference.compare(input)
   if(input?.show!==false)await save()
   return data
  },
  async captureView(input){
   const p=target(input,false)
   const size=input.size??1024
   if(!Number.isInteger(size)||size<64||size>1600||p.busy)throw Error('読み込み完了後に 64〜1600 px で指定してください。')
   const img=p.stage.querySelector('img')
   if(img)await img.decode()
   const {clientWidth:w,clientHeight:h}=p.stage
   if(!w||!h)throw Error('画面を表示してから再試行してください。')
   const canvas=document.createElement('canvas')
   try{
    const scale=size/Math.max(w,h)
    canvas.width=Math.max(1,Math.round(w*scale));canvas.height=Math.max(1,Math.round(h*scale))
    const ctx=canvas.getContext('2d')
    ctx.scale(canvas.width/w,canvas.height/h)
    const view=paintStage(ctx,p,w,h)
    return {slot:p.letter,id:p.a?.id,mode:view.mode||'reference',width:canvas.width,height:canvas.height,
     preview:{mimeType:'image/png',data:canvas.toDataURL().split(',')[1]}}
   }finally{canvas.width=canvas.height=1}
  }
 }
 return {commands,start,schedule,save}
}
