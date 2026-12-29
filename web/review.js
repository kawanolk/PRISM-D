import {Raycaster,Vector2} from 'three'
import {rust,basePath,localPath,lite} from './project.js'
const LITE='【軽量プレビュー】'
const isEdge=tool=>tool==='sharp'||tool==='seam'

// The drawing and its panel rectangles use pixels of the saved image. CSS
// size and monitor DPI may change independently while the dialog is open.
export function paintStage(ctx,p,w,h){
 const img=p.stage.querySelector('img')
 if(img){
  if(!img.complete||!img.naturalWidth)throw Error('画像を読み込んでから赤ペンを開いてください')
  ctx.fillStyle='#fff';ctx.fillRect(0,0,w,h)
  const stage=p.stage.getBoundingClientRect(),box=img.getBoundingClientRect()
  const scale=Math.min(box.width/img.naturalWidth,box.height/img.naturalHeight)
  const iw=img.naturalWidth*scale,ih=img.naturalHeight*scale
  const x=box.left-stage.left+(box.width-iw)/2,y=box.top-stage.top+(box.height-ih)/2
  ctx.drawImage(img,x,y,iw,ih)
  return {type:'image',path:img.dataset.localName||img.getAttribute('src'),label:img.alt,
          crop:[x/w,y/h,iw/w,ih/h]}
 }
 const mode=p.buttons[p.current]?.textContent
 const uv=p.display?.uv
 if(uv){
  if(uv.canvas.dataset.pending)throw Error('UV 表示の描画が終わってから赤ペンを開いてください')
  ctx.drawImage(uv.canvas,0,0,w,h)
  return {type:'model',mode:lite?LITE+mode:mode,
   uvLayout:{channel:uv.channel,origin:[...uv.origin],scale:[...uv.scale]}}
 }
 if(!p.root||p.r.domElement.hidden)throw Error('表示するモデルを選び、読み込みが終わってから赤ペンを開いてください')
 if(p.toonRig.visible)p.toonRig.quaternion.copy(p.cam.quaternion)
 p.r.render(p.scene,p.cam)
 ctx.save();ctx.scale(w,h)
 const bg=ctx.createRadialGradient(.5,.42,0,.5,.42,.76)
 bg.addColorStop(0,'#ffffff')
 bg.addColorStop(.85,'#e4e7f0')
 ctx.fillStyle=bg;ctx.fillRect(0,0,1,1);ctx.restore()
 ctx.drawImage(p.r.domElement,0,0,w,h)
 return {type:'model',mode:lite?LITE+mode:mode}
}

function snapshot(visible,title){
 // Use panel tops (not stage tops, which vary with the controls) to find
 // rows. Relative positions also include panes outside the scrolled viewport.
 const panes=visible.filter(p=>p&&!p.el.hidden&&(p.reference?p.stage.querySelector('img'):p.a)).map(p=>{
  const {top,left}=p.el.getBoundingClientRect()
  const {width:w,height:h}=p.stage.getBoundingClientRect()
  return {p,top,left,w,h}
 }).sort((a,b)=>a.top-b.top||a.left-b.left)
 if(!panes.length)throw Error('モデルまたは設定画を開いてから赤ペンを選んでください')
 if(panes.some(({w,h})=>w<1||h<1))throw Error('表示領域を広げてください')
 const header=34,gap=3
 const strip=panes[0].top===panes.at(-1).top
 const origin=Math.min(...panes.map(cell=>cell.left))
 let w=0,h=0,y=0,lastTop=panes[0].top
 for(const cell of panes){
  if(cell.top!==lastTop){y=h+gap;lastTop=cell.top}
  // Pack a single strip as before. For multiple rows keep columns aligned
  // even if a slot is empty or the last drawing spans the entire row.
  cell.x=strip&&w?w+gap:cell.left-origin
  cell.y=y
  w=Math.max(w,cell.x+cell.w)
  h=Math.max(h,y+header+cell.h)
 }
 const ratio=Math.min(2,3000/w,3000/h,Math.sqrt(4200000/(w*h)))
 const plate=document.createElement('canvas')
 plate.width=Math.floor(w*ratio);plate.height=Math.floor(h*ratio)
 const sx=plate.width/w,sy=plate.height/h
 const ctx=plate.getContext('2d')
 ctx.scale(sx,sy)
 ctx.fillStyle='#e3e9fa';ctx.fillRect(0,0,w,h)
 return {plate,frames:panes.map(({p,x,y,w,h})=>{
  // Round the edges together so the last panel ends exactly on the PNG.
  const left=Math.round(x*sx),top=Math.round((y+header)*sy)
  const rect=[left,top,Math.round((x+w)*sx)-left,Math.round((y+header+h)*sy)-top]
  ctx.save()
  ctx.translate(x,y)
  ctx.beginPath();ctx.rect(0,0,w,header);ctx.clip()
  ctx.fillStyle='#3557cc'
  ctx.font='bold 14px "Segoe UI", "Yu Gothic UI", sans-serif'
  ctx.fillText(p.letter,12,22)
  ctx.fillStyle='#34456a'
  ctx.font='13px "Yu Gothic UI", sans-serif'
  const img=p.stage.querySelector('img')
  const label=img?.alt||p.el.querySelector('.heading b').textContent
  // The saved image itself says that its textures were reduced.
  ctx.fillText(lite&&!img?LITE+label:label,p.reference?64:34,22);ctx.restore()
  ctx.save()
  ctx.translate(x,y+header);ctx.beginPath();ctx.rect(0,0,w,h);ctx.clip()
  const view=paintStage(ctx,p,w,h)
  ctx.restore()
  if(p.reference)return {info:{letter:p.letter,id:p.artId||p.a?.id||view.path,name:img.alt,rect,...view}}
  const cam=p.cam.clone()
  const info={letter:p.letter,id:p.a.id,name:title(p.a),file:p.a.file?p.a.file.name:p.a.url,
   fileVersion:p.a.fileVersion,rect,...view,
   camera:{position:cam.position.toArray(),quaternion:cam.quaternion.toArray(),target:p.orbit.target.toArray(),
           zoom:cam.zoom,projection:cam.projectionMatrix.toArray()},matrix:p.root?.matrixWorld.toArray()}
  const hiddenEdge=p.current===6?p.display?.hiddenEdge?.bind(p.display):undefined
  return {info,cam,root:p.root,digest:p.digest,hiddenEdge,faceVisible:p.display?.faceVisible}
 })}
}

// A stroke may point to empty space or a reference image. Keep its screen
// coordinates in all cases, adding a surface hint only where it hits a mesh.
function locate(mark,frames){
 const {points,tool}=mark
 let [x,y]=points.at(-1)
 if(tool!=='arrow'){
  let x0=x,x1=x,y0=y,y1=y
  for(const [u,v] of points){
   x0=Math.min(x0,u);x1=Math.max(x1,u);y0=Math.min(y0,v);y1=Math.max(y1,v)
  }
  x=(x0+x1)/2;y=(y0+y1)/2
 }
 const frame=frames.find(({info:{rect:[l,t,w,h]}})=>x>=l&&x<l+w&&y>=t&&y<t+h)
 if(!frame)return
 const {info,cam,root}=frame,[l,t,w,h]=info.rect
 const anchor={panel:info.letter,u:(x-l)/w,v:(y-t)/h}
 if(info.type==='model'&&root&&!info.uvLayout){
  const ray=new Raycaster()
  ray.setFromCamera(new Vector2(anchor.u*2-1,1-anchor.v*2),cam)
  const meshes=[]
  root.traverseVisible(m=>{if(m.isMesh&&(frame.faceVisible?.(m)??m.material?.visible!==false))meshes.push(m)})
  const hit=ray.intersectObjects(meshes,false).find(h=>frame.faceVisible?.(h.object,h.faceIndex)!==false)
  if(hit){
   const original=hit.object.userData.original
   anchor.surface={mesh:hit.object.name,material:(Array.isArray(original)?original[hit.face?.materialIndex]:original)?.name,
    point:root.worldToLocal(hit.point.clone()).toArray(),uv:hit.uv?.toArray(),triangle:hit.faceIndex}
  }
 }
 return anchor
}

function stroke(ctx,{tool,points,width,anchor},frames){
 const [x,y]=points[0],[u,v]=points.at(-1)
 if(isEdge(tool)){
  // Clip zoomed-in edges to the model they belong to.
  ctx.save()
  ctx.beginPath()
  ctx.rect(...frames.find(f=>f.info.letter===anchor.panel).info.rect)
  ctx.clip()
  ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(u,v)
  ctx.lineCap='round'
  if(tool==='seam')ctx.setLineDash([width*2,width*1.5])
  ctx.lineWidth=width+2;ctx.strokeStyle='#fff';ctx.stroke()
  ctx.lineWidth=width;ctx.strokeStyle=tool==='seam'?'#e95a0d':'#125eff';ctx.stroke()
  ctx.restore()
  return
 }
 ctx.beginPath()
 ctx.moveTo(x,y)
 if(points.length===1||tool==='pen'){
  if(points.length===1)ctx.lineTo(x+.01,y)
  else for(const [px,py] of points)ctx.lineTo(px,py)
 }else if(tool==='circle'){
  ctx.beginPath()
  ctx.ellipse((x+u)/2,(y+v)/2,Math.max(.5,Math.abs(u-x)/2),Math.max(.5,Math.abs(v-y)/2),0,0,Math.PI*2)
 }else{
  const angle=Math.atan2(v-y,u-x)
  const length=Math.min(Math.hypot(u-x,v-y)*.5,Math.max(width*4,14))
  ctx.lineTo(u,v)
  for(const d of [-.48,.48]){
   ctx.moveTo(u,v);ctx.lineTo(u-Math.cos(angle+d)*length,v-Math.sin(angle+d)*length)
  }
 }
 ctx.lineJoin=ctx.lineCap='round'
 ctx.lineWidth=width+Math.max(1,width*.4);ctx.strokeStyle='rgba(255,255,255,.84)';ctx.stroke()
 ctx.lineWidth=width;ctx.strokeStyle='#ee1635';ctx.stroke()
}

export function setupReview({$,panels,reference,visiblePanels,title,toast,request}){
  const redPen = $('#redPen') || document.getElementById('redPen');
  if (redPen && !document.getElementById('inspectionOpen')) {
    const inspectionButton = document.createElement('button');
    inspectionButton.id = 'inspectionOpen';
    inspectionButton.type = 'button';
    inspectionButton.textContent = '検証';
    inspectionButton.title = '表示中のモデルを検証する画面を開く';
    inspectionButton.setAttribute('aria-haspopup', 'dialog');
    let inspectionBusy = false;
    inspectionButton.addEventListener('click', async () => {
      if (inspectionBusy) return;
      inspectionBusy = true;
      inspectionButton.disabled = true;
      try {
        const { openInspection } = await import('./inspection.js');
        await openInspection(panels);
      } catch (error) {
        toast(`検証画面を開けませんでした: ${error?.message || error}`);
      } finally {
        inspectionBusy = false;
        inspectionButton.disabled = false;
      }
    });
    redPen.before(inspectionButton);
  }
 document.body.insertAdjacentHTML('beforeend',`
 <dialog id="reviewEditor" class="reviewDialog" aria-labelledby="reviewTitle">
  <div class="reviewTools">
   <h3 id="reviewTitle"><i data-lucide="pen-line"></i>赤ペン</h3>
   <div class="group" role="group" aria-label="描き方">
    <button data-ink="pen" aria-pressed="true"><i data-lucide="pencil"></i>ペン</button>
    <button data-ink="circle" aria-pressed="false"><i data-lucide="circle"></i>丸</button>
    <button data-ink="arrow" aria-pressed="false"><i data-lucide="move-up-right"></i>矢印</button>
   </div>
   <div id="edgeTools" class="group" role="group" aria-label="辺への指示">
    <button data-ink="sharp" aria-pressed="false" title="面をクリックして最寄りの辺にマークシャープを指示"><i data-lucide="spline"></i>シャープ</button>
    <button data-ink="seam" aria-pressed="false" title="UV の切れ目にする辺をクリックしてシームを指示"><i data-lucide="scissors"></i>UV分割</button>
   </div>
   <label>太さ<input id="inkWidth" type="range" min="1" max="10" value="3" aria-label="線の太さ"></label>
   <button id="inkUndo" title="元に戻す（Ctrl+Z）" aria-label="元に戻す"><i data-lucide="undo-2"></i></button>
   <button id="inkRedo" title="やり直す（Ctrl+Y）" aria-label="やり直す"><i data-lucide="redo-2"></i></button>
   <button id="inkClear">全消去</button>
   <div class="push"></div>
   <button id="inkClose" aria-label="赤ペンを閉じる" title="閉じる（Esc）"><i data-lucide="x"></i></button>
  </div>
  <div id="edgeGuide" hidden><span>シャープ</span><span>UV分割</span>面または UV 線をクリックして辺を追加・解除。指示だけを保存します。</div>
  <div class="reviewPaper"><canvas id="ink" tabindex="0" aria-label="ドラッグして修正箇所を指定"></canvas></div>
  <div class="reviewBottom">
   <textarea id="inkComment" rows="2" maxlength="1000" placeholder="修正内容のメモ（任意）" aria-label="修正内容のメモ"></textarea>
   <span id="inkStatus" role="status"></span>
   <button id="inkSave" class="reviewPrimary" title="画像とメモをこの端末に保存（Ctrl+S）"><i data-lucide="save"></i>赤ペンを保存</button>
  </div>
 </dialog>
 <dialog id="discardInk" aria-labelledby="discardTitle">
  <h3 id="discardTitle">保存せずに閉じますか？</h3>
  <p>描いた印とメモが消えます。</p>
  <div class="actions"><button id="keepInk">編集に戻る</button><button id="loseInk">破棄する</button></div>
 </dialog>
 <dialog id="reviewHistory" class="reviewDialog" aria-labelledby="historyTitle">
  <div class="reviewTools">
   <h3 id="historyTitle"><i data-lucide="history"></i>赤ペンの履歴</h3>
   <select id="noteList" aria-label="保存した赤ペン"></select>
   <button id="closeHistory" title="閉じる" aria-label="履歴を閉じる"><i data-lucide="x"></i></button>
  </div>
  <div class="reviewPaper"><img id="notePhoto" alt="保存した赤ペン画像" hidden><p id="emptyHistory"></p></div>
  <div class="reviewBottom" id="savedInfo" hidden>
   <div><p id="savedComment"></p><code id="savedPath"></code></div>
   <span id="copyStatus" role="status"></span>
   <div class="copyTools" role="group" aria-label="コピー">
    <button id="copyNote" class="reviewPrimary" disabled><i data-lucide="copy"></i><span>メモ入り画像をコピー</span></button>
    <button id="copyNoteImage" disabled aria-label="画像のみコピー（メモなし）" title="保存した画像だけをコピー（メモは入りません）">画像のみ</button>
    <button id="copyNoteText" aria-label="メモのみコピー（編集できる文字）" title="メモを編集できる文字としてコピー">メモのみ</button>
    <button id="copyNotePath" title="保存先のパスをコピー"><i data-lucide="copy"></i>パスをコピー</button>
   </div>
  </div>
 </dialog>`)
 const editor=$('#reviewEditor'),canvas=$('#ink'),ctx=canvas.getContext('2d'),comment=$('#inkComment')
 const status=$('#inkStatus'),save=$('#inkSave'),undo=$('#inkUndo'),redo=$('#inkRedo')
 let view,tool='pen',pointer=null,current=null,marks=[],past=[],future=[],saving=false
 let edges,picking=false
 function buttons(){
  undo.disabled=saving||picking||!past.length
  redo.disabled=saving||picking||!future.length
  $('#inkClear').disabled=saving||picking||!marks.length
  save.disabled=saving||picking||current!=null||(!marks.length&&!comment.value.trim())
  $('#inkClose').disabled=comment.disabled=saving
  status.textContent=saving?'保存中…':picking?'辺を確認中…':marks.length?marks.length+' 件の印':isEdge(tool)?'辺を選んでください':'画像に直接描けます'
 }
 function repaint(){
  ctx.drawImage(view.plate,0,0)
  for(const mark of marks)if(mark.tool!=='seam')stroke(ctx,mark,view.frames)
  // Keep both instructions visible when the same edge has two purposes.
  for(const mark of marks)if(mark.tool==='seam')stroke(ctx,mark,view.frames)
  if(current)stroke(ctx,current)
  buttons()
 }
 function change(next){
  past.push(marks);marks=next;future=[]
  repaint()
 }
 undo.onclick=()=>{if(!current&&past.length){future.push(marks);marks=past.pop();repaint()}}
 redo.onclick=()=>{if(!current&&future.length){past.push(marks);marks=future.pop();repaint()}}
 $('#inkClear').onclick=()=>{if(!current&&marks.length)change([])}
 const tools=[...editor.querySelectorAll('[data-ink]')]
 for(const button of tools)button.onclick=()=>{
  tool=button.dataset.ink
  for(const item of tools)item.setAttribute('aria-pressed',String(item===button))
  $('#edgeGuide').hidden=!isEdge(tool)
  canvas.setAttribute('aria-label',isEdge(tool)?'面または UV 線をクリックして辺を選択・解除':'ドラッグして修正箇所を指定')
  buttons()
 }
 comment.oninput=buttons
 function point(e){
  const r=canvas.getBoundingClientRect()
  const pixel=(offset,size,limit)=>Math.round(Math.max(0,Math.min(1,offset/size))*(limit-1))
  return [pixel(e.clientX-r.left,r.width,canvas.width),pixel(e.clientY-r.top,r.height,canvas.height)]
 }
 function extend(e){
  const pos=point(e),last=current.points.at(-1)
  if(pos[0]===last[0]&&pos[1]===last[1])return
  if(current.tool==='pen')current.points.push(pos)
  else current.points[1]=pos
 }
 async function selectEdge(pos,kind,scale,width){
  const snapshot=view
  picking=true;buttons()
  try{
   edges??=await import('./review-edges.js')
   if(view!==snapshot||!editor.open)return
   const mark=edges.pickEdge(view.frames,pos,kind,scale)
   mark.width=Math.max(2,width)
   const index=marks.findIndex(old=>edges.sameEdge(old,mark))
   picking=false
   change(index<0?[...marks,mark]:marks.filter((_,i)=>i!==index))
   const {mesh,vertices}=mark.edge
   status.textContent=mark.anchor.panel+'　'+(mesh||'メッシュ')+'　頂点 '+vertices.join('–')+(index<0?' を追加':' を解除')
  }catch(e){
   picking=false;buttons()
   status.textContent=e.message
  }finally{picking=false}
 }
 canvas.onpointerdown=e=>{
  if(saving||picking||current||e.button!==0)return
  e.preventDefault()
  canvas.focus({preventScroll:true})
  const scale=canvas.width/canvas.getBoundingClientRect().width
  const width=Math.round(Number($('#inkWidth').value)*scale*10)/10
  if(isEdge(tool))return selectEdge(point(e),tool,scale,width)
  pointer=e.pointerId;canvas.setPointerCapture(pointer)
  current={tool,width,points:[point(e)]}
  repaint()
 }
 canvas.onpointermove=e=>{
  if(e.pointerId!==pointer)return
  const samples=e.getCoalescedEvents?.()
  if(samples?.length)for(const sample of samples)extend(sample)
  else extend(e)
  repaint()
 }
 canvas.onpointerup=e=>{
  if(e.pointerId!==pointer)return
  extend(e)
  const mark=current
  pointer=null;current=null
  try{mark.anchor=locate(mark,view.frames)}catch{/* The 2D annotation remains valid. */}
  change([...marks,mark])
 }
 canvas.onpointercancel=canvas.onlostpointercapture=e=>{
  if(e.pointerId===pointer){pointer=null;current=null;repaint()}
 }
 $('#redPen').onclick=()=>{
  try{
   const visible=visiblePanels?visiblePanels():[...panels,reference]
   view=snapshot(visible,title)
  }
  catch(e){return toast(e.message)}
  canvas.width=view.plate.width;canvas.height=view.plate.height
  current=pointer=null;marks=[];past=[];future=[];comment.value=''
  $('#edgeTools').hidden=!view.frames.some(f=>f.info.type==='model')
  if(isEdge(tool)&&$('#edgeTools').hidden)tools[0].click()
  repaint()
  editor.showModal()
 }
 const discard=$('#discardInk')
 function close(){
  if(saving)return
  if(marks.length||comment.value.trim())discard.showModal()
  else editor.close()
 }
 $('#inkClose').onclick=close
 editor.oncancel=e=>{e.preventDefault();close()}
 $('#keepInk').onclick=()=>discard.close()
 $('#loseInk').onclick=()=>{discard.close();editor.close()}
 editor.onclose=()=>{
  if(view)view.plate.width=view.plate.height=1
  view=null;current=pointer=null;past=[];future=[];marks=[]
  canvas.width=canvas.height=1
 }
 editor.onkeydown=e=>{
  if(!(e.ctrlKey||e.metaKey)||e.isComposing)return
  const key=e.key.toLowerCase()
  if(key==='s'){e.preventDefault();save.click()}
  else if(e.target!==comment&&['z','y'].includes(key)){
   e.preventDefault()
   if(e.shiftKey||key==='y')redo.click()
   else undo.click()
  }
 }

 const history=$('#reviewHistory'),list=$('#noteList'),image=$('#notePhoto'),message=$('#emptyHistory')
 const copyAll=$('#copyNote'),copyImage=$('#copyNoteImage'),copyText=$('#copyNoteText'),copyStatus=$('#copyStatus')
 let rows=[],memo='',ready=false,load=0,run=0,opening=0
 const say=(n,text)=>{if(n===run)copyStatus.textContent=text}
 function stale(){load++;run++;ready=false;copyAll.disabled=copyImage.disabled=true;copyStatus.textContent=''}
 const font='system-ui,"Yu Gothic UI","Hiragino Sans","Noto Sans CJK JP","Segoe UI Emoji","Apple Color Emoji",sans-serif'
 const graphemes=t=>globalThis.Intl?.Segmenter?Array.from(new Intl.Segmenter('ja',{granularity:'grapheme'}).segment(t),s=>s.segment):Array.from(t)
 function wrap(g,text,max){
  const out=[]
  for(const para of text.split(/\r\n|\r|\n/)){
   let line=''
   for(const ch of graphemes(para.replace(/\t/g,'    '))){
    if(line&&g.measureText(line+ch).width>max){out.push(line);line=''}
    line+=ch
   }
   out.push(line)
  }
  return out
 }
 // Clipboard-only PNG: the saved image at its own size, optionally with the
 // memo in a footer below it. The stored file is never changed.
 function plate(caption){
  const w=image.naturalWidth,h=image.naturalHeight,c=document.createElement('canvas'),g=c.getContext('2d')
  if(!g)throw Error('canvas')
  if(h>16000||w*h>16e6)throw Error('image')
  const base=Math.max(16,Math.min(40,Math.round(w/44)))
  let lines=[],size=base,pad=0,lead=0,foot=0,fit=true
  if(caption)for(size of [base,Math.max(14,Math.round(base*.65))]){
   pad=Math.round(size*.9);lead=Math.round(size*1.45)
   g.font=size+'px '+font
   lines=wrap(g,memo,w-pad*2)
   foot=pad*2+lines.length*lead
   // A single grapheme wider than the footer would be clipped at the edge.
   fit=lines.every(t=>g.measureText(t).width<=w-pad*2)
   if(fit&&h+foot<=16000&&w*(h+foot)<=16e6)break
  }
  if(!fit||h+foot>16000||w*(h+foot)>16e6)throw Error(caption?'memo':'image')
  c.width=w;c.height=h+foot
  if(foot){
   g.fillStyle='#fbfbfd';g.fillRect(0,h,w,foot)
   g.fillStyle='#ee1635';g.fillRect(0,h,w,Math.max(2,Math.round(size/8)))
   g.font=size+'px '+font;g.fillStyle='#1b1f2c';g.textBaseline='top'
   lines.forEach((t,i)=>g.fillText(t,pad,h+pad+i*lead+(lead-size)/2))
  }
  g.drawImage(image,0,0,w,h)
  return new Promise((ok,ng)=>c.toBlob(b=>b?ok(b):ng(Error('encode')),'image/png'))
 }
 // Must stay synchronous up to clipboard.write so the click's user activation
 // is kept (WebKit); the PNG is passed as a Promise<Blob>.
 function clip(caption,done){
  const n=++run
  if(!ready)return
  const manual=memo?'。メモは「メモのみ」でコピーできます。画像の保存先は「パスをコピー」で確認できます（パスのみコピーされます）':'。画像の保存先は「パスをコピー」で確認できます（パスのみコピーされます）'
  if(!navigator.clipboard?.write||!window.ClipboardItem)return say(n,'この環境では画像をコピーできません'+manual)
  let png
  try{png=plate(caption)}
  catch(e){return say(n,e?.message==='memo'?'メモが画像に入りきりません。「画像のみ」と「メモのみ」を別々にコピーしてください':'コピーできませんでした'+manual)}
  png.catch(()=>{})
  try{
   // Only image/png: when text/plain was added as a second representation,
   // ChatGPT pasted only the text and Claude only the image. A lone PNG
   // pastes as the image in both.
   const item={'image/png':png}
   say(n,'コピー中…')
   navigator.clipboard.write([new ClipboardItem(item)]).then(()=>say(n,done),()=>say(n,'コピーできませんでした'+manual))
  }catch{say(n,'コピーできませんでした'+manual)}
 }
 copyAll.onclick=()=>memo
  ?clip(true,'メモ入り画像をコピーしました')
  :clip(false,'画像をコピーしました')
 copyImage.onclick=()=>clip(false,'画像のみコピーしました（メモは入っていません）')
 copyText.onclick=()=>{
  const n=++run
  if(!memo)return
  const fail='メモをコピーできませんでした。上のメモを選択してコピーしてください'
  if(!navigator.clipboard?.writeText)return say(n,fail)
  let p
  try{p=navigator.clipboard.writeText(memo)}
  catch{return say(n,fail)}
  Promise.resolve(p).then(()=>say(n,'メモをコピーしました。編集できる文字として貼り付けられます'),()=>say(n,fail))
 }
 function showSaved(){
  stale()
  const row=rows[list.selectedIndex]
  message.hidden=!!row
  image.hidden=$('#savedInfo').hidden=!row
  if(!row)return
  memo=typeof row.comment==='string'?row.comment:''
  copyAll.querySelector('span').textContent=memo?'メモ入り画像をコピー':'画像をコピー'
  copyAll.title=memo?'メモを下に入れた画像をコピーします。文字を編集したいときは「画像のみ」と「メモのみ」を順に貼り付けてください':'保存した画像をコピー'
  copyImage.hidden=copyText.hidden=!memo
  const n=load
  image.src=row.path.split('/').map(encodeURIComponent).join('/')
  image.decode().then(()=>{if(n===load&&image.naturalWidth){ready=true;copyAll.disabled=copyImage.disabled=false}})
   .catch(()=>{if(n===load)copyStatus.textContent=memo?'画像を読み込めませんでした。メモは「メモのみ」でコピーできます':'画像を読み込めませんでした'})
  $('#savedComment').textContent=memo
  $('#savedPath').textContent=rust?(basePath?localPath(row.path):row.path):'AstraViewer/'+row.path
 }
 list.onchange=showSaved
 async function openHistory(saved){
  const k=++opening
  message.textContent='読み込み中…';message.hidden=false
  list.replaceChildren();rows=[];list.disabled=true;image.hidden=$('#savedInfo').hidden=true
  stale()
  history.showModal()
  try{
   const result=await request({action:'list'})
   if(k!==opening)return
   if(!Array.isArray(result))throw Error()
   rows=result.sort((a,b)=>b.created.localeCompare(a.created))
  }catch{if(k!==opening)return;rows=saved?[saved]:[];message.textContent='履歴を読み込めませんでした';if(!saved)return}
  message.textContent='保存した赤ペンはまだありません'
  for(const row of rows){
   const time=new Date(row.created).toLocaleString('ja-JP')
   list.add(new Option(time+'　'+[...new Set(row.models)].join(' ／ '),row.id))
  }
  if(saved)list.value=saved.id
  list.disabled=!rows.length
  showSaved()
  if(saved)$('#copyStatus').textContent='保存しました'
 }
 $('#noteHistory').onclick=()=>openHistory()
 $('#closeHistory').onclick=()=>history.close()
 history.onclose=()=>{opening++;stale();image.removeAttribute('src')}
 $('#copyNotePath').onclick=async()=>{
  const n=++run
  try{await navigator.clipboard.writeText($('#savedPath').textContent);say(n,'パスをコピーしました')}
  catch{say(n,'パスを選択してコピーしてください')}
 }
 const liveEdges=async()=>{
  if(!editor.open||!view)throw Error('赤ペンを開いてください。保存済みの辺は source=saved で確認できます。')
  const panels=await Promise.all(view.frames.map(async f=>({...f.info,sha256:await f.digest})))
  return {id:null,panels,marks:marks.filter(m=>m.edge),comment:comment.value}
 }
 save.onclick=async()=>{
  if(saving||current||save.disabled)return
  saving=true;buttons()
  try{
   const panels=await Promise.all(view.frames.map(async f=>({...f.info,sha256:await f.digest})))
   const memo=comment.value.trim()
   const result=await request({action:'save',comment:edges?edges.edgeComment(memo,marks):memo,marks,panels,image:canvas.toDataURL('image/png')})
   if(!result?.id)throw Error()
   editor.close()
   openHistory(result)
  }catch{status.textContent='保存できませんでした。空き容量を確認して再試行してください'}
  finally{saving=false;if(editor.open){const error=status.textContent;buttons();status.textContent=error}}
 }
 return {liveEdges}
}
