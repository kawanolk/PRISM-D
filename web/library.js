// Local IDs are relative to Models. Temporary and older cache entries have
// no directory and stay at the root, in the order supplied by the filter.
const pathOf=a=>a.type==='local'&&!a.file?a.id:''
const normalize=s=>s.normalize().replaceAll('\\','/').toLowerCase()
// Also accept a copied Models\… path without letting a short name such as
// "mo" match every file solely because of the common directory prefix.
const matches=(a,q)=>!!pathOf(a)&&normalize(pathOf(a)).includes(normalize(q).replace(/^models\//,''))
const folder=(name='',path='')=>({name,path,children:new Map(),files:[],count:0})
const folderOrder=new Intl.Collator('ja',{numeric:true})

function directories(rows,selected){
 const root=folder()
 for(const a of rows){
  const path=pathOf(a).split('/')
  let node=root
  for(let i=0;i<path.length-1;i++){
   const name=path[i]
   if(!node.children.has(name))node.children.set(name,folder(name,node.path+name+'/'))
   node=node.children.get(name)
   node.count++
   if(selected.has(a.id))node.selected=true
  }
  node.files.push(a)
 }
 return root
}

// Use fixed heights including the gap, so the full scrollbar remains usable
// without retaining thousands of thumbnails, buttons and event listeners.
const FILE_HEIGHT=64,FOLDER_HEIGHT=36,OVERSCAN=320
export function libraryTree({list,search,pref,refresh}){
 const key=pref('librarySearch')
 const expanded=new Set(),collapsedResults=new Set()
 let previousSelection=new Set(),lines=[],createRow,total=0
 const content=document.createElement('div')
 content.className='libraryTree'
 const mounted=new Map()
 try{search.value=localStorage.getItem(key)??''}catch{}
 search.oninput=()=>{
  try{
   if(search.value)localStorage.setItem(key,search.value)
   else localStorage.removeItem(key)
  }catch{}
  collapsedResults.clear()
  list.scrollTop=0
  refresh()
 }

 function directoryButton({node,open,index}){
  const button=document.createElement('button')
  button.type='button'
  button.className='libraryFolder'
  button.title='Models/'+node.path
  button.setAttribute('aria-expanded',String(open))
  if(node.selected)button.classList.add('containsSelection')
  button.innerHTML='<i data-lucide="chevron-right"></i><i data-lucide="'+(open?'folder-open':'folder')+'"></i><span></span><small></small>'
  button.querySelector('span').textContent=node.name
  button.querySelector('small').textContent=node.count
  button.onclick=()=>{
   const state=search.value.trim()?collapsedResults:expanded
   if(state.has(node.path))state.delete(node.path)
   else state.add(node.path)
   refresh()
   mounted.get(index)?.firstElementChild.focus({preventScroll:true})
  }
  return button
 }

 function firstAt(y){
  let lo=0,hi=lines.length
  while(lo<hi){
   const mid=(lo+hi)>>>1
   if(lines[mid].end<=y)lo=mid+1
   else hi=mid
  }
  return lo
 }
 function draw(){
  if(!lines.length)return
  const top=list.scrollTop,height=list.clientHeight
  const start=firstAt(top-OVERSCAN)
  const end=Math.min(lines.length,firstAt(top+height+OVERSCAN)+1)
  for(const [index,element] of mounted){
   if(index<start||index>=end){
    element.remove()
    mounted.delete(index)
   }
  }
  let next=null
  const added=document.createDocumentFragment()
  // Add only the rows that entered the window. Keep tab order and leave
  // existing focused controls and loaded thumbnails undisturbed on scroll.
  function insert(){
   if(!added.childElementCount)return
   lucide.createIcons({root:added})
   content.insertBefore(added,next)
  }
  for(let i=end-1;i>=start;i--){
   if(mounted.has(i)){
    insert()
    next=mounted.get(i)
    continue
   }
   const line=lines[i],slot=document.createElement('div')
   slot.className='libraryLine'
   slot.style.top=line.top+'px'
   slot.style.height=(line.end-line.top)+'px'
   slot.style.paddingInlineStart=Math.min(line.depth,5)*10+'px'
   slot.append(line.node?directoryButton(line):createRow(line.file))
   mounted.set(i,slot)
   added.prepend(slot)
  }
  insert()
 }
 list.addEventListener('scroll',draw,{passive:true})
 new ResizeObserver(draw).observe(list)

 function render(rows,build,emptyMessage,selectedIds=[]){
  createRow=build
  const selected=new Set(selectedIds.filter(Boolean))
  for(const id of selected){
   if(previousSelection.has(id))continue
   for(let i=id.indexOf('/');i>=0;i=id.indexOf('/',i+1)){
    expanded.add(id.slice(0,i+1))
   }
  }
  previousSelection=selected
  const searching=!!search.value.trim()
  lines=[]
  total=0
  function append(data,height){
   lines.push({...data,index:lines.length,top:total,end:total+height})
   total+=height
  }
  function visit(parent,depth){
   const folders=[...parent.children.values()].sort((a,b)=>folderOrder.compare(a.name,b.name))
   for(const node of folders){
    const open=searching?!collapsedResults.has(node.path):expanded.has(node.path)
    const {name,path,count,selected}=node
    append({node:{name,path,count,selected},open,depth},FOLDER_HEIGHT)
    if(open)visit(node,depth+1)
   }
   for(const file of parent.files)append({file,depth},FILE_HEIGHT)
  }
  visit(directories(rows,selected),0)
  mounted.clear()
  content.replaceChildren()
  if(!lines.length){
   const empty=document.createElement('div')
   empty.className='empty'
   empty.textContent=emptyMessage
   list.replaceChildren(empty)
   return
  }
  content.style.height=total+'px'
  if(content.parentElement!==list)list.replaceChildren(content)
  draw()
 }
 return {render,matches}
}
