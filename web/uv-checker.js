import * as T from 'three'

const cells = 8, tile = 64
const repeats = [1,2,4,8]
export const checkerChannel = key => /^uv[1-3]?$/.test(key)

export function checkerSettings(channels, current, input={}) {
  const uvChannel = input.uvChannel === undefined ? current.uvChannel : input.uvChannel
  const checkerRepeat = input.checkerRepeat === undefined ? current.checkerRepeat : input.checkerRepeat
  if (!channels.includes(uvChannel) || !checkerChannel(uvChannel)) throw Error('この UV チャンネルは利用できません。')
  if (!repeats.includes(checkerRepeat)) throw Error('UV 格子の繰り返しは 1・2・4・8 から選んでください。')
  return {uvChannel,checkerRepeat}
}

// A1 starts at (0,0). Size changes, skewed circles and flipped labels expose
// stretch, shear and mirroring. Use the same raw U,V axes as the flat UV view.
function atlas(doc) {
  const canvas = doc.createElement('canvas')
  canvas.width = canvas.height = cells * tile
  const g = canvas.getContext('2d',{alpha:false})
  g.font = 'bold 18px "Segoe UI", sans-serif'
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  g.lineJoin = 'round'
  for (let v=0; v<cells; v++) for (let u=0; u<cells; u++) {
    g.setTransform(1,0,0,1,u*tile,(cells-1-v)*tile)
    const dark = (u+v)%2 === 0
    const ink = dark ? '#ffffff' : '#14274c'
    g.fillStyle = 'hsl(' + (209+u*35-v*7) + ' 58% ' + (dark ? 36 : 82) + '%)'
    g.fillRect(0,0,tile,tile)
    g.strokeStyle = dark ? '#ffffff5c' : '#14274c47'
    g.lineWidth = 1
    g.beginPath()
    for (let p=16; p<tile; p+=16) {
      g.moveTo(p,0); g.lineTo(p,tile)
      g.moveTo(0,p); g.lineTo(tile,p)
    }
    g.stroke()
    g.strokeStyle = '#102443'
    g.strokeRect(.5,.5,tile-1,tile-1)
    g.fillStyle = g.strokeStyle = ink
    g.lineWidth = 2
    g.beginPath()
    g.arc(35,29,21,0,2*Math.PI)
    g.stroke()
    g.fillText(String.fromCharCode(65+v)+(u+1),35,30)
    // Long arrow for +U, shorter arrow for +V.
    g.beginPath()
    g.moveTo(8,21); g.lineTo(8,56); g.lineTo(56,56)
    g.moveTo(4,26); g.lineTo(8,21); g.lineTo(12,26)
    g.moveTo(51,52); g.lineTo(56,56); g.lineTo(51,60)
    g.stroke()
  }
  return canvas
}

// One temporary map per renderer, regardless of the number of parts. Original
// material transforms and texture maps are never modified.
export function uvChecker(panel, meshes, channels, settings, change) {
  const doc = panel.el.ownerDocument
  const tools = doc.createElement('div')
  tools.className = 'uvTools uvCheckerTools'
  tools.innerHTML = '<span class="checkerAxes">U→ V↑</span><select aria-label="UV 格子のチャンネル"></select><select aria-label="UV 格子の密度"></select><span class="checkerMissing" hidden></span>'
  const [channel, density] = tools.querySelectorAll('select')
  const missing = tools.querySelector('.checkerMissing')
  tools.title = '長い矢印が U、短い矢印が V の正方向。円のつぶれや文字の反転で伸びやねじれを確認できます。'
  for (const key of channels) channel.add(new Option('UV ' + (key.slice(2)||'0'),key))
  for (const value of repeats) density.add(new Option(value*cells+'×'+value*cells,String(value)))
  channel.onchange = density.onchange = () => change({uvChannel:channel.value,checkerRepeat:Number(density.value)})
  panel.stage.append(tools)

  const canvas = atlas(doc)
  const map = new T.CanvasTexture(canvas)
  map.colorSpace = T.SRGBColorSpace
  map.wrapS = map.wrapT = T.RepeatWrapping
  map.anisotropy = Math.min(8,panel.r.capabilities.getMaxAnisotropy())
  const options = {side:T.DoubleSide,toneMapped:false,fog:false}
  const grid = new T.MeshBasicMaterial({...options,map})
  const noUV = new T.MeshBasicMaterial({...options,color:0xe88eb0})
  const hidden = new T.MeshBasicMaterial({visible:false})

  let appliedChannel
  function apply({uvChannel,checkerRepeat}) {
    channel.value = uvChannel
    density.value = String(checkerRepeat)
    map.repeat.set(checkerRepeat,checkerRepeat)
    // Repeating the map only changes a texture matrix. In particular it does
    // not need to rebuild materials or filtered copies of selected bundles.
    if (appliedChannel === uvChannel) return
    appliedChannel = uvChannel
    const index = Number(uvChannel.slice(2))
    if (map.channel !== index) {
      map.channel = index
      grid.needsUpdate = true
    }
    let absent = 0
    for (const mesh of meshes) {
      const attr = mesh.geometry.attributes
      const hasUV = attr[uvChannel]?.itemSize >= 2 && attr[uvChannel].count >= attr.position.count
      if (!hasUV) absent++
      const material = hasUV ? grid : noUV
      const replace = m => !m || m.visible===false || m.isOutline ? hidden : material
      const original = mesh.userData.original
      mesh.material = Array.isArray(original) ? original.map(replace) : replace(original)
    }
    missing.hidden = !absent
    missing.textContent = absent ? 'UVなし '+absent : ''
    missing.title = 'ピンクの部品には選択中の UV がありません'
  }
  apply(settings)
  return {
    apply,
    // RGBA canvas plus the GPU's mipmapped copy.
    bytes:Math.ceil(canvas.width*canvas.height*4*(1+4/3)),
    dispose() {
      tools.remove()
      grid.dispose()
      noUV.dispose()
      hidden.dispose()
      map.dispose()
      canvas.width = canvas.height = 1
    }
  }
}
