// Estimates for the loaded viewer. Do not count a typed array or bitmap
// twice when several panels share the backing CPU data. GPU contexts are
// independent, so we expose their resource counts separately.
export function memoryInfo(models){
 const pool=new Set(),photos=new Set(),vrmSources=new Set()
 let sharedVrmBytes=0,sharedGeometryBytes=0,sharedImageBytes=0,geometryBytes=0,imageBytes=0,vrmBytes=0
 const slots=models.map(p=>{
  const used=new Set()
  let bytes=0,images=0
  const count=a=>{
   const buffer=a?.array?.buffer
   if(!buffer||used.has(buffer))return
   used.add(buffer)
   bytes+=buffer.byteLength
   if(pool.has(buffer))sharedGeometryBytes+=buffer.byteLength
   else{pool.add(buffer);geometryBytes+=buffer.byteLength}
  }
  p.root?.traverse(m=>{
   if(!m.geometry)return
   count(m.geometry.index)
   Object.values(m.geometry.attributes).forEach(count)
   Object.values(m.geometry.morphAttributes).flat().forEach(count)
  })
  p.images?.forEachBitmap(b=>{
   const size=b.width*b.height*4
   images+=size
   if(photos.has(b))sharedImageBytes+=size
   else{photos.add(b);imageBytes+=size}
  })
  if(p.vrm?.bytes&&vrmSources.has(p.vrm.bytes))sharedVrmBytes+=p.vrm.bytes.byteLength
  else if(p.vrm?.bytes){
   vrmSources.add(p.vrm.bytes);vrmBytes+=p.vrm.bytes.byteLength
  }
  return {slot:p.letter,id:p.a?.id||null,open:!p.el.hidden,geometryBytes:bytes,imageBytes:images,
   displayBytes:(p.display.memoryBytes?.()||0)+(p.diffBytes||0),context:!!p.r,
   colorBufferBytes:p.r?p.canvas.width*p.canvas.height*4:0,
   gpuGeometries:p.r?.info.memory.geometries||0,gpuTextures:p.r?.info.memory.textures||0}
 })
 const displayBytes=slots.reduce((n,p)=>n+p.displayBytes,0)
 const colorBufferBytes=slots.reduce((n,p)=>n+p.colorBufferBytes,0)
 return {estimatedBytes:geometryBytes+imageBytes+vrmBytes+displayBytes+colorBufferBytes,
  geometryBytes,imageBytes,vrmBytes,displayBytes,colorBufferBytes,sharedGeometryBytes,sharedImageBytes,sharedVrmBytes,
  contexts:slots.filter(p=>p.context).length,slots,
  scope:'読み込み済み形状・画像・VRM元データ・追加表示・描画色バッファの概算。JS全体、描画ドライバー、検査中の一時領域や実VRAMは含みません。'}
}

export function memoryDialog(models){
 const button=document.querySelector('#memoryInfo')
 const dlg=document.createElement('dialog')
 dlg.className='workDialog memoryDialog'
 dlg.innerHTML='<h3>メモリ使用量の目安</h3><div class="memoryBody"></div><p></p><div class="workActions"><button>閉じる</button></div>'
 document.body.append(dlg)
 const mib=n=>(n/1048576).toLocaleString('ja-JP',{maximumFractionDigits:1})+' MiB'
 const draw=()=>{
  const m=memoryInfo(models)
  const box=dlg.querySelector('.memoryBody')
  box.replaceChildren()
  for(const [key,value] of [['表示に使用',mib(m.estimatedBytes)],['データ共有で削減',mib(m.sharedGeometryBytes+m.sharedImageBytes+m.sharedVrmBytes)],['3D 描画領域',m.contexts+' 個'],...m.slots.filter(p=>p.id).map(p=>[p.slot+'　'+p.id,mib(p.geometryBytes+p.imageBytes+p.displayBytes+p.colorBufferBytes)])]){
   const row=document.createElement('div'),name=document.createElement('span'),size=document.createElement('b')
   name.textContent=name.title=key;size.textContent=value
   row.append(name,size);box.append(row)
  }
  dlg.querySelector('p').textContent=m.scope+' 各画面の数値には共有分を含みます。'
 }
 let timer
 button.onclick=()=>{draw();dlg.showModal();timer=setInterval(draw,2000)}
 dlg.querySelector('button').onclick=()=>dlg.close()
 dlg.onclose=()=>clearInterval(timer)
}
