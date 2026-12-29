// Topology only. The host sends copies of the base pose, never the renderer's
// own buffers. Typed arrays bound the per-edge cost on dense meshes.
const capacity = n => 2 ** Math.ceil(Math.log2(Math.max(2, n * 1.5)))
const mix = (a, b) => Math.imul(a, 73856093) ^ Math.imul(b, 19349663)

// FBX commonly has one position per corner. Join coincident vertices there,
// but preserve explicit cuts and seam indices on indexed meshes.
function vertices(position, indexed, original) {
  const ids = new Uint32Array(position.length / 3)
  const table = indexed && !original ? null : new Uint32Array(capacity(ids.length))
  const bits = new Uint32Array(position.buffer, position.byteOffset, position.length)
  for (let i = 0; i < ids.length; i++) {
    ids[i] = i
    if (!table) continue
    const a = i * 3
    const code = original ? original[i] : mix(bits[a], bits[a + 1]) ^ Math.imul(bits[a + 2], 83492791)
    const hash = Math.imul(code ^ (code >>> 16), 0x7feb352d)
    let slot = (hash ^ (hash >>> 15)) & (table.length - 1)
    while (table[slot]) {
      const b = (table[slot] - 1) * 3
      if (original ? original[i] === original[b/3] :
          position[a] === position[b] && position[a + 1] === position[b + 1] && position[a + 2] === position[b + 2]) {
        ids[i] = b / 3
        break
      }
      slot = (slot + 1) & (table.length - 1)
    }
    if (!table[slot]) table[slot] = i + 1
  }
  return ids
}

// Shared edge a-b, opposite corners c and d. In addition to consistent
// winding and near coplanarity, both diagonals must cross inside the polygon.
const minCos = Math.cos(18 * Math.PI / 180)
function quality(p, a, b, c, d) {
  a *= 3; b *= 3; c *= 3; d *= 3
  const x = p[b] - p[a], y = p[b+1] - p[a+1], z = p[b+2] - p[a+2]
  const u = p[c] - p[a], v = p[c+1] - p[a+1], w = p[c+2] - p[a+2]
  const l = p[d] - p[a], m = p[d+1] - p[a+1], n = p[d+2] - p[a+2]
  const ax = y*w-z*v, ay = z*u-x*w, az = x*v-y*u
  const bx = m*z-n*y, by = n*x-l*z, bz = l*y-m*x
  const s = Math.sqrt(ax*ax+ay*ay+az*az), t = Math.sqrt(bx*bx+by*by+bz*bz)
  if (!s || !t) return 0
  const cos = (ax*bx + ay*by + az*bz) / (s*t)
  if (cos < minCos) return 0
  const ab = x*x + y*y + z*z, cd = (u-l)**2 + (v-m)**2 + (w-n)**2
  const f = s / (s+t)
  const g = ((u*x+v*y+w*z)*(1-f) + (l*x+m*y+n*z)*f) / ab
  if (!(g > 0 && g < 1)) return 0
  // Prefer rectangles: their diagonals are equal and bisect each other.
  return cos * Math.min(ab,cd)/Math.max(ab,cd) * 16*f*(1-f)*g*(1-g)
}

export function topology({position, index, groups = [], source}) {
  if (position.length % 3 || (index ? index.length : position.length / 3) % 3) throw Error('頂点数が不正です')
  if (index?.some(i => i >= position.length / 3)) throw Error('頂点番号が範囲外です')
  if (position.some(v => !Number.isFinite(v))) throw Error('頂点位置が不正です')
  const ids = vertices(position, !!index, source?.vertex)
  const corners = index ? Uint32Array.from(index, i => ids[i]) : ids
  const faces = corners.length / 3
  const materials = groups.length ? new Int32Array(faces).fill(-1) : null
  for (const group of groups) materials.fill(group.materialIndex, group.start / 3, (group.start + group.count) / 3)
  const parent = ids.slice()
  function root(i) {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]]
    return i
  }
  const next = i => i % 3 === 2 ? i-2 : i+1
  const table = new Int32Array(capacity(corners.length)), mate = new Int32Array(corners.length)
  for (let edge = 0; edge < corners.length; edge++) {
    const a = corners[edge], b = corners[next(edge)]
    if (a === b) continue
    parent[root(b)] = root(a)
    let slot = mix(Math.min(a,b), Math.max(a,b)) & (table.length-1)
    for (;;) {
      const stored = table[slot]
      if (!stored) { table[slot] = edge + 1; break }
      const other = Math.abs(stored) - 1
      const u = corners[other], v = corners[next(other)]
      if ((a === v && b === u) || (a === u && b === v)) {
        // More than two incident faces, or same winding: keep this edge.
        mate[other] = stored > 0 && a === v ? edge : 0
        table[slot] = -Math.abs(stored)
        break
      }
      slot = (slot + 1) & (table.length-1)
    }
  }
  const best = new Float32Array(faces), partner = new Uint32Array(faces)
  const hidden = new Int8Array(faces).fill(-1)
  for (let i = 0; i < mate.length; i++) {
    const j = mate[i]
    if (!j) continue
    const a = Math.floor(i/3), b = Math.floor(j/3)
    if (a === b || (materials && (materials[a] < 0 || materials[a] !== materials[b]))) continue
    if (source) {
      // The Blender export uses loop indices. Never infer pairs across
      // source faces, even when adjacent polygons happen to be coplanar.
      const u = index[i], v = index[next(i)]
      if (source.corners[u] !== 4 || source.face[u] !== source.face[index[j]] ||
          source.next[u] === v || source.next[v] === u) continue
      partner[a] = b; partner[b] = a
      hidden[a] = i%3; hidden[b] = j%3
      continue
    }
    const score = quality(position, corners[i], corners[next(i)], corners[next(next(i))], corners[next(next(j))])
    if (score < 0.2) continue
    if (score > best[a]) { best[a] = score; partner[a] = b; hidden[a] = i%3 }
    if (score > best[b]) { best[b] = score; partner[b] = a; hidden[b] = j%3 }
  }
  let paired = 0
  for (let i = 0; i < faces; i++) {
    if (hidden[i] >= 0 && partner[partner[i]] === i) paired++
    else hidden[i] = -1
  }

  // Only vertices used by a face count towards a bundle.
  const numbers = new Uint32Array(ids.length)
  let bundles = 0
  for (const id of corners) {
    const r = root(id)
    if (!numbers[r]) numbers[r] = ++bundles
  }
  let labels = null
  if (bundles > 1) {
    labels = bundles <= 256 ? new Uint8Array(ids.length) : bundles <= 65536 ? new Uint16Array(ids.length) : ids
    for (let i = 0; i < ids.length; i++) labels[i] = (numbers[root(i)] || 1) - 1
  }
  return {quads: paired / 2, hidden, bundles, labels, exact:!!source}
}

if (typeof self !== 'undefined' && typeof document === 'undefined') {
  self.onmessage = ({data}) => {
    const result = topology(data)
    const transfer = [result.hidden.buffer]
    if (result.labels) transfer.push(result.labels.buffer)
    self.postMessage(result, transfer)
  }
}
