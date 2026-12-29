import * as T from 'three'

// Stable within a file. Mesh and component numbers start at one; triangles
// and source indices stay zero-based to match three.js and Blender.
const modes = ['highlight','solo','hide','ghost','reset']
const triangles = g => Math.floor((g.index || g.attributes.position).count / 3)
const vertex = (g, i) => g.index ? g.index.getX(i) : i
const component = (mesh, result, face) => result?.labels?.[vertex(mesh.geometry, face*3)] ?? 0
const rowId = (mesh, bundle) => 'm' + (mesh+1) + (bundle == null ? '' : ':b' + (bundle+1))
const empty = () => ({ids:[],mode:'reset',triangle:null})
const validNumber = n => Number.isSafeInteger(n) && n >= 0
const fail = message => { throw Error(message) }

export function prismSource(mesh) {
  const g = mesh.geometry, data = mesh.userData.prism ?? g.userData.prism
  if (data?.version !== 1 || !g.index || !['vertex','face','corners','edge','next'].every(key => {
    const attr = g.attributes['_prism_'+key]
    return attr?.itemSize === 1 && attr.count === g.attributes.position.count
  })) return null
  return data
}

function sourceFace(mesh, indices) {
  const prism = prismSource(mesh)
  if (!prism) return null
  const {objectId,objectName,meshName,sourceSha256} = prism
  const attr = (key,i) => mesh.geometry.attributes['_prism_'+key].getX(i)
  return {
    objectId, objectName, meshName, sourceSha256,
    face:attr('face',indices[0]), corners:attr('corners',indices[0]),
    vertices:indices.map(i=>attr('vertex',i)),
    edges:indices.map((a,i)=>{
      const b = indices[(i+1)%3]
      return attr('next',a)===b ? attr('edge',a) : attr('next',b)===a ? attr('edge',b) : null
    }),
  }
}

export function faceInfo(panel, mesh, number, result, triangle, channel) {
  const g = mesh.geometry, position = g.attributes.position, uv = g.attributes[channel]
  const indices = [0,1,2].map(k=>vertex(g,3*triangle+k))
  const local = indices.map(i=>new T.Vector3().fromBufferAttribute(position,i))
  mesh.updateWorldMatrix(true,false)
  const transform = panel.root.matrixWorld.clone().invert().multiply(mesh.matrixWorld)
  if (mesh.isInstancedMesh) {
    const first = new T.Matrix4()
    mesh.getMatrixAt(0,first)
    transform.multiply(first)
  }
  const source = sourceFace(mesh,indices)
  return {
    meshId:rowId(number), meshName:mesh.name, triangle, indices,
    bundleId:result ? rowId(number,component(mesh,result,triangle)) : null,
    local:local.map(p=>p.toArray()),
    world:local.map(p=>p.applyMatrix4(transform).toArray()),
    channel, uv:uv ? indices.map(i=>[uv.getX(i),uv.getY(i)]) : null,
    ...(source && {source}), ...(mesh.isInstancedMesh && {instance:0}),
  }
}

// Make a filtered view of a mesh. Keep its source attributes, morphs and
// skinning data; only the new index and the temporary draw object are owned.
function subsetGeometry(g, include, wire) {
  const count = triangles(g)
  const Index = g.attributes.position.count < 65535 ? Uint16Array : Uint32Array
  const geo = new T.BufferGeometry()
  geo.attributes = g.attributes
  geo.morphAttributes = g.morphAttributes
  geo.morphTargetsRelative = g.morphTargetsRelative
  const groups = g.groups.length ? g.groups : [{start:0,count:count*3,materialIndex:0}]
  const size = wire ? 6 : 3
  let length = 0
  for (let t=0; t<count; t++) if (include(t)) length += size - (wire?.[t] >= 0 ? 2 : 0)
  const index = new Index(length)
  let offset = 0
  for (const group of groups) {
    const start = offset
    const end = Math.min(count, Math.floor((group.start+group.count)/3))
    for (let t=Math.floor(group.start/3); t<end; t++) {
      if (!include(t)) continue
      for (let k=0; k<3; k++) {
        if (wire?.[t] === k) continue
        index[offset++] = vertex(g,t*3+k)
        if (wire) index[offset++] = vertex(g,t*3+(k+1)%3)
      }
    }
    if (offset>start) geo.addGroup(start,offset-start,group.materialIndex)
  }
  geo.setIndex(new T.BufferAttribute(index,1))
  geo.setDrawRange(0,offset)
  return geo
}

function singleTriangle(g, triangle) {
  const piece = new T.BufferGeometry()
  piece.attributes = g.attributes
  piece.morphAttributes = g.morphAttributes
  piece.morphTargetsRelative = g.morphTargetsRelative
  piece.setIndex([0,1,2].map(k=>vertex(g,triangle*3+k)))
  return piece
}

export function drawObject(panel, mesh, geometry, material, line=false) {
  const object = line ? new T.LineSegments(geometry,material) : new T.Mesh(geometry,material)
  object.frustumCulled = false
  object.matrixWorldAutoUpdate = false
  object.matrixWorld = mesh.matrixWorld
  object.morphTargetInfluences = mesh.morphTargetInfluences
  if (mesh.isSkinnedMesh) {
    object.isSkinnedMesh = true
    object.skeleton = mesh.skeleton
    object.bindMatrix = mesh.bindMatrix
    object.bindMatrixInverse = mesh.bindMatrixInverse
  }
  if (mesh.isInstancedMesh) {
    object.isInstancedMesh = true
    object.instanceMatrix = mesh.instanceMatrix.clone()
    object.instanceColor = null
    object.count = mesh.count
  }
  const owned = geometry !== mesh.geometry
  panel.scene.add(object)
  return {object,
    bytes:(owned ? geometry.index.array.byteLength : 0) + (object.instanceMatrix?.array.byteLength || 0),
    dispose() {
      panel.scene.remove(object)
      if (object.isInstancedMesh) object.dispatchEvent({type:'dispose'})
      if (owned) {
        geometry.attributes = {}
        geometry.dispose()
      }
    },
  }
}

// Resolve a UV click without allocating a spatial index. Degenerate UVs have
// no selectable area. An overlapping island is reached with a repeated click.
export function pickUV(meshes, channel, u, v, style, last) {
  let first, after = !last
  for (const mesh of meshes) {
    const g = mesh.geometry, uv = g.attributes[channel]
    if (!uv) continue
    const count = triangles(g)
    for (let t=0; t<count; t++) {
      if (style(mesh,t) < 0) continue
      const a = vertex(g,t*3), b = vertex(g,t*3+1), c = vertex(g,t*3+2)
      const x = uv.getX(a), y = uv.getY(a)
      const bx = uv.getX(b)-x, by = uv.getY(b)-y, cx = uv.getX(c)-x, cy = uv.getY(c)-y
      const det = bx*cy-cx*by
      if (Math.abs(det)<1e-15) continue
      const f = ((u-x)*cy-(v-y)*cx)/det, h = ((v-y)*bx-(u-x)*by)/det
      if (!(f>=0 && h>=0 && f+h<=1)) continue
      const hit = {mesh,triangle:t}
      if (after) return hit
      first ??= hit
      if (last.mesh===mesh && last.triangle===t) after = true
    }
  }
  return first
}

export function partsController(panel, get, toast) {
  let selection = empty(), chosen = new Map(), focus = null, resources = [], countBytes = 0
  let counts = new WeakMap()
  const resultOf = mesh => get.entries.get(mesh.geometry)?.result
  const requireLoaded = async () => {
    const root = panel.root
    if (!root || panel.busy) fail('モデルの読み込み完了後に操作してください。')
    await get.ready()
    if (root !== panel.root || panel.busy) fail('モデルが切り替わりました。')
  }
  function describe(i, bundle) {
    const mesh = get.meshes()[i], result = resultOf(mesh)
    const count = triangles(mesh.geometry)
    const common = {id:rowId(i,bundle), meshId:rowId(i), meshNumber:i+1, meshName:mesh.name}
    if (bundle == null) return {...common,kind:'mesh',triangleCount:count,bundleCount:result?.bundles || 0}
    let table = counts.get(result)
    if (!table && result.bundles > 1) {
      table = new Uint32Array(result.bundles)
      for (let t=0; t<count; t++) table[component(mesh,result,t)]++
      counts.set(result,table)
      countBytes += table.byteLength
    }
    return {...common,kind:'bundle',bundleNumber:bundle+1,triangleCount:table ? table[bundle] : count}
  }
  async function listBundles({offset=0,limit=100}={}) {
    if (!validNumber(offset) || !validNumber(limit) || limit < 1 || limit > 500) fail('offset は 0 以上、limit は 1〜500 の整数で指定してください。')
    await requireLoaded()
    const items = []
    let total = 0
    get.meshes().forEach((mesh,i)=>{
      const n = 1 + (resultOf(mesh)?.bundles || 0)
      for (let k=Math.max(0,offset-total); k<n && items.length<limit; k++) items.push(describe(i,k ? k-1 : null))
      total += n
    })
    return {offset,limit,total,items}
  }
  function resolve(id) {
    const match = typeof id==='string' && /^m([1-9]\d*)(?::b([1-9]\d*))?$/.exec(id)
    const i = match && Number(match[1])-1
    const mesh = match && get.meshes()[i]
    const bundle = match?.[2] ? Number(match[2])-1 : null
    if (!mesh || (bundle != null && bundle >= (resultOf(mesh)?.bundles || 0))) fail('一覧にあるメッシュまたは束の ID を指定してください。')
    return {i,mesh,bundle}
  }
  const snapshot = () => ({...selection,ids:[...selection.ids]})
  function getSelectedParts() {
    const channel = get.channel()
    const selected = selection.ids.map(id=>{
      const {i,bundle} = resolve(id)
      return describe(i,bundle)
    })
    const face = focus ? faceInfo(panel,focus.mesh,focus.i,resultOf(focus.mesh),selection.triangle,channel) : null
    return {...snapshot(),channel,selected,face}
  }
  function matches(mesh, t) {
    const bundles = chosen.get(mesh)
    return !!bundles && (bundles.has(null) || bundles.has(component(mesh,resultOf(mesh),t)))
  }
  function style(mesh,t) {
    if (!chosen.size) return 0
    const selected = matches(mesh,t)
    if (selection.mode==='solo' && !selected || selection.mode==='hide' && selected) return -1
    if (focus?.mesh===mesh && selection.triangle===t) return 2
    return !selected ? 0 : selection.mode==='ghost' ? 3 : 1
  }
  function faceVisible(mesh, triangle) {
    if (!mesh.visible) return false
    const selected = chosen.get(mesh)
    if (selection.mode==='solo' && !selected) return false
    if (selection.mode==='hide' && selected && (selected.has(null) || selected.size===resultOf(mesh)?.bundles)) return false
    // A filtered copy or a quad wire can be visible when the source material
    // is deliberately hidden. Picking always uses the original triangle IDs.
    if (panel.current!==8 && !selected && !get.lines.has(mesh) && mesh.material?.visible===false) return false
    return triangle == null || style(mesh,triangle)>=0
  }
  function unpaint() {
    if (!resources.length) return
    for (const resource of resources) resource.dispose()
    resources = []
    panel.r.renderLists.dispose()
  }
  function paint() {
    if (!chosen.size || panel.current===8) return
    unpaint()
    const {mode,triangle} = selection
    const material = options => {
      const m = new T.MeshBasicMaterial({side:T.DoubleSide,...options})
      resources.push(m)
      return m
    }
    const hidden = material({visible:false})
    const highlight = material({color:0x387aff,transparent:true,opacity:.6,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-1})
    const ghost = material({color:0x9ea9bf,transparent:true,opacity:.22,depthWrite:false})
    for (const mesh of get.meshes()) {
      const set = chosen.get(mesh)
      if (!set && mode!=='solo') continue
      const result = resultOf(mesh)
      const all = set && (set.has(null) || set.size===result?.bundles)
      const selected = t=>matches(mesh,t)
      const draw = (mat,filter,wire) => {
        const geometry = filter ? subsetGeometry(mesh.geometry,filter,wire) : mesh.geometry
        const item = drawObject(panel,mesh,geometry,mat,!!wire)
        resources.push(item)
        return item.object
      }
      if (mode==='highlight') {
        draw(highlight,all ? null : selected).renderOrder = 5
      } else if (!(mode==='solo' && all)) {
        const line = get.lines.get(mesh)?.object
        const previous = mesh.material
        mesh.material = hidden
        if (line) line.visible = false
        resources.push({dispose(){
          mesh.material = previous
          if (line) line.visible = true
        }})
        if (set && !all) {
          const accept = mode==='solo' ? selected : t=>!selected(t)
          draw(line?.material || previous,accept,line && result.hidden)
        }
        if (mode==='ghost') draw(ghost,all ? null : selected)
      }
      if (focus?.mesh===mesh && mode!=='hide') {
        const face = material({color:0xff711c,transparent:true,opacity:.93,depthTest:false,depthWrite:false})
        const item = drawObject(panel,mesh,singleTriangle(mesh.geometry,triangle),face)
        resources.push(item)
        item.object.renderOrder = 10
      }
    }
  }

  async function selectParts({ids=[],mode='highlight',triangle=null}={}, silent=false) {
    if (!modes.includes(mode)) fail('対応していないパーツ表示です。')
    const next = new Map()
    let hit = null
    if (mode!=='reset') {
      if (!Array.isArray(ids) || !ids.length || ids.length>256) fail('ids に 1〜256 件の ID を指定してください。')
      ids = [...new Set(ids)]
      await requireLoaded()
      for (const id of ids) {
        const item = resolve(id)
        if (!next.has(item.mesh)) next.set(item.mesh,new Set())
        next.get(item.mesh).add(item.bundle)
        if (!hit && triangle != null) {
          if (!validNumber(triangle) || triangle >= triangles(item.mesh.geometry)) fail('三角形の番号が範囲外です。')
          if (item.bundle != null && component(item.mesh,resultOf(item.mesh),triangle)!==item.bundle) fail('この三角形は先頭の束に属していません。')
          hit = item
        }
      }
    }
    unpaint()
    chosen = next
    focus = hit
    selection = mode==='reset' ? empty() : {ids,mode,triangle}
    paint()
    get.uv()?.draw()
    panel.dirty = true
    updateUI()
    if (!silent) panel.el.dispatchEvent(new Event('partchange'))
    return getSelectedParts()
  }

  function clear() {
    unpaint()
    selection = empty()
    chosen.clear()
    focus = null
    counts = new WeakMap()
    countBytes = 0
    down = null
    lastMode = 0
    closePicker()
    summary?.remove()
    summary = null
  }

  let summary, picker
  function closePicker() { picker?.remove(); picker = null }
  function updateUI() {
    summary?.remove()
    summary = null
    if (!selection.ids.length) return
    summary = panel.el.ownerDocument.createElement('button')
    summary.className = 'partSummary'
    const id = selection.ids[0]
    const {i,bundle,mesh} = resolve(id)
    summary.textContent = 'M'+(i+1)+(bundle == null ? '' : '・束'+(bundle+1)) +
      (focus ? '・面 #'+selection.triangle : '')+(selection.ids.length>1 ? ' ＋'+(selection.ids.length-1) : '')
    summary.title = (mesh.name || id)+' の選択を編集'
    summary.onclick = openPicker
    panel.stage.append(summary)
  }
  function openPicker() {
    if (picker) return closePicker()
    if (!panel.root) return
    picker = panel.el.ownerDocument.createElement('div')
    picker.className = 'partTools'
    picker.innerHTML = `<select class="pickKind" aria-label="選択単位"><option value="face">面</option><option value="bundle">束</option><option value="mesh">メッシュ</option></select>
      <select class="pickMode" aria-label="選択したパーツの表示"><option value="highlight">強調</option><option value="solo">単独</option><option value="hide">隠す</option><option value="ghost">半透明</option></select>
      <button class="pickView"></button><button class="pickReset">解除</button><button class="pickClose" aria-label="選択操作を閉じる">×</button>`
    const mode = picker.querySelector('.pickMode')
    mode.value = selection.mode==='reset' ? 'highlight' : selection.mode
    mode.onchange = () => {
      if (chosen.size) selectParts({...snapshot(),mode:mode.value}).catch(e=>toast(e.message))
    }
    picker.querySelector('.pickView').onclick = () => panel.mode(panel.current===8 ? lastMode : 8)
    picker.querySelector('.pickReset').onclick = () => selectParts({mode:'reset'})
    picker.querySelector('.pickClose').onclick = closePicker
    panel.stage.append(picker)
    viewChanged()
  }
  let lastMode = 0, down
  function viewChanged() {
    if (panel.current!==8) lastMode = panel.current
    if (!picker) return
    const button = picker.querySelector('.pickView')
    button.textContent = panel.current===8 ? '3D' : 'UV'
    button.disabled = panel.current!==8 && panel.buttons[8].disabled
  }
  const menu = panel.el.querySelector('.modelMenu>div')
  if (menu) {
    const open = document.createElement('button')
    open.className = 'pickParts'
    open.textContent = '面・束を選択'
    open.onclick = openPicker
    menu.append(open)
  }
  panel.stage.addEventListener('pointerdown', e=>{
    if (picker && e.target.tagName==='CANVAS' && e.button===0) down = {x:e.clientX,y:e.clientY,id:e.pointerId}
  },true)
  panel.stage.addEventListener('pointerup', async e=>{
    if (!picker || down?.id!==e.pointerId || Math.hypot(e.clientX-down.x,e.clientY-down.y)>4) return
    down = null
    const rect = panel.stage.getBoundingClientRect()
    const x = (e.clientX-rect.left)/rect.width, y = (e.clientY-rect.top)/rect.height
    try {
      await requireLoaded()
      if (!picker) return
      const meshes = get.meshes(), uv = get.uv()
      let hit
      if (uv) {
        hit = pickUV(meshes,uv.channel,(x-uv.origin[0])/uv.scale[0],(y-uv.origin[1])/uv.scale[1],style,
          focus && {mesh:focus.mesh,triangle:selection.triangle})
      } else {
        const ray = new T.Raycaster()
        ray.setFromCamera(new T.Vector2(x*2-1,1-y*2),panel.cam)
        ray.near = panel.cam.near
        ray.far = panel.cam.far
        const pick = ray.intersectObjects(meshes.filter(mesh=>faceVisible(mesh)),false).find(h=>faceVisible(h.object,h.faceIndex))
        if (pick) hit = {mesh:pick.object,triangle:pick.faceIndex}
      }
      if (!hit) return toast('面の内側をクリックしてください')
      const kind = picker.querySelector('.pickKind').value
      const result = resultOf(hit.mesh)
      if (kind==='bundle' && !result) return toast('このモデルはメッシュ単位で選択してください')
      const bundle = kind==='mesh' || !result ? null : component(hit.mesh,result,hit.triangle)
      const id = rowId(meshes.indexOf(hit.mesh),bundle)
      const mode = picker.querySelector('.pickMode').value
      const ids = e.shiftKey ? [id,...selection.ids] : [id]
      await selectParts({ids,mode,triangle:kind==='face' ? hit.triangle : null})
    } catch(error) { toast(error.message) }
  },true)
  return {snapshot,getSelectedParts,listBundles,selectParts,clear,style,faceVisible,unpaint,paint,viewChanged,
    memoryBytes:()=>countBytes + 2*resources.reduce((sum,r)=>sum+(r.bytes||0),0)}
}
