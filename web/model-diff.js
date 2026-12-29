import * as T from 'three'
import {parts} from './inspection-render.js'
import {prismSource} from './parts.js'

// Vertices are read directly from the two unmodified BufferAttributes. A
// displayed heat map needs just one R8 texel per vertex on changed meshes.
const DEFAULT_MM = .2
const MAX_PARTS = 4096
const MAX_TEXELS = 4096 * 4096
const SURFACE_LIMIT = 400_000
const pointMm = p => [p.x*1000,p.y*1000,p.z*1000]
const millimeters = n => n == null ? '—' : n.toLocaleString('ja-JP',{maximumFractionDigits:4})+' mm'
const scaleRange = threshold => Math.max(.2,threshold*4)
const heat = (d,threshold) => d <= threshold ? 0 : 1+Math.round(254*Math.min(1,(d-threshold)/scaleRange(threshold)))
const textureWidth = count => Math.min(count,Math.max(512,Math.ceil(count/4096)))

function options(input) {
 if (!input || typeof input!=='object' || Array.isArray(input) ||
     Object.keys(input).some(k=>!['thresholdMm','show','reset'].includes(k))) throw Error('差分の引数を確認してください。')
 const {thresholdMm=DEFAULT_MM,show=true,reset=false}=input
 if (!Number.isFinite(thresholdMm) || thresholdMm<0 || thresholdMm>100000) throw Error('閾値は 0〜100000 mm で指定してください。')
 if (typeof show!=='boolean' || typeof reset!=='boolean') throw Error('show と reset は真偽値で指定してください。')
 return {thresholdMm,show,reset}
}

function modelParts(panel) {
 const list=parts(panel)
 if (!list.length || list.length>MAX_PARTS) throw Error('1〜4096 個のメッシュを含むモデルを選んでください。')
 for (const part of list) {
  const {mesh}=part
  if (mesh.isInstancedMesh || mesh.isBatchedMesh) throw Error('インスタンスと一括描画のメッシュは頂点差分に対応していません。')
  part.pos=mesh.geometry.attributes.position
  part.index=mesh.geometry.index
  if (!part.pos?.count) throw Error('頂点を読めないメッシュがあります。')
  // The panel's outer group has the fit, centering and viewer rotation. Stop
  // before that group, retaining the source file's own node transforms.
  part.matrix=new T.Matrix4()
  for (let node=mesh;node!==panel.root;node=node.parent) {
   if (node.matrixAutoUpdate) node.updateMatrix()
   part.matrix.premultiply(node.matrix)
  }
 }
 return list
}

function byName(list) {
 const map=new Map()
 for (const part of list) map.set(part.name,map.has(part.name)?null:part)
 return map
}

function read(part,i,point) {
 point.fromBufferAttribute(part.pos,i).applyMatrix4(part.matrix)
 if (!Number.isFinite(point.x+point.y+point.z)) throw Error('頂点座標に不正な値があります。')
 return point
}

// Yield between blocks, including for the headless WebView where animation
// frames can be suspended. Never copy a model into a worker for exact diffs.
const yieldTask = () => globalThis.scheduler?.yield?.() ?? new Promise(resolve=>setTimeout(resolve,0))
async function sameTopology(a,b,signal) {
 if (a.pos.count!==b.pos.count || a.index?.count!==b.index?.count) return false
 if (!a.index) return true
 for (let i=0;i<a.index.count;i++) {
  if (a.index.getX(i)!==b.index.getX(i)) return false
  if ((i&262143)===262143) {await yieldTask();signal.throwIfAborted()}
 }
 return true
}

async function measurePair(a,b,threshold,colors,signal) {
 const count=b.pos.count, p=new T.Vector3(), q=new T.Vector3()
 let sum=0, max=-1, changed=0, vertex=0, pixels
 for (let i=0;i<count;i++) {
  const distance=read(a,i,p).distanceTo(read(b,i,q))*1000
  sum+=distance
  if (distance>threshold) {
   changed++
   if (colors) {
    if (!pixels) {
     const width=textureWidth(count)
     pixels=new Uint8Array(width*Math.ceil(count/width))
     colors.set(b.mesh,pixels)
    }
    pixels[i]=heat(distance,threshold)
   }
  }
  if (distance>max) {max=distance;vertex=i}
  if ((i&32767)===32767) {await yieldTask();signal.throwIfAborted()}
 }
 const worst={part:b.name,vertex,fromMm:pointMm(read(a,vertex,p)),positionMm:pointMm(read(b,vertex,q))}
 const source=prismSource(b.mesh)
 if (source) {
  worst.sourceObjectId=source.objectId
  worst.sourceVertex=b.mesh.geometry.attributes._prism_vertex.getX(vertex)
 }
 return {name:b.name,vertices:count,changedVertices:changed,maxMm:max,meanMm:sum/count,worst}
}

// Only the bounded topology fallback builds transferable arrays. The surface
// worker expects the trial first, i.e. B in this A → B workflow.
function surfaceInput(list,transfer) {
 return list.map(part=>{
  const p=new Float32Array(part.pos.count*3), v=new T.Vector3()
  const index=new Uint32Array(part.index?.count??part.pos.count)
  for (let i=0;i<part.pos.count;i++) read(part,i,v).toArray(p,i*3)
  for (let i=0;i<index.length;i++) index[i]=part.index?part.index.getX(i):i
  transfer.push(p.buffer,index.buffer)
  return {name:part.name,p,index}
 })
}

function surfaceWorker(request,transfer,signal) {
 return new Promise((resolve,reject)=>{
  const worker=new Worker(new URL('./inspection-dispatch.js',import.meta.url),{type:'module'})
  const stop=()=>{
   signal.removeEventListener('abort',abort)
   worker.terminate()
  }
  const abort=()=>{stop();reject(signal.reason)}
  signal.addEventListener('abort',abort,{once:true})
  worker.onmessage=({data})=>{
   stop()
   if (data.error) reject(Error(data.error))
   else resolve(data)
  }
  worker.onerror=worker.onmessageerror=()=>{stop();reject(Error('表面距離を取得できませんでした。'))}
  try {worker.postMessage(request,transfer)} catch (error) {stop();reject(error)}
 })
}

function surfaceSummary({maxMm,meanMm,p95Mm,worst,samples,over}) {
 return {maxMm,meanMm,p95Mm,samples,over,positionMm:worst.slice(0,3).map(n=>n*1000)}
}

export async function measureModelDiff(panels,input,signal=new AbortController().signal,runSurface=surfaceWorker) {
 const {thresholdMm,show}=options(input)
 const [a,b]=panels.map(modelParts)
 const before=byName(a), after=byName(b)
 const addedParts=[...after.keys()].filter(n=>!before.has(n))
 const removedParts=[...before.keys()].filter(n=>!after.has(n))
 const notes=[
  '表示用の移動・回転・拡縮を除いた基準形状を比較。自動位置合わせなし。1 単位を 1 m とします。',
  '同名で一意のメッシュの同じ頂点番号を比較します。頂点順序の入れ替え、ポーズ、表情、材質の変更は判定できません。',
 ]
 if (panels.some(p=>p.a?.ext==='FBX')) notes.push('FBX は書き出し時の単位と軸を確認してください。')
 const report={from:'A',to:'B',modelA:panels[0].a?.id,modelB:panels[1].a?.id,
  thresholdMm,show,method:'vertices',comparedVertices:0,changedVertices:0,maxMm:null,meanMm:null,
  worst:null,changedParts:[],addedParts,removedParts,unmatched:[],parts:[],notes}
 const colors=show?new Map():null
 let sum=0, samples=null
 if (show && b.reduce((n,m)=>n+m.pos.count,0)>MAX_TEXELS) throw Error('色分けは約 1677 万頂点までです。数値のみの取得には show: false を指定してください。')
 for (const [name,current] of after) {
  signal.throwIfAborted()
  if (!before.has(name)) continue
  const previous=before.get(name)
  if (!current || !previous || !await sameTopology(previous,current,signal)) {
   report.unmatched.push({name,reason:current&&previous?'topology':'duplicate'})
   continue
  }
  const part=await measurePair(previous,current,thresholdMm,colors,signal)
  report.parts.push(part)
  if (part.changedVertices) report.changedParts.push(name)
  report.comparedVertices+=part.vertices
  report.changedVertices+=part.changedVertices
  sum+=part.meanMm*part.vertices
  if (report.maxMm===null || part.maxMm>report.maxMm) {
   report.maxMm=part.maxMm
   report.worst=part.worst
  }
 }
 if (report.comparedVertices) report.meanMm=sum/report.comparedVertices
 if (addedParts.length || removedParts.length || report.unmatched.length) {
  report.method='partial'
  notes.push('頂点の集計は対応できた部品だけです。追加・削除はメッシュ名の差で、改名を含みます。')
  const all=[...a,...b]
  if (all.reduce((n,m)=>n+m.pos.count,0)>SURFACE_LIMIT ||
      all.reduce((n,m)=>n+(m.index?.count??m.pos.count),0)>SURFACE_LIMIT*3) {
   notes.push('表面の自動比較は合計 40 万頂点・40 万三角形までです。検証の「表面距離」で対象部品を絞ってください。')
  } else {
   signal.throwIfAborted()
   const transfer=[]
   const request={kind:'surface',a:surfaceInput(b,transfer),b:surfaceInput(a,transfer),options:{samples:8192,toleranceMm:thresholdMm}}
   try {
    const result=await runSurface(request,transfer,signal)
    signal.throwIfAborted()
    report.surface={aToB:surfaceSummary(result.before),bToA:surfaceSummary(result.after)}
    notes.push('表面は全体の標本から相手の最近面までの距離です。頂点変位とは別の近似値です。',...result.warnings)
    if (show) samples=result.after.heat
    if (!report.comparedVertices) report.method='surface'
   } catch (error) {
    signal.throwIfAborted()
    notes.push('表面の自動比較を省略しました。'+error.message)
   }
  }
 }
 signal.throwIfAborted()
 return {report,colors,samples}
}

// gl_VertexID indexes the original mesh. Keep geometry, joint data, morph
// targets and materials intact. The texture is local to this display only.
function heatMaterial(mesh,pixels) {
 const width=textureWidth(mesh.geometry.attributes.position.count)
 const texture=new T.DataTexture(pixels,width,pixels.length/width,T.RedFormat)
 texture.needsUpdate=true
 const material=new T.MeshStandardMaterial({side:T.DoubleSide,roughness:1})
 material.onBeforeCompile=shader=>{
  shader.uniforms.displacementHeat={value:texture}
  shader.vertexShader='uniform sampler2D displacementHeat; varying vec3 heatTint;\n'+
   shader.vertexShader.replace('#include <begin_vertex>',[
    '#include <begin_vertex>',
    'int w = textureSize(displacementHeat, 0).x;',
    'float t = texelFetch(displacementHeat, ivec2(gl_VertexID % w, gl_VertexID / w), 0).r;',
    'heatTint = t == 0.0 ? vec3(0.18,0.34,0.62) : mix(vec3(1.,0.65,0.04), vec3(1.,0.02,0.025), t);'
   ].join('\n'))
  shader.fragmentShader='varying vec3 heatTint;\n'+
   shader.fragmentShader.replace('#include <color_fragment>','#include <color_fragment>\ndiffuseColor.rgb *= heatTint;')
 }
 material.addEventListener('dispose',()=>texture.dispose())
 return material
}

function dots(panel,points,threshold,marker=false) {
 const geometry=new T.BufferGeometry()
 const positions=new Float32Array(points.length*3), colors=new Float32Array(points.length*3)
 const yellow=new T.Color(0xffbc24), red=new T.Color(0xff2526)
 for (const [i,[x,y,z,mm]] of points.entries()) {
  positions.set([x,y,z],i*3)
  const color=marker?new T.Color(0xfe175a):mm<=threshold?new T.Color(0x638bcf):yellow.clone().lerp(red,heat(mm,threshold)/255)
  color.toArray(colors,i*3)
 }
 geometry.setAttribute('position',new T.BufferAttribute(positions,3))
 geometry.setAttribute('color',new T.BufferAttribute(colors,3))
 const material=new T.PointsMaterial({vertexColors:true,size:marker?15:5,sizeAttenuation:false,
  depthTest:!marker,depthWrite:false,transparent:true})
 material.onBeforeCompile=shader=>{
  shader.fragmentShader=shader.fragmentShader.replace('#include <color_fragment>',
   '#include <color_fragment>\nfloat d = length(gl_PointCoord - vec2(0.5)); if (d > 0.5) discard;\n'+
    (marker?'if (d > 0.31 && d < 0.41) diffuseColor.rgb=vec3(1.0);':''))
 }
 material.customProgramCacheKey=()=>marker?'model-diff-peak':'model-diff-samples'
 const group=new T.Points(geometry,material)
 group.frustumCulled=false
 group.matrixWorldAutoUpdate=false
 group.matrixWorld=panel.root.matrixWorld
 group.renderOrder=marker?1001:1000
 // Inspection render passes already suppress renderables outside the root.
 panel.scene.add(group)
 return ()=>{panel.scene.remove(group);geometry.dispose();material.dispose()}
}

function paint(panel,{report,colors,samples}) {
 const resources=[],materials=new Map(),unchanged=new T.MeshStandardMaterial({color:0x769ecf,roughness:1,side:T.DoubleSide})
 const hidden=new T.MeshBasicMaterial({visible:false})
 resources.push(()=>{unchanged.dispose();hidden.dispose()})
 let bytes=0
 const matched=new Set(report.parts.map(p=>p.name))
 const list=parts(panel), surfaces=new Set(list.map(p=>p.mesh))
 panel.root.traverse(mesh=>{
  if (mesh.isMesh && !surfaces.has(mesh)) {
   materials.set(mesh,mesh.material)
   mesh.material=hidden
  }
 })
 for (const {mesh,name} of list) {
  if (!matched.has(name)) continue
  materials.set(mesh,mesh.material)
  if (!colors.has(mesh)) {mesh.material=unchanged;continue}
  const material=heatMaterial(mesh,colors.get(mesh))
  bytes+=colors.get(mesh).byteLength
  mesh.material=material
  resources.push(()=>material.dispose())
 }
 if (samples?.length) {
  bytes+=samples.length*24
  resources.push(dots(panel,samples,report.thresholdMm))
 }
 const peak=report.worst || report.surface?.bToA
 if (peak && (report.maxMm??peak.maxMm)>0) {
  bytes+=24
  resources.push(dots(panel,[[...peak.positionMm.map(n=>n/1000),0]],report.thresholdMm,true))
 }
 panel.diffBytes=2*bytes // CPU arrays and the associated GPU buffers
 panel.diffThresholdMm=report.thresholdMm
 panel.dirty=true
 return ()=>{
  for (const [mesh,material] of materials) mesh.material=material
  for (const dispose of resources) dispose()
  delete panel.diffBytes
  delete panel.diffThresholdMm
  panel.r.renderLists.dispose()
  panel.dirty=true
 }
}

function summary(panel,report,update,close,expanded) {
 const doc=panel.el.ownerDocument, box=doc.createElement('details')
 box.id='diffSummary'
 box.className='diffSummary'
 box.open=expanded
 box.innerHTML=[
  '<summary><b></b><span></span></summary>',
  '<div class="diffBody">',
   '<form><label>閾値<input id="diffThreshold" type="number" min="0" max="100000" step="any" required>mm</label><button>再計測</button></form>',
   '<div class="diffLegend"><span>閾値以内</span><span>超過</span><span></span></div>',
   '<div class="diffResults"></div>',
   '<button type="button" id="diffClear">差分を解除</button>',
  '</div>'
 ].join('')
 const {thresholdMm,comparedVertices,changedVertices,surface,worst}=report
 const find=s=>box.querySelector(s)
 const label=comparedVertices?'頂点変位':'表面距離'
 const max=comparedVertices?report.maxMm:surface?.bToA.maxMm
 find('b').textContent='A → B　'+label+'　'+(max==null?'対象外':'最大 '+millimeters(max))
 find('summary span').textContent=comparedVertices?
  millimeters(thresholdMm)+' 超　'+changedVertices.toLocaleString()+' / '+comparedVertices.toLocaleString()+' 頂点':
  surface?'B → A の表面標本':'頂点の対応なし'
 find('input').value=thresholdMm
 find('input').setAttribute('aria-label','変位の閾値（mm）')
 find('summary').title='閾値・最大位置・変更部品と計測条件を確認'
 box.onkeydown=event=>{
  if (event.key!=='Escape'||!box.open) return
  event.stopPropagation()
  box.open=false
  find('summary').focus()
 }
 find('form').onsubmit=event=>{event.preventDefault();update(find('input').valueAsNumber)}
 find('#diffClear').onclick=close
 find('.diffLegend span:last-child').textContent=millimeters(thresholdMm+scaleRange(thresholdMm))+' 以上'
 const results=find('.diffResults')
 function line(text,muted=false) {
  const el=doc.createElement(muted?'small':'p')
  el.textContent=text
  results.append(el)
 }
 if (worst) {
  line('平均 '+millimeters(report.meanMm)+'　変更 '+report.changedParts.length+' 部品')
  line('最大位置　'+worst.part+'　頂点 #'+worst.vertex)
  line('B の XYZ　'+worst.positionMm.map(n=>Number(n.toFixed(3))).join(', ')+' mm',true)
 }
 if (surface) {
  line('表面の最大距離（標本）')
  line('A → B　'+millimeters(surface.aToB.maxMm)+'　B → A　'+millimeters(surface.bToA.maxMm))
 }
 for (const part of report.parts.filter(p=>p.changedVertices).sort((a,b)=>b.maxMm-a.maxMm).slice(0,20)) {
  line(part.name+'　'+millimeters(part.maxMm)+'・'+part.changedVertices.toLocaleString()+' 頂点')
 }
 if (report.changedParts.length>20) line('最大変位の大きい 20 部品を表示しています。',true)
 for (const [kind,names] of [['追加',report.addedParts],['削除',report.removedParts],['対応なし',report.unmatched.map(x=>x.name)]]) {
  if (names.length) line(kind+'　'+names.slice(0,20).join('、')+(names.length>20?' ほか '+(names.length-20)+' 件':''))
 }
 if (max>0) line('赤い丸は B 側の最大位置です。閾値以内や手前の面に隠れた位置も示します。',true)
 for (const note of report.notes) line(note,true)
 panel.stage.append(box)
 return box
}

export function setupModelDiff({panels,bar,toast,lite}) {
 const [a,b]=panels
 const button=bar.ownerDocument.createElement('button')
 button.id='diffOpen'
 button.type='button'
 button.innerHTML='<i data-lucide="diff"></i>差分'
 button.setAttribute('aria-pressed','false')
 const status=bar.ownerDocument.createElement('span')
 status.id='diffStatus'
 status.setAttribute('role','status')
 status.setAttribute('aria-atomic','true')
 button.setAttribute('aria-describedby',status.id)
 bar.querySelector('#save').before(button,status)
 const available=()=>panels.every(p=>p.root&&!p.busy&&!p.missing&&!p.reference&&!p.el.hidden)
 let active, pending
 function remove(restore) {
  if (!active) return
  const {box,dispose,root,mode,state}=active
  active=null
  delete b.clearModelDiff
  delete a.clearModelDiff
  b.el.removeEventListener('partchange',selectionChanged)
  box.remove()
  dispose()
  status.textContent='差分を解除しました。'
  button.removeAttribute('aria-controls')
  button.setAttribute('aria-pressed','false')
  button.title='A から B への変位と変更部品を表示'
  if (restore && b.root===root) {
   b.mode(mode)
   if (state) return Promise.resolve(b.display.restore(state)).catch(e=>toast(e.message))
  }
 }
 function selectionChanged() {
  // Keep the new selection. Redraw it in the mode that preceded the map,
  // rather than replaying a previous selection over the user's new one.
  const mode=active.mode
  pending?.abort()
  remove(false)
  b.mode(mode)
 }
 async function clear() {
  pending?.abort()
  await remove(true)
  return {show:false}
 }
 function refresh() {
  if (!available() || active && (a.root!==active.source || b.root!==active.root)) clear()
  button.hidden=panels.some(p=>p.el.hidden)
  button.disabled=lite||!!pending||!available()
  button.setAttribute('aria-busy',String(!!pending))
  button.title=lite?'通常品質で差分を確認できます':!available()?'A と B に比較するモデルを開いてください':
   active?'差分を解除して元の表示に戻す':'A から B への変位と変更部品を表示'
  button.setAttribute('aria-pressed',String(!!active))
 }
 async function compare(input={}) {
  const {thresholdMm,show,reset}=options(input)
  if (reset) return clear()
  if (lite) throw Error('軽量プレビューでは差分を利用できません。')
  if (!available()) throw Error('A と B にモデルを読み込んでください。')
  if (pending) throw Error('差分を計測しています。')
  const source=a.root,root=b.root,controller=new AbortController()
  pending=controller
  if (show) status.textContent='A から B への差分を計測中です。'
  refresh()
  try {
   const measured=await measureModelDiff(panels,{thresholdMm,show},controller.signal)
   if (source!==a.root||root!==b.root||!available()) throw Error('表示モデルが変わりました。再計測してください。')
   if (show) {
    const expanded=active?.box.open??false
    const restoreFocus=active?.box.contains(b.el.ownerDocument.activeElement)
    const mode=active?.mode??b.current, state=active?.state??b.display?.snapshot?.()
    remove(false)
    if (b.display?.selectParts) await b.display.selectParts({mode:'reset'})
    controller.signal.throwIfAborted()
    b.mode(1)
    const dispose=paint(b,measured)
    const box=summary(b,measured.report,threshold=>request(threshold),()=>{
     clear()
     button.focus({preventScroll:true})
    },expanded)
    active={box,dispose,mode,state,root,source,thresholdMm}
    status.textContent=box.querySelector('b').textContent+'。'+box.querySelector('summary span').textContent
    if (box.ownerDocument===button.ownerDocument) button.setAttribute('aria-controls',box.id)
    if (restoreFocus) box.querySelector('input').focus({preventScroll:true})
    // The panel notifies us before changing mode or releasing its model.
    a.clearModelDiff=clear
    b.clearModelDiff=()=>{pending?.abort();remove(false)}
    b.el.addEventListener('partchange',selectionChanged)
   }
   return measured.report
  } catch (error) {
   if (show) status.textContent=error.name==='AbortError'?'差分の計測を中止しました。':error.message
   throw error
  } finally {
   pending=null
   refresh()
  }
 }
 function request(thresholdMm) {
  compare({thresholdMm}).catch(e=>{if(e.name!=='AbortError') toast(e.message)})
 }
 button.onclick=()=>{if(active) clear();else request(DEFAULT_MM)}
 refresh()
 return {compare,clear,refresh,snapshot:keys=>active?{thresholdMm:active.thresholdMm,show:true,...(keys&&{before:{mode:keys[active.mode],selection:active.state}})}:null}
}
