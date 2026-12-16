// Revision history and the user's editable categories are independent. In
// particular, changing the adopted model must not move the original source.
export const reviewKind=a=>a?.frill||(a?.mtoon?'toon':a?.light?'r3':a?.refit?'r2':null)
export function versionFilter({$,change}){
 const box=$('#versions')
 const buttons=[...box.querySelectorAll('button')]
 const labels=new Map(buttons.filter(b=>b.dataset.revision!=='all').map(b=>{
  const key=b.dataset.revision,code=b.querySelector('b')?.textContent
  return [key,{key,label:[code,b.querySelector('span').textContent].filter(Boolean).join(' '),hint:b.title}]
 }))
 const byId=new Map()
 let current='toon'
 function index(items,include=()=>true){
  byId.clear()
  const sources=new Map(items.filter(a=>a.part&&(a.repair||a.refit)&&a.parent).map(a=>[a.parent,a.part]))
  const totals={toon:0,r3:0,frillColor:0,frillMesh:0,frillRetopo:0,r2:0,r1:0,source:0,other:0,all:0}
  for(const a of items){
   if(!a.part)continue
   const key=reviewKind(a)||(a.repair?'r1':sources.get(a.id)===a.part?'source':'other')
   byId.set(a.id,labels.get(key))
   if(!include(a))continue
   totals[key]++
   totals.all++
  }
  if(!totals.toon&&!totals.r3&&!totals.frillColor&&!totals.frillMesh&&!totals.frillRetopo&&!totals.r2&&!totals.r1)byId.clear()
  if(current==='toon'&&!totals.toon)current='r3'
  if(current==='r3'&&!totals.r3)current='r2'
  if(!totals[current])current='all'
  for(const b of buttons){
   const n=totals[b.dataset.revision]
   if(['toon','r3','frillColor','frillMesh','frillRetopo'].includes(b.dataset.revision))b.hidden=!n
   b.querySelector('small').textContent=n
   b.disabled=!n
  }
 }
 function select(key,open=true){
  current=key
  change(key,open)
 }
 for(const b of buttons)b.onclick=()=>select(b.dataset.revision)
 function filter(items,scope){
  box.hidden=scope!=='outfit'||!byId.size
  if(box.hidden)return items
  for(const b of buttons)b.setAttribute('aria-pressed',String(current===b.dataset.revision))
  return current==='all'?items:items.filter(a=>byId.get(a.id)?.key===current)
 }
 const takes={
  tripo:{key:'source',label:'Tripo 原本',hint:'四面図から生成したFBX'},
  adjusted:{key:'r2',label:'PRISM-D 調整版',hint:'原本を残して調整したFBX'},
  assembly:{key:'r1',label:'全身プレビュー',hint:'体・顔・髪を合わせた確認用モデル'}
 }
 const stages={
  Fringe:{key:'r2',label:'顔＋髪',hint:'前髪と横髪の仮合わせ'},
  Cascade:{key:'r2',label:'顔＋髪',hint:'後ろ髪の毛束とカール'},
  Portrait:{key:'r2',label:'顔＋髪',hint:'顔・視線・まばたきと口形'},
  Assembly:{key:'r1',label:'素体 A1',hint:'最初に体・顔・髪を組み立てた段階'},
  Identity:{key:'r2',label:'素体 A2',hint:'顔の比率、髪、体を調整した段階'},
  Fit:{key:'r1',label:'着せ付け',hint:'採用した衣装を着せた直後の保存版'},
  Optimized:{key:'r3',label:'UV整理',hint:'面の流れとテクスチャ配置を整理した段階'},
  Final:{key:'toon',label:'元絵合わせ',hint:'四面図と斜めからの見え方を調整した全身モデル'},
  Likeness:{key:'toon',label:'顔・髪 新版',hint:'瞳と横顔の造形を見直し、毛束を新しく組んだ全身モデル'}
 }
 const info=a=>a&&!a.file&&(a.avatar?(stages[a.avatar]||takes[a.take]):byId.get(a.id))
 function badge(a){
  const meta=info(a)
  if(!meta)return
  const el=document.createElement('span')
  el.className='versionBadge'
  el.dataset.revision=meta.key
  el.textContent=meta.label
  el.title=meta.hint
  return el
 }
 return {index,filter,select,info,badge}
}

export function organizer({$,refresh,toast,pref}){
 const assigned=new Map((()=>{
  try{
   const v=JSON.parse(localStorage[pref('astraCategories')]??'[]')
   return Array.isArray(v)&&v.every(x=>Array.isArray(x)&&x.length===2&&typeof x[0]==='string'&&typeof x[1]==='string')?v:[]
  }catch{return []}
 })())
 const picked=new Set()
 let editing=false,shown=[],all=[]
 const defaults=a=>a.build?'ライカ｜組み立て':['Fringe','Cascade','Portrait'].includes(a.avatar)?'ライカ｜人物・顔＋髪':a.avatar?'ライカ｜人物・'+({tripo:'Tripo 原本',adjusted:'PRISM-D 調整版',assembly:'全身'}[a.take]||'その他'):a.light?'ライカ｜軽量版 R3':a.refit?'ライカ｜四面図調整 R2':a.repair?'ライカ｜初回修正 R1':a.part?(a.variant?'ライカ｜再生成':'ライカ｜衣装・アクセサリー'):a.type==='local'?'ローカル':a.original?'以前のTripoモデル':'未分類'
 const category=a=>assigned.get(a.id)||(a.mtoon?'ライカ｜R3 MToon':defaults(a))
 const visible=a=>!$('#group').value||category(a)===$('#group').value
 const clear=()=>{picked.clear();editing=false;$('#group').value=''}
 const update=()=>{
  $('#bulk').hidden=!editing
  $('#editGroups').textContent=editing?'完了':'複数選択'
  $('#hideRows').disabled=!picked.size
  $('#selectRows').disabled=!shown.length
  $('#assign').disabled=!picked.size
  $('#assign').textContent=picked.size?picked.size+'件を分類':'分類する'
  $('#selectRows').textContent=shown.length&&shown.every(a=>picked.has(a.id))?'全解除':'全選択'
 }
 function options(rows){
  all=rows
  const sel=$('#group'),current=sel.value
  const totals=new Map()
  for(const a of rows)totals.set(category(a),(totals.get(category(a))||0)+1)
  sel.replaceChildren(new Option('すべての分類',''))
  for(const [name,n] of totals)sel.add(new Option(name+'（'+n+'）',name))
  sel.value=totals.has(current)?current:''
 }
 function decorate(row,a,badge){
  const line=document.createElement('span')
  line.className='category'+(a.part?' recent':'')
  line.title=category(a)
  if(badge){
   const text=document.createElement('span')
   text.textContent=assigned.get(a.id)||(a.polygons?.faces?a.polygons.faces.toLocaleString('ja-JP')+' 面':a.ext||'')
   line.append(badge,text)
  }else line.textContent=category(a)
  row.querySelector('b').after(line)
  if(editing){
   const box=document.createElement('input')
   box.type='checkbox';box.checked=picked.has(a.id);box.setAttribute('aria-label',a.name+'を選択')
   box.onclick=e=>e.stopPropagation()
   box.onchange=()=>{if(box.checked)picked.add(a.id);else picked.delete(a.id);update()}
   row.prepend(box);row.onclick=()=>box.click()
  }
 }
 $('#group').onchange=()=>{picked.clear();refresh()}
 $('#editGroups').onclick=()=>{editing=!editing;picked.clear();refresh()}
 $('#selectRows').onclick=()=>{
  const remove=shown.every(a=>picked.has(a.id))
  for(const a of shown)if(remove)picked.delete(a.id);else picked.add(a.id)
  refresh()
 }
 const dest=$('#dest'),field=$('#newName'),dialog=$('#groupDialog')
 dest.onchange=()=>{field.hidden=field.disabled=dest.value!=='new';if(!field.hidden)field.focus()}
 $('#assign').onclick=()=>{
  $('#groupTitle').textContent=picked.size+'件の分類を変更'
  dest.replaceChildren(new Option('新しい分類を作成','new'))
  const choices=new Set([...assigned.values(),...all.map(defaults)])
  for(const name of choices)dest.add(new Option(name,'group:'+name))
  dest.add(new Option('元の分類に戻す','reset'))
  field.value='';field.setCustomValidity('');dialog.showModal();dest.onchange()
 }
 field.oninput=()=>field.setCustomValidity('')
 $('#cancelGroup').onclick=()=>dialog.close()
 $('#groupForm').onsubmit=e=>{
  e.preventDefault()
  const name=dest.value==='new'?field.value.trim():dest.value.slice(6)
  if(!name&&dest.value!=='reset'){field.setCustomValidity('分類名を入力してください');field.reportValidity();return}
  for(const id of picked)if(dest.value==='reset')assigned.delete(id);else assigned.set(id,name)
  save();toast(picked.size+'件の分類を保存しました');dialog.close();clear();$('#search').value='';refresh()
 }
 function save(){localStorage[pref('astraCategories')]=JSON.stringify([...assigned])}
 function show(rows){
  shown=rows
  for(const id of picked)if(!shown.some(a=>a.id===id))picked.delete(id)
  update()
 }
 return {options,category,decorate,visible,clear,show,selected:()=>shown.filter(a=>picked.has(a.id)),
  inherit(a,b){if(assigned.has(a)){assigned.set(b,assigned.get(a));save()}}}
}
