// Move the existing element (including its canvas and event handlers) into
// a same-origin window. A second copy of the model is never parsed.
export function setupPopouts({views,refresh,toast,redraw}) {
 const open=new Map()
 function dock(panel,close=true) {
  const state=open.get(panel)
  if(!state)return
  open.delete(panel)
  const {child,timer,observer}=state
  clearInterval(timer)
  observer?.disconnect()
  if(panel.el.parentElement!==views)views.append(panel.el)
  panel.toggle.classList.remove('separated')
  panel.separate=false
  if(close&&!child.closed)child.close()
  refresh()
  panel.size?.()
  redraw()
 }
 function detach(panel,point,bounds) {
  if(!panel||panel.el.hidden)return
  if(open.has(panel))return open.get(panel).child.focus()
  const locationHint=point?',left='+Math.round(point.screenX-180)+',top='+Math.round(point.screenY-26):''
  const features=bounds&&['x','y','w','h'].every(k=>Number.isFinite(bounds[k]))
   ? 'width='+Math.max(260,Math.min(7680,bounds.w))+',height='+Math.max(230,Math.min(4320,bounds.h))+',left='+bounds.x+',top='+bounds.y
   : 'width=780,height=840'+locationHint
  const child=window.open('/panel.html','_blank','popup=yes,resizable=yes,'+features)
  if(!child)return toast('別画面を開けませんでした。ポップアップの設定を確認してください')
  const state={child,deadline:Date.now()+15000}
  open.set(panel,state)
  const attach=()=>{
   if(child.closed){dock(panel,false);return}
   if(panel.separate)return
   if(Date.now()>state.deadline){
    dock(panel)
    toast('別画面に接続できませんでした')
    return
   }
   let doc
   try{
    doc=child.document
    if(child.location.origin!==location.origin||child.location.pathname!=='/panel.html'||doc.readyState!=='complete')return
   }catch{dock(panel);return}
   const container=doc.querySelector('#views')
   if(!container)return
   child.addEventListener('pagehide',()=>dock(panel,false),{once:true})
   doc.title=panel.letter+' · PRISM-D'
   doc.querySelector('#dockName').textContent='PRISM-D　/　'+panel.letter
   doc.querySelector('#dockPanel').onclick=()=>dock(panel)
   const vrmStyle=document.querySelector('#vrmStyle')
   if(vrmStyle)doc.head.append(vrmStyle.cloneNode(true))
   panel.separate=true
   container.appendChild(panel.el)
   panel.toggle.classList.add('separated')
   state.observer=new child.ResizeObserver(()=>{panel.size?.();redraw()})
   state.observer.observe(panel.stage)
   doc.addEventListener('visibilitychange',redraw)
   child.addEventListener('dragover',e=>e.preventDefault())
   child.addEventListener('drop',e=>window.ondrop(e))
   child.addEventListener('keydown',e=>{if(e.key==='Escape')dock(panel)})
   refresh()
   panel.size?.()
   redraw()
   child.focus()
  }
  state.timer=setInterval(attach,200)
  attach()
 }
 window.addEventListener('pagehide',()=>{
  for(const {child,timer,observer} of open.values()){
   clearInterval(timer)
   observer?.disconnect()
   if(!child.closed)child.close()
  }
  open.clear()
 })
 // Only the heading starts a drag. The viewport remains available for orbit controls.
 // Pointer capture also delivers a mouse release outside the client area.
 function bind(panel){
  const heading=panel.el.querySelector('.heading')
  const grip=document.createElement('span')
  grip.className='panelGrip'
  grip.title='ウィンドウの外へドラッグして別画面に移す'
  grip.innerHTML='<i data-lucide="grip-vertical"></i>'
  heading.prepend(grip)
  let start
  const outside=e=>e.clientX<0||e.clientY<0||e.clientX>=innerWidth||e.clientY>=innerHeight
  const reset=()=>{
   start=null
   heading.classList.remove('dragging')
   panel.el.classList.remove('detachReady')
   document.body.classList.remove('dragPanel')
  }
  heading.addEventListener('pointerdown',e=>{
   if(panel.separate||e.button!==0||start||e.target.closest('button,details,select,input'))return
   e.preventDefault()
   start={x:e.clientX,y:e.clientY,id:e.pointerId}
   heading.setPointerCapture(e.pointerId)
  })
  heading.addEventListener('pointermove',e=>{
   if(e.pointerId!==start?.id||Math.hypot(start.x-e.clientX,start.y-e.clientY)<6)return
   start.moved=true
   heading.classList.add('dragging')
   panel.el.classList.toggle('detachReady',outside(e))
   document.body.classList.add('dragPanel')
  })
  heading.addEventListener('pointerup',e=>{
   if(e.pointerId!==start?.id)return
   const split=start.moved&&outside(e)
   reset()
   if(split)detach(panel,e)
  })
  heading.addEventListener('lostpointercapture',reset)
  heading.addEventListener('pointercancel',reset)
 }
 function bounds(panel){
  const child=open.get(panel)?.child
  if(!child||child.closed)return null
  return {x:child.screenX,y:child.screenY,w:child.innerWidth,h:child.innerHeight}
 }
 return {dock,detach,bind,bounds}
}
