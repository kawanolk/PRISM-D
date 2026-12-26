'use strict'
// vision-worker.js - classic Worker that compares two same-sized frames with OpenCV.js.
// A is the primary frame. B is the reference and is warped onto A with a similarity
// transform (rotation, uniform scale, translation). Pixels outside the B overlap or
// outside the requested region are excluded from every comparison.

const MODES = ['edges', 'distance', 'color', 'flow', 'curve', 'detail', 'overlay']
const ALIGNMENTS = ['none', 'auto', 'points']
const DEFAULTS = { mode: 'edges', alignment: 'none', pointsA: [], pointsB: [], threshold: 30, tolerance: 3, region: null }
const MAX_SIDE = 900
const ORANGE = [255, 150, 0]
const CYAN = [0, 220, 255]
const DEG = 180 / Math.PI
const LINEAR = Float64Array.from({ length: 256 }, (_, v) => (v <= 10 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
let cvReady = null
let pool = []

function hasMat(mod) {
  return typeof mod?.Mat === 'function'
}

// Wait for a thenable and return its value in a box. An Emscripten module can be a thenable
// that resolves to itself, so resolving a promise with it directly would never settle.
function settle(thenable) {
  return new Promise((resolve, reject) => {
    thenable.then(value => resolve({ value }), reject)
  })
}

// The UMD script sets the global cv to a module or to a promise of one.
// Once this resolves, the global cv is always the initialized module.
async function initCv() {
  importScripts('./node_modules/opencv-for-chrome-extensions/opencv.js')
  let mod = self.cv
  if (!hasMat(mod) && typeof mod?.then === 'function') {
    mod = (await settle(mod)).value
  }
  if (!hasMat(mod) && typeof mod?.ready?.then === 'function') {
    const { value } = await settle(mod.ready)
    if (!hasMat(mod)) mod = value
  }
  if (!hasMat(mod)) throw new Error('OpenCV.js の初期化に失敗しました')
  if (self.cv !== mod) self.cv = mod
}

// Load OpenCV.js once per worker. A failed attempt is forgotten so that it can be retried.
function loadCv() {
  if (!cvReady) {
    cvReady = initCv().catch(err => {
      cvReady = null
      const detail = `${err?.name || 'Error'}: ${err?.message || String(err)}`.slice(0, 240)
      throw new Error(`OpenCV.js を読み込めませんでした (${detail})`, { cause: err })
    })
  }
  return cvReady
}

// Every Mat / MatVector is registered here and released after each request.
const keep = mat => (pool.push(mat), mat)
function freeAll() {
  for (const mat of pool) {
    try { mat.delete() } catch (err) { /* already released */ }
  }
  pool = []
}
const fail = message => { throw new Error(message) }
const num = value => (Number.isFinite(value) ? Math.round(value * 100) / 100 : '算出不可')
const heat = t => {
  const v = Math.min(1, Math.max(0, t))
  return [Math.round(255 * Math.min(1, v * 2)), Math.round(255 * (1 - Math.abs(v * 2 - 1))), Math.round(255 * Math.max(0, 1 - v * 2))]
}
function stats(values) {
  if (!values.length) return { mean: NaN, p95: NaN, max: NaN }
  const sorted = Float64Array.from(values).sort()
  let sum = 0
  for (const v of sorted) sum += v
  return { mean: sum / sorted.length, p95: sorted[Math.floor((sorted.length - 1) * 0.95)], max: sorted[sorted.length - 1] }
}

function readRequest(data) {
  const { a, b } = data || {}
  const isFrame = f => f instanceof ImageData && f.data.length === f.width * f.height * 4
  if (!isFrame(a) || !isFrame(b)) fail('画像 A・B を ImageData で指定してください')
  if (a.width !== b.width || a.height !== b.height) fail('画像 A と B の寸法を一致させてください')
  if (Math.min(a.width, a.height) < 8 || Math.max(a.width, a.height) > MAX_SIDE) fail(`解析サイズは 8〜${MAX_SIDE}px にしてください`)
  const given = data.options || {}
  const o = Object.assign({}, DEFAULTS)
  for (const key of Object.keys(DEFAULTS)) if (given[key] != null) o[key] = given[key]
  const positive = v => Number.isInteger(v) && v > 0
  if (!MODES.includes(o.mode)) fail(`未対応の表示モードです: ${String(o.mode)}`)
  if (!ALIGNMENTS.includes(o.alignment)) fail(`未対応の位置合わせ方法です: ${String(o.alignment)}`)
  if (!positive(o.threshold) || !positive(o.tolerance)) fail('しきい値と許容距離は正の整数で指定してください')
  if (o.region) {
    const r = o.region
    const inside = Array.isArray(r) && r.length === 4 && r.every(Number.isInteger) && r[0] >= 0 && r[1] >= 0 && r[2] > 0 && r[3] > 0 && r[0] + r[2] <= a.width && r[1] + r[3] <= a.height
    if (!inside) fail('領域は画像内の [x, y, 幅, 高さ] (整数) で指定してください')
  }
  if (o.alignment === 'points') {
    // Both frames share the same size, so A and B points use the same bounds.
    const inBounds = ([x, y]) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x < a.width && y >= 0 && y < a.height
    const valid = pts => Array.isArray(pts) && pts.every(p => Array.isArray(p) && p.length === 2 && inBounds(p))
    const count = valid(o.pointsA) && valid(o.pointsB) && o.pointsA.length === o.pointsB.length ? o.pointsA.length : 0
    if (count < 2 || count > 3) fail('対応点は A・B それぞれ 2 組または 3 組の [x, y] で指定してください')
  }
  return { a, b, o }
}

function grayOf(rgba, blur) {
  const gray = keep(new cv.Mat())
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY)
  if (blur) cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0, 0, cv.BORDER_DEFAULT)
  return gray
}
function edgesOf(rgba, threshold, mask) {
  const edges = keep(new cv.Mat())
  cv.Canny(grayOf(rgba, true), edges, threshold, threshold * 2, 3, true)
  if (mask) cv.bitwise_and(edges, mask, edges)
  return edges
}
// Dimmed grayscale copy of A used as an opaque RGBA canvas.
function backdrop(rgba, gain) {
  const dim = keep(new cv.Mat()), out = keep(new cv.Mat())
  grayOf(rgba, false).convertTo(dim, -1, gain, 0)
  cv.cvtColor(dim, out, cv.COLOR_GRAY2RGBA)
  return out
}

// Least-squares similarity (no shear, no mirroring) mapping B points onto A points.
function fitPoints(pa, pb) {
  const n = pa.length
  const mean = pts => pts.reduce((s, p) => [s[0] + p[0] / n, s[1] + p[1] / n], [0, 0])
  const ca = mean(pa), cb = mean(pb)
  let dot = 0, cross = 0, norm = 0
  for (let i = 0; i < n; i++) {
    const bx = pb[i][0] - cb[0], by = pb[i][1] - cb[1], ax = pa[i][0] - ca[0], ay = pa[i][1] - ca[1]
    dot += bx * ax + by * ay
    cross += bx * ay - by * ax
    norm += bx * bx + by * by
  }
  if (norm < 1 || Math.hypot(dot, cross) / norm < 1e-3) fail('対応点が近すぎるため位置合わせできません')
  const c = dot / norm, s = cross / norm
  const fit = { c, s, tx: ca[0] - (c * cb[0] - s * cb[1]), ty: ca[1] - (s * cb[0] + c * cb[1]) }
  let squared = 0
  for (let i = 0; i < n; i++) {
    squared += (c * pb[i][0] - s * pb[i][1] + fit.tx - pa[i][0]) ** 2 + (s * pb[i][0] + c * pb[i][1] + fit.ty - pa[i][1]) ** 2
  }
  fit.residual = Math.sqrt(squared / n)
  return fit
}

// Bounding box of edge pixels trimmed to 1%-99% per axis so a few stray edges do not dominate.
function edgeBox(edges) {
  const { cols, rows, data } = edges
  const xs = new Uint32Array(cols), ys = new Uint32Array(rows)
  let n = 0
  for (let y = 0, i = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++, i++) {
      if (!data[i]) continue
      xs[x]++
      ys[y]++
      n++
    }
  }
  const span = hist => {
    let lo = 0, hi = hist.length - 1, acc = hist[0]
    while (acc < n * 0.01) acc += hist[++lo]
    acc = hist[hi]
    while (acc < n * 0.01) acc += hist[--hi]
    return [lo, hi]
  }
  const [x0, x1] = span(xs), [y0, y1] = span(ys)
  const cropped = x0 <= 1 || y0 <= 1 || x1 >= cols - 2 || y1 >= rows - 2
  return { n, w: x1 - x0 + 1, h: y1 - y0 + 1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, cropped }
}
// Automatic alignment: uniform scale and translation from the edge bounding boxes.
function fitAuto(matA, matB, threshold, warnings) {
  const boxA = edgeBox(edgesOf(matA, threshold)), boxB = edgeBox(edgesOf(matB, threshold))
  if (Math.min(boxA.n, boxB.n) < 80 || Math.min(boxA.w, boxA.h, boxB.w, boxB.h) < 12) {
    fail('エッジ特徴が不足しているため自動位置合わせできません。しきい値を下げるか対応点を指定してください')
  }
  const sx = boxA.w / boxB.w, sy = boxA.h / boxB.h, c = Math.sqrt(sx * sy)
  if (Math.abs(sx / sy - 1) > 0.08) warnings.push('自動位置合わせ: エッジ範囲の縦横比が A と B で異なります (トリミング差や外れエッジの可能性)')
  if (boxA.cropped || boxB.cropped) warnings.push('自動位置合わせ: エッジが画像端に達しています。被写体が切れている場合は対応点を使ってください')
  return { c, s: 0, tx: boxA.cx - c * boxB.cx, ty: boxA.cy - c * boxB.cy }
}

// Warp B onto A and build the comparison mask (B overlap, shrunk slightly, intersected with the region).
function alignB(matA, matB, o, metrics, warnings) {
  const { rows, cols } = matA
  let warped = matB
  const mask = keep(new cv.Mat(rows, cols, cv.CV_8UC1, new cv.Scalar(255)))
  metrics['位置合わせ'] = { none: 'なし', auto: '自動 (エッジ範囲)', points: '対応点 (最小二乗)' }[o.alignment]
  if (o.alignment !== 'none') {
    const fit = o.alignment === 'points' ? fitPoints(o.pointsA, o.pointsB) : fitAuto(matA, matB, o.threshold, warnings)
    const matrix = keep(cv.matFromArray(2, 3, cv.CV_64F, [fit.c, -fit.s, fit.tx, fit.s, fit.c, fit.ty]))
    const full = keep(new cv.Mat(rows, cols, cv.CV_8UC1, new cv.Scalar(255)))
    const size = new cv.Size(cols, rows)
    warped = keep(new cv.Mat())
    cv.warpAffine(matB, warped, matrix, size, cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(0, 0, 0, 0))
    cv.warpAffine(full, mask, matrix, size, cv.INTER_NEAREST, cv.BORDER_CONSTANT, new cv.Scalar(0))
    // Shrink the overlap so the warped border itself is never detected as an edge.
    // A 9x9 kernel removes 4px along the warped border, where interpolation creates false detail.
    cv.erode(mask, mask, keep(cv.Mat.ones(9, 9, cv.CV_8U)))
    metrics['B の倍率 (倍)'] = Math.round(Math.hypot(fit.c, fit.s) * 10000) / 10000
    metrics['B の回転 (度)'] = num(Math.atan2(fit.s, fit.c) * DEG)
    metrics['B の平行移動 X (px)'] = num(fit.tx)
    metrics['B の平行移動 Y (px)'] = num(fit.ty)
    if (o.alignment === 'points') {
      metrics['対応点の残差 RMS (px)'] = num(fit.residual)
      if (fit.residual > o.tolerance) warnings.push('対応点の残差が許容距離を超えています。点の位置を確認してください')
    }
  }
  if (o.region) {
    const [x, y, w, h] = o.region
    const roi = keep(cv.Mat.zeros(rows, cols, cv.CV_8UC1))
    cv.rectangle(roi, new cv.Point(x, y), new cv.Point(x + w - 1, y + h - 1), new cv.Scalar(255), -1)
    cv.bitwise_and(mask, roi, mask)
  }
  const area = cv.countNonZero(mask)
  if (!area) fail('比較できる領域がありません (B の重なりと指定領域を確認してください)')
  metrics['比較領域の画素数 (px)'] = area
  return { warped, mask }
}

// Edge agreement (edges) or nearest-edge distance heat map (distance), measured in both directions.
function compareEdges(ctx, heatMode) {
  const { o, metrics } = ctx, tol = o.tolerance
  const edgesA = edgesOf(ctx.matA, o.threshold, ctx.mask), edgesB = edgesOf(ctx.warped, o.threshold, ctx.mask)
  const distanceTo = edges => {
    const inverted = keep(new cv.Mat()), dist = keep(new cv.Mat())
    cv.bitwise_not(edges, inverted)
    cv.distanceTransform(inverted, dist, cv.DIST_L2, 5)
    return dist
  }
  const countA = cv.countNonZero(edgesA), countB = cv.countNonZero(edgesB)
  const distA = distanceTo(edgesA), distB = distanceTo(edgesB), out = backdrop(ctx.matA, 0.15)
  const px = out.data, A = edgesA.data, B = edgesB.data, toA = distA.data32F, toB = distB.data32F
  const aToB = [], bToA = []
  let hitA = 0, hitB = 0
  for (let i = 0; i < A.length; i++) {
    if (!A[i] && !B[i]) continue
    const d = A[i] ? toB[i] : toA[i]
    if (A[i] && countB) aToB.push(toB[i])
    if (B[i] && countA) bToA.push(toA[i])
    if (A[i] && toB[i] <= tol) hitA++
    if (B[i] && toA[i] <= tol) hitB++
    px.set(heatMode ? heat(d / (tol * 4)) : d <= tol ? [255, 255, 255] : A[i] ? ORANGE : CYAN, i * 4)
  }
  const sa = stats(aToB), sb = stats(bToA)
  metrics['A のエッジ画素数 (px)'] = countA
  metrics['B のエッジ画素数 (px)'] = countB
  metrics[`許容 ${tol}px 以内の A エッジ画素数 (px)`] = hitA
  metrics[`許容 ${tol}px 以内の B エッジ画素数 (px)`] = hitB
  metrics['A→B 最近傍エッジ距離の平均 (px)'] = num(sa.mean)
  metrics['A→B 最近傍エッジ距離の P95 (px)'] = num(sa.p95)
  metrics['B→A 最近傍エッジ距離の平均 (px)'] = num(sb.mean)
  metrics['B→A 最近傍エッジ距離の P95 (px)'] = num(sb.p95)
  if (!countA || !countB) ctx.warnings.push('エッジが検出されない画像があります。しきい値を下げてください')
  const legend = heatMode ? `最近傍エッジまでの距離: 青=0px → 黄 → 赤=${tol * 4}px 以上` : '橙=A のみ / 水色=B のみ / 白=許容距離内で一致'
  return { out, legend }
}

function oklab(px, i) {
  const r = LINEAR[px[i]], g = LINEAR[px[i + 1]], b = LINEAR[px[i + 2]]
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s]
}
// Hue is meaningless for near-neutral colors, so it is not reported below a small chroma.
function oklch(lab) {
  const chroma = Math.hypot(lab[1], lab[2])
  const hue = chroma < 0.02 ? '無彩色のため不定' : `${Math.round((Math.atan2(lab[2], lab[1]) * DEG + 360) % 360)}°`
  return { chroma, text: `L ${lab[0].toFixed(3)} / C ${chroma.toFixed(3)} / H ${hue}` }
}
function compareColor(ctx) {
  const out = backdrop(ctx.matA, 0.2)
  const px = out.data, pa = ctx.matA.data, pb = ctx.warped.data, m = ctx.mask.data
  const sumA = [0, 0, 0], sumB = [0, 0, 0], deltas = []
  for (let p = 0; p < m.length; p++) {
    if (!m[p]) continue
    const la = oklab(pa, p * 4), lb = oklab(pb, p * 4)
    for (let k = 0; k < 3; k++) {
      sumA[k] += la[k]
      sumB[k] += lb[k]
    }
    deltas.push(Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]))
    px.set(heat(deltas[deltas.length - 1] / 0.25), p * 4)
  }
  const s = stats(deltas), n = deltas.length
  const repA = oklch(sumA.map(v => v / n)), repB = oklch(sumB.map(v => v / n))
  ctx.metrics['平均色差 ΔE (OKLab, 比較領域全体)'] = Math.round(s.mean * 10000) / 10000
  ctx.metrics['色差 ΔE の P95 (OKLab)'] = Math.round(s.p95 * 10000) / 10000
  ctx.metrics['色差 ΔE の最大 (OKLab)'] = Math.round(s.max * 10000) / 10000
  ctx.metrics['平均明度差 B−A (OKLab L)'] = Math.round(((sumB[0] - sumA[0]) / n) * 10000) / 10000
  ctx.metrics['A の代表色 (OKLCH, 領域平均)'] = repA.text
  ctx.metrics['B の代表色 (OKLCH, 領域平均)'] = repB.text
  if (repA.chroma < 0.02 || repB.chroma < 0.02) ctx.warnings.push('無彩色に近い代表色は色相を表示していません')
  return { out, legend: '知覚的な色差 (OKLab ΔE): 青=0 → 黄 → 赤=0.25 以上' }
}

// Dominant gradient tangent per tile from the structure tensor; NaN where texture is weak or isotropic.
function tileAngles(rgba, mask, tile) {
  const gray = grayOf(rgba, true), gx = keep(new cv.Mat()), gy = keep(new cv.Mat())
  cv.Sobel(gray, gx, cv.CV_32F, 1, 0, 3, 1, 0, cv.BORDER_DEFAULT)
  cv.Sobel(gray, gy, cv.CV_32F, 0, 1, 3, 1, 0, cv.BORDER_DEFAULT)
  const { cols, rows } = gray, tw = Math.ceil(cols / tile), th = Math.ceil(rows / tile)
  const dx = gx.data32F, dy = gy.data32F, m = mask.data, acc = new Float64Array(tw * th * 4)
  for (let y = 0, i = 0; y < rows; y++) {
    const row = Math.floor(y / tile) * tw
    for (let x = 0; x < cols; x++, i++) {
      if (!m[i]) continue
      const t = (row + Math.floor(x / tile)) * 4
      acc[t] += dx[i] * dx[i]
      acc[t + 1] += dy[i] * dy[i]
      acc[t + 2] += dx[i] * dy[i]
      acc[t + 3]++
    }
  }
  return Float64Array.from({ length: tw * th }, (_, t) => {
    const xx = acc[t * 4], yy = acc[t * 4 + 1], xy = acc[t * 4 + 2], n = acc[t * 4 + 3], energy = xx + yy
    if (n < 32 || energy / n < 400 || Math.hypot(xx - yy, 2 * xy) / energy < 0.25) return NaN
    return 0.5 * Math.atan2(2 * xy, xx - yy) + Math.PI / 2
  })
}
function compareFlow(ctx) {
  const tile = 16, half = tile / 2, tw = Math.ceil(ctx.matA.cols / tile)
  const anglesA = tileAngles(ctx.matA, ctx.mask, tile), anglesB = tileAngles(ctx.warped, ctx.mask, tile)
  const out = backdrop(ctx.matA, 0.3)
  const stroke = (cx, cy, angle, rgb) => {
    const dx = Math.cos(angle) * tile * 0.42, dy = Math.sin(angle) * tile * 0.42
    const from = new cv.Point(Math.round(cx - dx), Math.round(cy - dy)), to = new cv.Point(Math.round(cx + dx), Math.round(cy + dy))
    cv.line(out, from, to, new cv.Scalar(rgb[0], rgb[1], rgb[2], 255), 1, cv.LINE_AA, 0)
  }
  const diffs = []
  let large = 0, single = 0
  for (let t = 0; t < anglesA.length; t++) {
    const cx = ((t % tw) + 0.5) * tile, cy = (Math.floor(t / tw) + 0.5) * tile
    const hasA = !Number.isNaN(anglesA[t]), hasB = !Number.isNaN(anglesB[t])
    if (hasA) stroke(cx, cy, anglesA[t], ORANGE)
    if (hasB) stroke(cx, cy, anglesB[t], CYAN)
    if (hasA !== hasB) single++
    if (!hasA || !hasB) continue
    const raw = Math.abs(anglesA[t] - anglesB[t]) % Math.PI
    const diff = Math.min(raw, Math.PI - raw) * DEG
    diffs.push(diff)
    if (diff <= 30) continue
    large++
    cv.rectangle(out, new cv.Point(cx - half + 1, cy - half + 1), new cv.Point(cx + half - 2, cy + half - 2), new cv.Scalar(255, 60, 60, 255), 1)
  }
  const s = stats(diffs)
  ctx.metrics['方向を比較したタイル数 (個)'] = diffs.length
  ctx.metrics['接線方向差の平均 (度)'] = num(s.mean)
  ctx.metrics['接線方向差の P95 (度)'] = num(s.p95)
  ctx.metrics['方向差 30° 超のタイル数 (個)'] = large
  ctx.metrics['片方だけ方向が出たタイル数 (個)'] = single
  if (!diffs.length) ctx.warnings.push('方向を比較できるタイルがありません (模様が弱いか比較領域が小さすぎます)')
  return { out, legend: '橙線=A の接線方向 / 水色線=B / 赤枠=方向差 30° 超 (画像上の模様の向きで、実際の 3D 形状の流れではありません)' }
}

// Curvature proxy: turn angle between consecutive chords of contours sampled every `step` px.
// Thin edges are traced out and back, so near-180° turns at line ends are ignored and
// sharp turns are de-duplicated on a coarse grid (the count is approximate).
function traceTurns(edges, out, rgb, step) {
  const contours = keep(new cv.MatVector()), hierarchy = keep(new cv.Mat())
  cv.findContours(edges, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_NONE)
  const turns = [], sharp = new Set()
  let used = 0
  for (let c = 0; c < contours.size(); c++) {
    const contour = keep(contours.get(c))
    const pts = contour.data32S.slice()
    const n = Math.floor(pts.length / 2 / step)
    if (n < 4) continue
    used++
    for (let k = 0; k < n; k++) {
      const i0 = ((k + n - 1) % n) * step * 2, i1 = k * step * 2, i2 = ((k + 1) % n) * step * 2
      const ux = pts[i1] - pts[i0], uy = pts[i1 + 1] - pts[i0 + 1], vx = pts[i2] - pts[i1], vy = pts[i2 + 1] - pts[i1 + 1]
      const turn = Math.abs(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy)) * DEG
      if (turn > 150) continue
      turns.push(turn)
      const cell = Math.round(pts[i1] / step) + Math.round(pts[i1 + 1] / step) * 4096
      if (turn < 45 || sharp.has(cell)) continue
      sharp.add(cell)
      cv.circle(out, new cv.Point(pts[i1], pts[i1 + 1]), 4, new cv.Scalar(rgb[0], rgb[1], rgb[2], 255), 1, cv.LINE_AA, 0)
    }
  }
  return { used, sharp: sharp.size, turn: stats(turns) }
}
function compareCurve(ctx) {
  const step = 6
  const edgesA = edgesOf(ctx.matA, ctx.o.threshold, ctx.mask), edgesB = edgesOf(ctx.warped, ctx.o.threshold, ctx.mask)
  const out = backdrop(ctx.matA, 0.15)
  const px = out.data, A = edgesA.data, B = edgesB.data
  for (let i = 0; i < A.length; i++) {
    if (A[i] || B[i]) px.set(A[i] && B[i] ? [200, 200, 200] : A[i] ? [150, 90, 0] : [0, 120, 150], i * 4)
  }
  for (const [name, edges, rgb] of [['A', edgesA, ORANGE], ['B', edgesB, CYAN]]) {
    const result = traceTurns(edges, out, rgb, step)
    ctx.metrics[`${name} の解析輪郭数 (本)`] = result.used
    ctx.metrics[`${name} の平均転回角 (度/${step}px)`] = num(result.turn.mean)
    ctx.metrics[`${name} の転回角 P95 (度/${step}px)`] = num(result.turn.p95)
    ctx.metrics[`${name} の急な折れ点数 (45° 以上, 概数, 個)`] = result.sharp
    if (!result.used) ctx.warnings.push(`${name} に解析できる長さの輪郭がありません`)
  }
  return { out, legend: `細線=エッジ (橙 A / 水色 B / 灰 両方) / 丸=${step}px 間隔で 45° 以上曲がる急な折れ` }
}

// Response to small or thin structures: top-hat plus black-hat with a 5px kernel on unblurred gray.
function compareDetail(ctx) {
  const kernel = keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(5, 5))), cut = ctx.o.threshold
  const respond = rgba => {
    const gray = grayOf(rgba, false), bright = keep(new cv.Mat()), dark = keep(new cv.Mat())
    cv.morphologyEx(gray, bright, cv.MORPH_TOPHAT, kernel)
    cv.morphologyEx(gray, dark, cv.MORPH_BLACKHAT, kernel)
    cv.add(bright, dark, bright)
    return bright
  }
  const respA = respond(ctx.matA), respB = respond(ctx.warped), out = backdrop(ctx.matA, 0.15)
  const px = out.data, A = respA.data, B = respB.data, m = ctx.mask.data
  let sumA = 0, sumB = 0, sumDiff = 0, countA = 0, countB = 0, n = 0
  for (let p = 0, i = 0; p < m.length; p++, i += 4) {
    if (!m[p]) continue
    n++
    sumA += A[p]
    sumB += B[p]
    sumDiff += Math.abs(A[p] - B[p])
    if (A[p] >= cut) countA++
    if (B[p] >= cut) countB++
    const ka = Math.min(1, A[p] / 64), kb = Math.min(1, B[p] / 64)
    for (let k = 0; k < 3; k++) px[i + k] = Math.min(255, ORANGE[k] * ka + CYAN[k] * kb)
  }
  ctx.metrics['A の細部応答の平均 (階調 0-255)'] = num(sumA / n)
  ctx.metrics['B の細部応答の平均 (階調 0-255)'] = num(sumB / n)
  ctx.metrics['細部応答の差 |A−B| の平均 (階調)'] = num(sumDiff / n)
  ctx.metrics[`A の細部画素数 (応答 ${cut} 以上, px)`] = countA
  ctx.metrics[`B の細部画素数 (応答 ${cut} 以上, px)`] = countB
  if (ctx.o.alignment !== 'none') ctx.warnings.push('位置合わせの補間により B の細部応答はやや弱く出ます')
  return { out, legend: '細線・小さな模様への応答: 橙=A / 水色=B / 白っぽい=両方にある' }
}

function compareOverlay(ctx) {
  const out = keep(new cv.Mat())
  cv.addWeighted(ctx.matA, 0.5, ctx.warped, 0.5, 0, out)
  const px = out.data, pa = ctx.matA.data, m = ctx.mask.data
  for (let p = 0, i = 0; p < m.length; p++, i += 4) {
    if (!m[p]) for (let k = 0; k < 3; k++) px[i + k] = pa[i + k] * 0.35
    px[i + 3] = 255
  }
  return { out, legend: 'A と位置合わせ後の B を 50% ずつ重ねた表示 (比較領域の外は A を暗く表示)' }
}

function run(data) {
  const { a, b, o } = readRequest(data)
  const warnings = [], metrics = { '解析サイズ (px)': `${a.width}×${a.height}`, '表示モード': o.mode }
  // matFromImageData copies the pixels, so the posted frames are never modified.
  const matA = keep(cv.matFromImageData(a)), matB = keep(cv.matFromImageData(b))
  const ctx = Object.assign(alignB(matA, matB, o, metrics, warnings), { o, matA, metrics, warnings })
  const views = {
    edges: () => compareEdges(ctx, false),
    distance: () => compareEdges(ctx, true),
    color: () => compareColor(ctx),
    flow: () => compareFlow(ctx),
    curve: () => compareCurve(ctx),
    detail: () => compareDetail(ctx),
    overlay: () => compareOverlay(ctx)
  }
  const view = views[o.mode]()
  // Copy out of the WASM heap before the Mats are released.
  const image = new ImageData(new Uint8ClampedArray(view.out.data), a.width, a.height)
  return { image, metrics, legend: view.legend, warning: warnings.join(' / ') }
}

function describeError(err) {
  if (err instanceof Error) return err.message
  // OpenCV.js throws raw exception pointers for native errors.
  if (typeof err === 'number' && typeof self.cv?.exceptionFromPtr === 'function') {
    try { return `OpenCV エラー: ${cv.exceptionFromPtr(err).msg}` } catch (inner) { /* fall through */ }
  }
  return `解析に失敗しました: ${String(err)}`
}

self.onmessage = event => {
  loadCv().then(() => {
    try {
      const result = run(event.data)
      self.postMessage(result, [result.image.data.buffer])
    } finally {
      freeAll()
    }
  }).catch(err => {
    self.postMessage({ error: describeError(err) })
  })
}
