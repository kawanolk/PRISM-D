// Tags are shared by all windows of a work folder. Only unsaved previews
// keep their labels in memory alongside the file.
export function setupTags({$,api,toast,refresh,items,title}){
 const dialog=$('#tagDialog'),field=$('#tagInput'),error=$('#tagError')
 const save=$('#tagSave'),cancel=$('#tagCancel'),filter=$('#tagFilter')
 let target=null
 const labels=()=>[...new Set(field.value.split(/[,、，]/).map(s=>s.trim().normalize()).filter(Boolean))]
 function update(){
  const selected=labels()
  for(const b of $('#tagOptions').children)b.setAttribute('aria-pressed',String(selected.includes(b.textContent)))
  error.textContent=selected.length>16||selected.some(s=>Array.from(s).length>36)?'各タグは36文字以内、合計16個までです。':''
  save.disabled=!!error.textContent
 }
 field.oninput=update
 cancel.onclick=()=>dialog.close()
 dialog.oncancel=e=>{if(field.disabled)e.preventDefault()}
 $('#tagForm').onsubmit=async e=>{
  e.preventDefault()
  if(save.disabled||!target)return
  const tags=labels()
  field.disabled=save.disabled=cancel.disabled=true
  try{
   if(!target.file){
    const result=await api('workspace',{action:'tags',id:target.id,tags})
    if(result!==true)throw Error(result?.error||'保存できませんでした。作業フォルダを確認してください。')
   }
   const current=items().find(item=>item.id===target.id)
   if(current)current.tags=tags
   dialog.close()
   refresh()
   toast(tags.length?'タグを保存しました':'タグを外しました')
  }catch(e){error.textContent=e.message}
  finally{field.disabled=save.disabled=cancel.disabled=false}
 }
 function open(item){
  target=item
  field.value=(item.tags||[]).join('、')
  $('#tagModel').textContent=title(item)
  const options=$('#tagOptions')
  options.replaceChildren()
  const all=new Set(items().flatMap(x=>x.tags||[]))
  for(const tag of [...all].sort((a,b)=>a.localeCompare(b,'ja')).slice(0,160)){
   const b=document.createElement('button')
   b.type='button'
   b.textContent=tag
   b.onclick=()=>{
    const tags=new Set(labels())
    if(tags.has(tag))tags.delete(tag)
    else tags.add(tag)
    field.value=[...tags].join('、')
    update()
   }
   options.append(b)
  }
  update()
  dialog.showModal()
  field.focus()
 }
 function options(rows){
  const counts=new Map(),current=filter.value
  for(const a of rows)for(const tag of a.tags||[])counts.set(tag,(counts.get(tag)||0)+1)
  filter.replaceChildren(new Option('すべてのタグ',''))
  for(const [tag,count] of [...counts].sort(([a],[b])=>a.localeCompare(b,'ja')))
   filter.add(new Option(tag+'（'+count+'）',tag))
  if(counts.has(current))filter.value=current
 }
 function decorate(row,a,editing){
  const tags=a.tags||[]
  const line=document.createElement(editing?'span':'button')
  line.className='tagEdit'
  line.innerHTML='<i data-lucide="tag"></i><span></span>'
  line.querySelector('span').textContent=tags.length?tags.join(' · '):'タグ'
  line.setAttribute('aria-label',title(a)+'のタグを編集')
  line.title=tags.length?tags.join('、'):'タグを付ける'
  if(!editing)line.onclick=e=>{e.stopPropagation();open(a)}
  row.querySelector('.modelActions').append(line)
 }
 filter.onchange=()=>{refresh();$('#list').scrollTop=0}
 return {open,options,decorate,visible:a=>!filter.value||a.tags?.includes(filter.value)}
}
