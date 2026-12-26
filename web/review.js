import {Raycaster,Vector2} from 'three'
import {rust,basePath,localPath,lite} from './project.js'
const LITE='【軽量プレビュー】'

// The drawing and its panel rectangles use pixels of the saved image. CSS
// size and monitor DPI may change independently while the dialog is open.
function paintStage(ctx,p,w,h){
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
 if(!p.root||p.r.domElement.hidden)throw Error('表示するモデルを選び、読み込みが終わってから赤ペンを開いてください')
 if(p.toonRig.visible)p.toonRig.quaternion.copy(p.cam.quaternion)
 p.r.render(p.scene,p.cam)
 ctx.save();ctx.scale(w,h)
 const bg=ctx.createRadialGradient(.5,.42,0,.5,.42,.76)
 bg.addColorStop(0,'#ffffff')
 bg.addColorStop(.85,'#e4e7f0')
 ctx.fillStyle=bg;ctx.fillRect(0,0,1,1);ctx.restore()
 ctx.drawImage(p.r.domElement,0,0,w,h)
 const mode=p.buttons[p.current]?.textContent
 return {type:'model',mode:lite?LITE+mode:mode}
}

function snapshot(visible,title){
 const panes=visible.filter(p=>p.a)
 if(!panes.length)throw Error('モデルを開いてから赤ペンを選んでください')
 const vertical=panes.length===2&&getComputedStyle(panes[0].el.parentNode).flexDirection==='column'
 const header=34,gap=3
 const widths=panes.map(p=>p.stage.clientWidth),heights=panes.map(p=>p.stage.clientHeight+header)
 const span=values=>values.reduce((sum,v)=>sum+gap+v,-gap)
 const w=vertical?Math.max(...widths):span(widths),h=vertical?span(heights):Math.max(...heights)
 if(!w||h<=header)throw Error('表示領域を広げてください')
 const ratio=Math.min(2,3000/w,3000/h,Math.sqrt(4200000/(w*h)))
 const plate=document.createElement('canvas')
 plate.width=Math.round(w*ratio);plate.height=Math.round(h*ratio)
 const ctx=plate.getContext('2d')
 ctx.scale(ratio,ratio)
 ctx.fillStyle='#171b26';ctx.fillRect(0,0,w,h)
 let x=0,y=0
 return {plate,frames:panes.map(p=>{
  const w=p.stage.clientWidth,h=p.stage.clientHeight
  const rect=[x,y+header,w,h].map(v=>Math.round(v*ratio))
  ctx.save()
  ctx.translate(x,y)
  ctx.beginPath();ctx.rect(0,0,w,header);ctx.clip()
  ctx.fillStyle=p.i?'#81e6d5':'#c6b9ff'
  ctx.font='bold 14px "Segoe UI", "Yu Gothic UI", sans-serif'
  ctx.fillText(p.letter,12,22)
  ctx.fillStyle='#f0f3fc'
  ctx.font='13px "Yu Gothic UI", sans-serif'
  const img=p.stage.querySelector('img')
  const label=img?.alt||p.el.querySelector('.heading b').textContent
  // The saved image itself says that its textures were reduced.
  ctx.fillText(lite&&!img?LITE+label:label,34,22);ctx.restore()
  ctx.save()
  ctx.translate(x,y+header);ctx.beginPath();ctx.rect(0,0,w,h);ctx.clip()
  const view=paintStage(ctx,p,w,h)
  ctx.restore()
  if(vertical)y+=h+header+gap
  else x+=w+gap
  const cam=p.cam.clone()
  const info={letter:p.letter,id:p.a.id,name:title(p.a),file:p.a.file?p.a.file.name:p.a.url,
   fileVersion:p.a.fileVersion,rect,...view,
   camera:{position:cam.position.toArray(),quaternion:cam.quaternion.toArray(),target:p.orbit.target.toArray(),
           zoom:cam.zoom,projection:cam.projectionMatrix.toArray()},matrix:p.root?.matrixWorld.toArray()}
  return {info,cam,root:p.root,digest:p.digest}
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
 if(info.type==='model'&&root){
  const ray=new Raycaster()
  ray.setFromCamera(new Vector2(anchor.u*2-1,1-anchor.v*2),cam)
  const meshes=[]
  root.traverseVisible(m=>{if(m.isMesh&&m.material?.visible!==false)meshes.push(m)})
  const hit=ray.intersectObjects(meshes,false)[0]
  if(hit){
   const original=hit.object.userData.original
   anchor.surface={mesh:hit.object.name,material:(Array.isArray(original)?original[hit.face?.materialIndex]:original)?.name,
    point:root.worldToLocal(hit.point.clone()).toArray(),uv:hit.uv?.toArray(),triangle:hit.faceIndex}
  }
 }
 return anchor
}

function stroke(ctx,{tool,points,width}){
 const [x,y]=points[0],[u,v]=points.at(-1)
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

export function setupReview({$,panels,title,toast,request}){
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
   <label>太さ<input id="inkWidth" type="range" min="1" max="10" value="3" aria-label="線の太さ"></label>
   <button id="inkUndo" title="元に戻す（Ctrl+Z）" aria-label="元に戻す"><i data-lucide="undo-2"></i></button>
   <button id="inkRedo" title="やり直す（Ctrl+Y）" aria-label="やり直す"><i data-lucide="redo-2"></i></button>
   <button id="inkClear">全消去</button>
   <div class="push"></div>
   <button id="inkClose" aria-label="赤ペンを閉じる" title="閉じる（Esc）"><i data-lucide="x"></i></button>
  </div>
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
 function buttons(){
  undo.disabled=saving||!past.length
  redo.disabled=saving||!future.length
  $('#inkClear').disabled=saving||!marks.length
  save.disabled=saving||current!=null||(!marks.length&&!comment.value.trim())
  $('#inkClose').disabled=comment.disabled=saving
  status.textContent=saving?'保存中…':marks.length?marks.length+' 件の印':'画像に直接描けます'
 }
 function repaint(){
  ctx.drawImage(view.plate,0,0)
  for(const mark of marks)stroke(ctx,mark)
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
 canvas.onpointerdown=e=>{
  if(saving||current||e.button!==0)return
  e.preventDefault()
  canvas.focus({preventScroll:true})
  pointer=e.pointerId;canvas.setPointerCapture(pointer)
  const width=Number($('#inkWidth').value)*canvas.width/canvas.getBoundingClientRect().width
  current={tool,width:Math.round(width*10)/10,points:[point(e)]}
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
  try{view=snapshot(panels.filter(p=>!p.el.hidden),title)}
  catch(e){return toast(e.message)}
  canvas.width=view.plate.width;canvas.height=view.plate.height
  current=pointer=null;marks=[];past=[];future=[];comment.value=''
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
 save.onclick=async()=>{
  if(saving||current||save.disabled)return
  saving=true;buttons()
  try{
   const panels=await Promise.all(view.frames.map(async f=>({...f.info,sha256:await f.digest})))
   const result=await request({action:'save',comment:comment.value.trim(),marks,panels,image:canvas.toDataURL('image/png')})
   if(!result?.id)throw Error()
   editor.close()
   openHistory(result)
  }catch{status.textContent='保存できませんでした。空き容量を確認して再試行してください'}
  finally{saving=false;if(editor.open){const error=status.textContent;buttons();status.textContent=error}}
 }
}
