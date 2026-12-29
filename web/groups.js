export function organizer({$,refresh,toast,pref}){
 const assigned=new Map((()=>{
  try{
   const v=JSON.parse(localStorage[pref('astraCategories')]??'[]')
   return Array.isArray(v)&&v.every(x=>Array.isArray(x)&&x.length===2&&typeof x[0]==='string'&&typeof x[1]==='string')?v:[]
  }catch{return []}
 })())
 const picked=new Set()
 let editing=false,shown=[],all=[]
 const defaults=a=>a.type==='local'?'ローカル':'未分類'
 const category=a=>assigned.get(a.id)||defaults(a)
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
  $('#selectRows').title='折りたたんだフォルダを含め、絞り込み中の全'+shown.length+'件が対象です'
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
 function decorate(row,a){
  if(category(a)!==defaults(a)){
   const line=document.createElement('span')
   line.className='category'
   line.title=line.textContent=category(a)
   row.querySelector('b').after(line)
  }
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
  save();toast(picked.size+'件の分類を保存しました');dialog.close();clear();refresh()
 }
 function save(){localStorage[pref('astraCategories')]=JSON.stringify([...assigned])}
 function show(rows){
  shown=rows
  if(picked.size){
   const visibleIds=new Set(shown.map(a=>a.id))
   for(const id of picked)if(!visibleIds.has(id))picked.delete(id)
  }
  update()
 }
 return {options,category,decorate,visible,clear,show,selected:()=>shown.filter(a=>picked.has(a.id))}
}
