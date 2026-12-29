import * as T from 'three'
import {drawObject, partsController, prismSource} from './parts.js'
import {uvChecker, checkerChannel, checkerSettings} from './uv-checker.js'

// Admission limits apply before copying any arrays. One worker processes
// one geometry at a time across all panels, including during live reloads.
const MAX_FACES = 600_000, MAX_TOTAL = 1_500_000, MAX_VERTICES = 3_000_000
let queue = Promise.resolve()

function readGeometry({geometry:g, source}) {
  const p = g.attributes.position
  const position = new Float32Array(p.count * 3)
  for (let i = 0; i < p.count; i++) {
    position[3*i] = p.getX(i)
    position[3*i+1] = p.getY(i)
    position[3*i+2] = p.getZ(i)
  }
  const input = {position, index: g.index?.array.slice(), groups: g.groups}
  if (source) {
    input.source = {}
    for (const key of ['vertex','face','corners','next']) {
      const attr = g.attributes['_prism_'+key]
      const data = input.source[key] = new Uint32Array(p.count)
      for (let i=0; i<p.count; i++) {
        const value = attr.getX(i)
        if (!Number.isSafeInteger(value) || value < 0) throw Error('元の面情報を確認できません')
        data[i] = value
      }
    }
  }
  return input
}

function measure(entries, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve()
    const worker = new Worker(new URL('./mesh-worker.js', import.meta.url), {type:'module'})
    let index = 0
    const stop = () => {
      signal.removeEventListener('abort', abort)
      worker.terminate()
    }
    const abort = () => { stop(); resolve() }
    const failure = event => { event?.preventDefault(); stop(); reject(Error('面構成を解析できませんでした')) }
    signal.addEventListener('abort', abort, {once:true})
    function next() {
      if (index === entries.length) return abort()
      try {
        const input = readGeometry(entries[index])
        const transfer = [input.position.buffer]
        if (input.index) transfer.push(input.index.buffer)
        for (const field of Object.values(input.source || {})) transfer.push(field.buffer)
        worker.postMessage(input, transfer)
      } catch { failure() }
    }
    worker.onmessage = ({data}) => { entries[index++].result = data; next() }
    worker.onmessageerror = worker.onerror = failure
    next()
  })
}

// The mask identifies one suppressed edge on each paired triangle. Every
// unpaired triangle keeps its three edges, exactly as in triangle mode.
export function wireIndices(geometry, result) {
  const {hidden, quads} = result
  const Index = geometry.attributes.position.count < 65535 ? Uint16Array : Uint32Array
  const out = new Index((hidden.length * 3 - quads * 2) * 2)
  const index = geometry.index?.array
  let n = 0
  for (let i = 0; i < hidden.length; i++) {
    for (let k = 0; k < 3; k++) {
      if (hidden[i] === k) continue
      const a = i*3 + k, b = i*3 + (k+1)%3
      out[n++] = index ? index[a] : a
      out[n++] = index ? index[b] : b
    }
  }
  return out
}

// Draw lines outside the inspection root. Reuse the mesh's vertex buffers,
// skeleton and live morph weights, but own a separate edge index buffer.
function addWire(panel, mesh, result, material) {
  const source = mesh.geometry
  const geometry = new T.BufferGeometry()
  for (const key of ['position','normal','skinIndex','skinWeight']) {
    if (source.attributes[key]) geometry.setAttribute(key, source.attributes[key])
  }
  geometry.setIndex(new T.BufferAttribute(wireIndices(source, result), 1))
  geometry.morphAttributes = source.morphAttributes
  geometry.morphTargetsRelative = source.morphTargetsRelative
  return drawObject(panel, mesh, geometry, material, true)
}

const swatch = i => new T.Color().setHSL((0.61 + i * 0.618034) % 1, 0.66, 0.53, T.SRGBColorSpace)

// Draw actual UV coordinates in bounded batches. Neither a second WebGL
// context nor a permanent texture atlas is needed for this view.
function uvView(panel, meshes, channels, saved, parts, changed, initialChannel) {
  const doc = panel.el.ownerDocument, canvas = doc.createElement('canvas')
  const tools = doc.createElement('div')
  canvas.className = 'meshUV'
  canvas.setAttribute('aria-label','UV 展開図。ドラッグで移動、ホイールで拡大')
  tools.className = 'uvTools'
  tools.innerHTML = '<select aria-label="UV チャンネル"></select><button title="UV 全体を表示">全体</button>'
  const select = tools.querySelector('select')
  for (const key of channels) select.add(new Option(key === 'uv' ? 'UV 0' : 'UV ' + key.slice(2), key))
  panel.stage.append(canvas,tools)
  const context = canvas.getContext('2d')
  const view = {canvas,channel:initialChannel,origin:[0,1],scale:[1,-1],dispose,draw,
    snapshot:()=>({channel:view.channel,center:[centerU,centerV],span})}
  let centerU, centerV, span, frame = 0, host, drag
  function fit() {
    let minU = 0, minV = 0, maxU = 1, maxV = 1
    for (const mesh of meshes) {
      const uv = mesh.geometry.attributes[view.channel]
      if (!uv) continue
      for (let i = 0; i < uv.count; i++) {
        const u = uv.getX(i), v = uv.getY(i)
        if (!Number.isFinite(u) || !Number.isFinite(v)) continue
        minU = Math.min(minU,u); minV = Math.min(minV,v)
        maxU = Math.max(maxU,u); maxV = Math.max(maxV,v)
      }
    }
    centerU = (minU+maxU)/2
    centerV = (minV+maxV)/2
    span = Math.max(maxU-minU,maxV-minV)
    draw()
  }
  function draw() {
    if (frame && !host.closed) host.cancelAnimationFrame(frame)
    const w = panel.stage.clientWidth, h = panel.stage.clientHeight
    if (!w || !h) return
    host = canvas.ownerDocument.defaultView
    const ratio = Math.min(2, host.devicePixelRatio, 2048/Math.max(w,h))
    const cw = Math.round(w*ratio), ch = Math.round(h*ratio)
    if (canvas.width !== cw) canvas.width = cw
    if (canvas.height !== ch) canvas.height = ch
    const side = Math.max(1, Math.min(w,h)-40) / span
    const x = w/2-centerU*side, y = h/2+centerV*side
    view.origin = [x/w,y/h]
    view.scale = [side/w,-side/h]
    const g = context
    g.setTransform(cw/w,0,0,ch/h,0,0)
    g.fillStyle = '#eef2fb'; g.fillRect(0,0,w,h)
    g.fillStyle = '#fff'; g.fillRect(x,y-side,side,side)
    g.strokeStyle = '#e1e7f2'; g.lineWidth = 1
    g.beginPath()
    for (let k = 1; k < 10; k++) {
      const d = k*side/10
      g.moveTo(x+d,y); g.lineTo(x+d,y-side)
      g.moveTo(x,y-d); g.lineTo(x+side,y-d)
    }
    g.stroke()
    g.strokeStyle = '#899aba'; g.strokeRect(x,y-side,side,side)
    g.fillStyle = '#526685'; g.font = '11px system-ui'
    g.fillText('0',x-10,y+12); g.fillText('U 1',x+side-17,y+13); g.fillText('V 1',x,y-side-5)
    let part = 0, offset = 0
    canvas.dataset.pending = 'true'
    function batch() {
      const deadline = performance.now()+7
      while (part < meshes.length) {
        const mesh = meshes[part], geometry = mesh.geometry
        const uv = geometry.attributes[view.channel], index = geometry.index?.array
        if (!uv) { part++; continue }
        const count = index ? index.length : geometry.attributes.position.count
        const end = Math.min(count, offset + 1536)
        g.strokeStyle = 'hsl(' + ((220+part*137)%360) + ' 57% 38% / 73%)'
        g.lineWidth = 0.8
        const paths = []
        for (; offset+2 < end; offset+=3) {
          const state = parts.style(mesh,offset/3)
          if (state < 0) continue
          const path = paths[state] ??= new Path2D()
          const a = index ? index[offset] : offset
          const b = index ? index[offset+1] : offset+1
          const c = index ? index[offset+2] : offset+2
          path.moveTo(x+uv.getX(a)*side,y-uv.getY(a)*side)
          path.lineTo(x+uv.getX(b)*side,y-uv.getY(b)*side)
          path.lineTo(x+uv.getX(c)*side,y-uv.getY(c)*side)
          path.closePath()
        }
        if (paths[0]) g.stroke(paths[0])
        if (paths[3]) { g.strokeStyle = '#45527440'; g.stroke(paths[3]) }
        if (paths[1]) {
          g.fillStyle = '#387aff66'; g.strokeStyle = '#133cae'
          g.fill(paths[1]); g.stroke(paths[1])
        }
        if (paths[2]) {
          g.fillStyle = '#ff8e2c'; g.strokeStyle = '#bd3d04'; g.lineWidth = 2
          g.fill(paths[2]); g.stroke(paths[2])
        }
        if (offset+2 >= count) { offset=0; part++ }
        if (performance.now() > deadline && part < meshes.length) {
          frame = host.requestAnimationFrame(batch)
          return
        }
      }
      frame = 0
      delete canvas.dataset.pending
    }
    batch()
  }
  canvas.onwheel = event => {
    event.preventDefault()
    const next = Math.max(0.005, Math.min(100,span*Math.exp(Math.sign(event.deltaY)*0.16)))
    const [u,v] = view.scale
    centerU += (event.offsetX/canvas.clientWidth-0.5)/u*(1-next/span)
    centerV += (event.offsetY/canvas.clientHeight-0.5)/v*(1-next/span)
    span = next
    draw()
    changed()
  }
  canvas.onpointerdown = event => {
    if (event.button) return
    canvas.setPointerCapture(event.pointerId)
    drag = {id:event.pointerId,x:event.clientX,y:event.clientY,u:centerU,v:centerV}
  }
  canvas.onpointermove = event => {
    if (drag?.id !== event.pointerId) return
    centerU = drag.u - (event.clientX-drag.x)/canvas.clientWidth/view.scale[0]
    centerV = drag.v - (event.clientY-drag.y)/canvas.clientHeight/view.scale[1]
    draw()
  }
  canvas.onlostpointercapture = () => { drag = null; changed() }
  select.onchange = () => { view.channel = select.value; fit(); changed() }
  tools.querySelector('button').onclick = () => { fit(); changed() }
  let observed = ''
  const observer = new ResizeObserver(() => {
    const size = panel.stage.clientWidth + 'x' + panel.stage.clientHeight
    if (size !== observed || host !== canvas.ownerDocument.defaultView) draw()
    observed = size
  })
  observer.observe(panel.stage)
  select.value = initialChannel
  if (saved && saved.channel === initialChannel) {
    centerU = saved.center[0]; centerV = saved.center[1]; span = saved.span
    draw()
  } else fit()
  observed = panel.stage.clientWidth + 'x' + panel.stage.clientHeight
  function dispose() {
    observer.disconnect()
    if (frame && !host.closed) host.cancelAnimationFrame(frame)
    canvas.width = canvas.height = 1
    canvas.remove()
    tools.remove()
  }
  return view
}

function bundleMaterial(first, labels) {
  const material = new T.MeshStandardMaterial({side:T.DoubleSide, roughness:0.8})
  if (!labels) {
    material.color.copy(swatch(first))
    return material
  }
  // A vertex lookup texture avoids adding attributes to the original model,
  // splitting its draw calls or duplicating heavy skinned mesh geometry.
  const width = Math.min(1024, labels.length), height = Math.ceil(labels.length / width)
  const pixels = new Uint8Array(width * height * 4)
  const palette = Array.from({length:256}, (_, i) => swatch(first+i))
  for (let i = 0; i < labels.length; i++) {
    const c = palette[labels[i] % palette.length]
    pixels[i*4] = Math.round(c.r*255)
    pixels[i*4+1] = Math.round(c.g*255)
    pixels[i*4+2] = Math.round(c.b*255)
    pixels[i*4+3] = 255
  }
  const colors = new T.DataTexture(pixels, width, height)
  material.userData.lookupBytes = pixels.byteLength
  colors.needsUpdate = true
  material.onBeforeCompile = shader => {
    shader.uniforms.bundleColors = {value:colors}
    shader.vertexShader = 'uniform sampler2D bundleColors; varying vec3 strandColor;\n' +
      shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
        int colorWidth = textureSize(bundleColors, 0).x;
        strandColor = texelFetch(bundleColors, ivec2(gl_VertexID % colorWidth, gl_VertexID / colorWidth), 0).rgb;`)
    shader.fragmentShader = 'varying vec3 strandColor;\n' +
      shader.fragmentShader.replace('#include <color_fragment>', 'diffuseColor.rgb *= strandColor;')
  }
  material.addEventListener('dispose', () => colors.dispose())
  return material
}

export function meshDisplay(panel, {toast}) {
  const entries = new Map(), lines = new Map()
  let controller, meshes = [], channels = [], resultState = 'pending'
  let overlay, uv, savedUV, cleanup = [], ready, textureBytes = 0, exact = false
  let checker, checkerChannels = [], checkerRepeat = 1, selectedChannel
  const channel = () => uv?.channel ?? selectedChannel ?? channels[0] ?? null
  const checkerOptions = input => checkerSettings(checkerChannels,{
    uvChannel:checkerChannels.includes(channel()) ? channel() : checkerChannels[0], checkerRepeat
  },input)
  const changed = () => panel.el.dispatchEvent(new Event('partchange'))
  const parts = partsController(panel,{meshes:()=>meshes, entries, lines, ready:()=>ready, uv:()=>uv, channel},toast)
  const info = text => {
    overlay = document.createElement('span')
    overlay.className = 'meshCaption'
    overlay.textContent = text
    panel.stage.append(overlay)
  }
  function restore() {
    parts.unpaint()
    overlay?.remove()
    overlay = null
    if (uv) {
      savedUV = uv.snapshot()
      selectedChannel = uv.channel
    }
    uv?.dispose()
    uv = null
    if (!cleanup.length) return
    for (const mesh of meshes) mesh.material = mesh.userData.original
    for (const dispose of cleanup) dispose()
    checker = null
    cleanup = []
    lines.clear()
    textureBytes = 0
    panel.r.renderLists.dispose()
  }
  function clear() {
    controller?.abort()
    restore()
    parts.clear()
    ready = null
    savedUV = null
    selectedChannel = null
    checkerRepeat = 1
    checkerChannels = []
    entries.clear()
    meshes = []
    channels = []
    resultState = 'pending'
  }
  function updateChecker(settings) {
    // Selections may be drawn using a filtered copy of the original mesh.
    // Restore those bindings first so switching UV sets updates all pieces.
    const switching = selectedChannel !== settings.uvChannel
    if (switching) parts.unpaint()
    selectedChannel = settings.uvChannel
    checkerRepeat = settings.checkerRepeat
    checker.apply(settings)
    if (switching) parts.paint()
    panel.dirty = true
    changed()
  }
  function show(mode,options) {
    if (mode === 9 && checker) {
      if (options) updateChecker(options)
      return true
    }
    restore()
    if (mode < 6) return false
    if (mode === 8) {
      if (!channels.length) { toast('このモデルには UV がありません'); panel.mode(1); return true }
      uv = uvView(panel, meshes, channels, savedUV, parts, changed, channel())
      return true
    }
    if (mode === 9) {
      if (!checkerChannels.length) { toast(panel.buttons[9].title); panel.mode(1); return true }
      // A live reload may have removed the previously selected UV set.
      const settings = checkerOptions(options && checkerChannels.includes(options.uvChannel) ? options : undefined)
      selectedChannel = settings.uvChannel
      checkerRepeat = settings.checkerRepeat
      checker = uvChecker(panel,meshes,checkerChannels,settings,updateChecker)
      cleanup.push(checker.dispose)
      return true
    }
    if (mode === 6 && resultState === 'unavailable') {
      toast(panel.buttons[6].title)
      panel.mode(2)
      return true
    }
    if (mode === 6) {
      const hidden = new T.MeshBasicMaterial({visible:false,side:T.DoubleSide})
      const line = new T.LineBasicMaterial({color:0x394568})
      cleanup.push(() => {hidden.dispose(); line.dispose()})
      for (const mesh of meshes) {
        const result = entries.get(mesh.geometry).result
        if (!result?.quads) { mesh.material = panel.wire; continue }
        mesh.material = hidden
        const item = addWire(panel, mesh, result, line)
        lines.set(mesh,item)
        cleanup.push(item.dispose)
      }
      info(resultState === 'pending' ? '面を解析中…' : exact ? '元の四角形と残りの三角形' : '推定四角形と残りの三角形')
    } else {
      const solids = new Map()
      let total = 0
      for (const mesh of meshes) {
        const result = entries.get(mesh.geometry).result
        const key = total % 256
        let material = !result?.labels && solids.get(key)
        if (!material) {
          material = bundleMaterial(total, result?.labels)
          textureBytes += material.userData.lookupBytes || 0
          if (!result?.labels) solids.set(key, material)
          cleanup.push(() => material.dispose())
        }
        total += result?.bundles || 1
        mesh.material = material
      }
      info(resultState === 'pending' ? '束を解析中…' :
        resultState === 'unavailable' ? 'メッシュごとに色分け' : total.toLocaleString() + ' 束')
    }
    return true
  }
  function loaded() {
    controller = new AbortController()
    const {signal} = controller
    let total = 0, vertices = 0, tooLarge = false
    panel.root.traverseVisible(mesh => {
      if (!mesh.isMesh) return
      const g = mesh.geometry, position = g.attributes.position
      if (!position) return
      meshes.push(mesh)
      const faces = (g.index || position).count / 3
      total += faces
      vertices += position.count
      if (!Number.isInteger(faces) || faces > MAX_FACES) tooLarge = true
      if (!entries.has(g)) entries.set(g,{geometry:g,source:!!prismSource(mesh)})
      for (const name of Object.keys(g.attributes)) {
        if (/^uv\d*$/.test(name) && g.attributes[name].itemSize >= 2 && g.attributes[name].count >= position.count && !channels.includes(name)) channels.push(name)
      }
    })
    channels.sort()
    panel.buttons[8].disabled = !channels.length
    panel.buttons[8].title = channels.length ? 'UV展開図' : 'このモデルには UV がありません'
    checkerChannels = channels.filter(checkerChannel)
    panel.buttons[9].disabled = !checkerChannels.length
    panel.buttons[9].title = checkerChannels.length ? '立体に UV 格子を貼り、伸び・うねり・ねじれを確認' :
      channels.length ? 'UV 格子には UV 0〜3 が必要です' : 'このモデルには UV がありません'
    const stat = document.createElement('span')
    stat.className = 'quadCount'
    exact = meshes.length > 0 && [...entries.values()].every(e=>e.source)
    stat.innerHTML = exact ? '<b>…</b>元の四角形' : '<b>…</b>推定四角形'
    panel.stats.firstElementChild.after(stat)
    stat.title = exact ? '専用 GLB の元の面番号と頂点数で識別した四角形です。' :
      '同じ材質でほぼ平面の三角形を凸な組にした推定値です。元の制作データの面数とは異なります。'
    panel.buttons[6].title = exact ? '元の四角形ワイヤーフレーム' : '推定四角形ワイヤーフレーム'
    panel.buttons[6].disabled = false
    function finish(error) {
      if (signal.aborted) return
      resultState = error ? 'unavailable' : 'ready'
      if (error) {
        stat.title = panel.buttons[6].title = error
        panel.buttons[6].disabled = true
        for (const entry of entries.values()) entry.result = null
      }
      const count = error ? '—' : meshes.reduce((n,m) => n + entries.get(m.geometry).result.quads, 0).toLocaleString()
      stat.querySelector('b').textContent = count
      if (panel.current === 6 || panel.current === 7) panel.mode(panel.current)
    }
    if (tooLarge || total > MAX_TOTAL || vertices > MAX_VERTICES) {
      finish('解析上限は 1 メッシュ 60 万三角形、全体 150 万三角形・300 万頂点です。色分けはメッシュ単位で表示します')
      return
    }
    // A waiting load may be cancelled before it gets a turn. Do not retain
    // detached geometries in the queue while a different panel is processing.
    ready = queue = queue.then(() => {
      if (!signal.aborted) return measure([...entries.values()], signal)
    }).then(() => finish(), () => finish('面構成を解析できませんでした'))
  }
  function snapshot() {
    const pose = uv?.snapshot() ?? savedUV
    return {...parts.snapshot(),channel:channel(),checkerRepeat,uv:pose ? {...pose,center:[...pose.center]} : null}
  }
  async function restoreState(state) {
    if (!state || typeof state.mode !== 'string' || !Array.isArray(state.ids) ||
        state.mode==='reset' && (state.ids.length || state.triangle != null) ||
        state.channel != null && !channels.includes(state.channel)) throw Error('パーツの記録が不正です。')
    const pose = state.uv
    if (pose != null && (!channels.includes(pose.channel) || !(Number.isFinite(pose.span) && pose.span>0 && pose.span<=1e9) ||
        !Array.isArray(pose.center) || pose.center.length!==2 || !pose.center.every(n=>Number.isFinite(n)&&Math.abs(n)<=1e9))) {
      throw Error('UV の記録が不正です。')
    }
    const next = pose ? {channel:pose.channel,center:[...pose.center],span:pose.span} : null
    const nextChannel = state.channel ?? next?.channel ?? channels[0]
    const settings = checkerChannels.length ? checkerOptions({
      uvChannel:checkerChannel(nextChannel) ? nextChannel : checkerChannels[0],checkerRepeat:state.checkerRepeat ?? 1
    }) : null
    const root = panel.root
    await parts.selectParts(state,true)
    if (!root || root !== panel.root) return
    savedUV = next
    if (checker) { updateChecker(settings); return }
    selectedChannel = nextChannel
    checkerRepeat = settings?.checkerRepeat ?? 1
    if (uv) {
      uv.dispose()
      uv = uvView(panel,meshes,channels,savedUV,parts,changed,selectedChannel)
    }
    changed()
  }
  function memoryBytes() {
    let bytes = parts.memoryBytes() + 2*textureBytes
    for (const {result} of entries.values()) if (result) bytes += result.hidden.byteLength + (result.labels?.byteLength || 0)
    for (const line of lines.values()) bytes += line.bytes * 2
    if (uv) bytes += 4*uv.canvas.width*uv.canvas.height
    if (checker) bytes += checker.bytes
    return bytes
  }
  return {loaded, show, clear, checkerOptions, get uv(){return uv},
    listBundles:parts.listBundles, selectParts:parts.selectParts, getSelectedParts:parts.getSelectedParts,
    applySelection(){parts.viewChanged(); parts.paint()},
    snapshot, restore:restoreState, memoryBytes, faceVisible:parts.faceVisible,
    hiddenEdge(mesh, face) { return entries.get(mesh.geometry)?.result?.hidden[face] ?? -1 },
  }
}
