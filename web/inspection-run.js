// 検査セットの1手順を実行する。画面操作やレポート全体の管理は行わない。
import { parts, view, shoot, shootAsync, geometry, projectHeat } from './inspection-render.js'
import { runRules, runSprings, runClipping } from './inspection-vrm.js'

const KINDS = {
  compare: '比較', three: '三者比較', layers: '材質別表示', measure: '寸法測定',
  silhouette: '輪郭比較', occlusion: '遮蔽', collision: '交差', surface: '表面距離',
  mesh: 'メッシュ', vertices: '頂点と対称性', lines: '線の途切れ',
  vrmRules: 'VRMの決まり', vrmSprings: 'VRMの揺れの安定', vrmClip: 'VRMの突き抜け'
}
const VRM_KINDS = ['vrmRules', 'vrmSprings', 'vrmClip']
const MODES = {
  color: '通常表示', clay: '無地', wire: 'ワイヤー', albedo: '塗りのみ', grid: 'UV格子', mask: 'マスク', normal: '法線マップ', relief: '凹凸だけ'
}
const CHOICES = {
  mode: Object.keys(MODES),
  light: ['normal', 'bright', 'weak', 'left', 'right'],
  axis: ['x', 'y'],
  alignment: ['none', 'auto', 'points'],
  cvMode: ['edges', 'overlay', 'distance', 'curve', 'color', 'flow', 'detail']
}
const DEFAULTS = {
  size: 512, mode: 'color', light: 'normal', axis: 'y',
  alignment: 'none', cvMode: 'edges', toleranceMm: 0.2, selfOnly: false
}
const REFERENCE_KINDS = ['three', 'compare', 'silhouette']
const PAIR_STATES = {
  new: '新規', continuing: '継続', current: '現行のみ（旧版との比較なし）', unknown: '判定不能', resolved: '解消'
}
const NEEDS_B = ['three', 'surface']
const ACCEPTS_B = ['compare', 'silhouette', 'lines', 'vertices', 'collision']
const MAX_REFERENCE_BYTES = 10 * 1024 * 1024
const MAX_REFERENCE_PIXELS = 64_000_000
const ENCODE_LIMIT = 3

// ワーカーの項目名 → [表示名, 単位, 倍率]。距離はメートルで届くため mm に直す。
const FIELDS = {
  triangles: ['三角形', '面', 1],
  vertices: ['頂点', '点', 1],
  degenerate: ['つぶれた面', '面', 1],
  unused: ['未使用頂点', '点', 1],
  shortestEdge: ['最短の辺', 'mm', 1000],
  count: ['標本数', '点', 1],
  mean: ['平均距離', 'mm', 1000],
  rms: ['二乗平均距離', 'mm', 1000],
  max: ['最大距離', 'mm', 1000],
  over: ['許容値超え', '点', 1],
  turns: ['急な折れ', '件', 1],
  maxTurn: ['最大の折れ角', '度', 1],
  roughness: ['輪郭の粗さ', '', 1],
  gaps: ['途切れ', '件', 1],
  doubles: ['二重線', '件', 1],
  samples: ['標本数', '点', 1],
  meanDistance: ['輪郭差の平均', 'px', 1],
  maxDistance: ['輪郭差の最大', 'px', 1]
}

const HANDLERS = {
  compare: runCompare, three: runThree, layers: runLayers, measure: runMeasure,
  silhouette: runSilhouette, occlusion: runOcclusion, collision: runCollision, surface: runSurface,
  mesh: runMesh, vertices: runVertices, lines: runLines,
  vrmRules: runRules, vrmSprings: runSprings, vrmClip: runClipping
}

export async function runStep(panels, step, signal, helpers, progress = () => {}) {
  signal?.throwIfAborted()
  const [a, panelB] = panels
  ensureReady(a, 'A')
  const resolved = resolveStep(step, view(a))
  const b = chooseB(panelB, step)
  const { size } = resolved
  const ctx = {
    a, b, signal, helpers, size,
    step: resolved,
    viewA: resolved.view,
    viewB: b ? alignView(a, b, resolved.view) : null,
    mmPerPixel: (1000 * resolved.view.span) / size / Math.abs(a.root.scale.x),
    target: selectParts(helpers, a, step.target, step.material, 'A の対象'),
    targetB: b
      ? selectParts(helpers, b, step.targetB ?? step.target, step.material, 'B の対象')
      : [],
    reference: null,
    encoder: helpers.fast === true ? createEncoder(signal, helpers) : null,
    rows: [], warnings: [], images: [], data: {}
  }
  const usesReference = REFERENCE_KINDS.includes(step.kind) && step.reference
  if (usesReference && (step.kind === 'three' || !b)) {
    ctx.reference = await loadReference(step.reference, size)
    resolved.referenceSha256 = ctx.reference.digest
  }
  if (VRM_KINDS.includes(step.kind)) {
    ctx.progress = progress
    ctx.addRow = (label, value, unit = '') => addRow(ctx, label, value, unit)
  } else {
    addRow(ctx, '対象パーツ', ctx.target.length, '点')
    addRow(ctx, '縮尺', Number(ctx.mmPerPixel.toFixed(4)), 'mm/px')
  }
  try {
    await HANDLERS[step.kind](ctx)
    await ctx.encoder?.finish()
  } finally {
    ctx.encoder?.cancel()
  }
  signal?.throwIfAborted()
  return {
    step: resolved,
    rows: ctx.rows,
    warnings: [...new Set(ctx.warnings)],
    images: ctx.images,
    data: jsonSafe(ctx.data)
  }
}

// ---- 入力の検証 ----

function fail(message) {
  throw new Error(message)
}

function resolveStep(step, current) {
  if (!step || typeof step !== 'object') fail('検査手順をオブジェクトで指定してください。')
  if (!Object.hasOwn(KINDS, step.kind)) fail(`未対応の検査です: ${String(step.kind)}`)
  const { reference, ...rest } = step
  const out = { ...DEFAULTS, ...rest }
  out.label = String(step.label || KINDS[step.kind])
  out.threshold = step.threshold ?? (['measure', 'silhouette'].includes(step.kind) ? 128 : 30)
  for (const [key, allowed] of Object.entries(CHOICES)) {
    if (!allowed.includes(out[key])) fail(`${key} の値が不正です: ${String(out[key])}`)
  }
  for (const key of ['target', 'other', 'targetB', 'material']) {
    if (out[key] != null && typeof out[key] !== 'string') fail(`${key} は文字列で指定してください。`)
  }
  for (const key of ['useB', 'selfOnly']) {
    if (out[key] != null && typeof out[key] !== 'boolean') fail(`${key} は真偽値で指定してください。`)
  }
  checkInteger(out.size, 256, 800, 'size')
  checkInteger(out.samples, 16, 100_000, 'samples')
  checkInteger(out.textureSize, 64, 8192, 'textureSize')
  if (!(out.threshold >= 1 && out.threshold <= 255)) fail('threshold は 1〜255 で指定してください。')
  if (!(Number.isFinite(out.toleranceMm) && out.toleranceMm >= 0 && out.toleranceMm <= 1000)) {
    fail('toleranceMm は 0〜1000 で指定してください。')
  }
  if (step.kind === 'layers') out.modes = checkModes(step.modes ?? ['color', 'clay', 'albedo', 'grid'])
  if (out.roi != null) {
    checkRoi(out.roi, out.size)
    if (!out.roi.every(Number.isInteger)) fail('roi は整数で指定してください。')
  }
  if (out.alignment === 'points') checkPoints(out.pointsA, out.pointsB)
  out.view = resolveView(current, step.view)
  return out
}

function checkInteger(value, min, max, name) {
  if (value == null) return
  if (!Number.isInteger(value) || value < min || value > max) {
    fail(`${name} は ${min}〜${max} の整数で指定してください。`)
  }
}

function checkModes(modes) {
  const limit = CHOICES.mode.length
  if (!Array.isArray(modes) || !modes.length || modes.length > limit) {
    fail(`modes は 1〜${limit} 種類で指定してください。`)
  }
  if (new Set(modes).size !== modes.length) fail('modes に重複があります。')
  const unknown = modes.find(mode => !CHOICES.mode.includes(mode))
  if (unknown !== undefined) fail(`未対応の表示です: ${String(unknown)}`)
  return [...modes]
}

function checkRoi(roi, size) {
  if (!Array.isArray(roi) || roi.length !== 4 || !roi.every(Number.isInteger)) {
    fail('roi は [x, y, 幅, 高さ] の整数で指定してください。')
  }
  const [x, y, width, height] = roi
  if (x < 0 || y < 0 || width < 1 || height < 1 || x + width > size || y + height > size) {
    fail('roi が画像の範囲外です。')
  }
}

function checkPoints(first, second) {
  const valid = list => Array.isArray(list) && list.length >= 2 && list.length <= 3 &&
    list.every(point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite))
  if (!valid(first) || !valid(second) || first.length !== second.length) {
    fail('pointsA と pointsB は同じ数の対応点（2〜3点）で指定してください。')
  }
}

function resolveView(current, override = {}) {
  const merged = { ...current, ...override }
  if (!(Number.isFinite(merged.span) && merged.span > 0)) fail('view.span は正の数で指定してください。')
  const result = {
    yaw: merged.yaw, pitch: merged.pitch, focus: [...merged.focus], span: merged.span
  }
  const numbers = [result.yaw, result.pitch, result.span, ...result.focus]
  if (result.focus.length !== 3 || !numbers.every(Number.isFinite) || result.span <= 0) {
    fail('view の値が不正です。')
  }
  return result
}

// ---- モデルとパーツの選択 ----

function ensureReady(panel, name) {
  if (!panel?.root) fail(`${name} にモデルが読み込まれていません。`)
  if (panel.missing) fail(`${name} のモデルファイルが見つかりません。`)
  if (panel.busy) fail(`${name} は読み込み中です。完了後に実行してください。`)
}

function chooseB(panel, step) {
  const required = NEEDS_B.includes(step.kind)
  if (!required && !ACCEPTS_B.includes(step.kind)) return null
  if (step.kind === 'three' && !step.reference) fail('三面比較には参照画像が必要です。')
  if (step.useB === false) {
    if (required) fail(`${KINDS[step.kind]}には B のモデルが必要です。`)
    return null
  }
  const prefersReference = step.reference && ['compare', 'silhouette'].includes(step.kind)
  if (prefersReference && step.useB !== true) return null
  if (!panel?.root || panel.reference) {
    if (required || step.useB === true) fail('B に比較用モデルを読み込んでください。')
    return null
  }
  ensureReady(panel, 'B')
  return panel
}

function selectParts(helpers, panel, text, material, label) {
  let hits = parts(panel)
  if (text?.trim()) {
    const match = helpers.matchParts(hits, text)
    helpers.requireMatches(match, label)
    hits = match.hits
  }
  const filter = material?.trim().toLowerCase()
  if (filter) hits = hits.filter(part => materialNames(part).some(name => name.toLowerCase().includes(filter)))
  if (!hits.length) fail(`${label}に一致するパーツがありません。`)
  return hits
}

function materialNames(part) {
  return [part.mesh.userData.original ?? part.mesh.material].flat().map(item => String(item?.name ?? ''))
}

// other を省略した場合は、対象以外の全パーツを相手にする。
function selectOthers(ctx, panel, target) {
  const used = new Set(idsOf(target))
  if (!ctx.step.other?.trim()) {
    const rest = parts(panel).filter(part => !used.has(part.id))
    if (!rest.length) fail('対象以外のパーツがありません。target を絞り込んでください。')
    return rest
  }
  const others = selectParts(ctx.helpers, panel, ctx.step.other, '', '相手側')
  if (others.some(part => used.has(part.id))) fail('target と other に同じパーツが含まれています。')
  return others
}

function idsOf(list) {
  return list.map(part => part.id)
}

// A と B は個別に正規化されているため、実寸で同じカメラになるよう変換する。
function alignView(a, b, source) {
  const ratio = b.root.scale.x / a.root.scale.x
  const focus = ['x', 'y', 'z'].map((axis, i) =>
    (source.focus[i] - a.root.position[axis]) * ratio + b.root.position[axis])
  return { ...source, focus, span: source.span * Math.abs(ratio) }
}

// ---- 各検査 ----

async function runCompare(ctx) {
  const imageA = await captureA(ctx)
  if (ctx.reference) {
    const reference = alignReference(ctx, imageA)
    addImage(ctx, reference.label, reference.canvas)
    addImage(ctx, 'A（現行）', imageA)
    await addVision(ctx, '参照と A', imageA, reference.canvas, 'none')
  } else if (ctx.b) {
    const imageB = await captureB(ctx)
    addImage(ctx, 'B（旧版）', imageB)
    addImage(ctx, 'A（現行）', imageA)
    await addVision(ctx, 'B と A', imageA, imageB, ctx.step.alignment)
  } else {
    addImage(ctx, 'A（現行）', imageA)
    ctx.warnings.push('比較相手がないため、A の表示だけを記録しました。')
  }
}

async function runThree(ctx) {
  const imageA = await captureA(ctx)
  const imageB = await captureB(ctx)
  const reference = alignReference(ctx, imageA)
  addImage(ctx, reference.label, reference.canvas)
  addImage(ctx, 'B（旧版）', imageB)
  addImage(ctx, 'A（現行）', imageA)
  await addVision(ctx, '参照と A', imageA, reference.canvas, 'none')
  await addVision(ctx, 'B と A', imageA, imageB, 'none')
}

async function runLayers(ctx) {
  for (const mode of ctx.step.modes) addImage(ctx, `A ${MODES[mode]}`, await captureA(ctx, mode))
  if (ctx.step.modes.some(mode => mode === 'normal' || mode === 'relief')) await addNormalMaps(ctx)
  ctx.data.parts = ctx.target.map(part => ({ id: part.id, name: part.name, materials: materialNames(part) }))
  for (const part of ctx.data.parts) addRow(ctx, `${part.name}：材質`, part.materials.join('、') || '名称なし')
}

// 法線マップの有無と、凹凸が実際に見た目へ出ているかを数で残す。
async function addNormalMaps(ctx) {
  const materials = new Map()
  for (const { mesh } of ctx.target) {
    for (const item of [mesh.userData.original ?? mesh.material].flat()) if (item && !item.isOutline) materials.set(item.uuid, item)
  }
  const rows = [...materials.values()].map(({ name, normalMap: map, normalScale: scale }) => {
    const image = map?.source?.data
    return {
      material: name || '名称なし', image: map ? map.name || '名称なし' : null,
      width: image?.width ?? null, height: image?.height ?? null,
      strength: map && scale ? Number(Math.abs(scale.x).toFixed(3)) : null
    }
  })
  const missing = rows.filter(row => row.image === null)
  addRow(ctx, '法線マップのある材質', `${rows.length - missing.length} / ${rows.length}`)
  if (missing.length) ctx.warnings.push(`法線マップが無い材質（ピンクで表示）：${missing.map(row => row.material).join('、')}`)
  ctx.data.normalMaps = rows
  if (missing.length === rows.length) return
  const inside = pixelsOf(await captureA(ctx, 'mask')).data
  const compare = async (mode, label) => {
    const on = pixelsOf(await captureA(ctx, mode)).data
    const off = pixelsOf(await captureA(ctx, mode, ctx.target, { flatNormals: true })).data
    let [area, changed, sum] = [0, 0, 0]
    for (let i = 0; i < on.length; i += 4) {
      if (inside[i] > 127) continue
      area++
      const gap = Math.max(...[0, 1, 2].map(c => Math.abs(on[i + c] - off[i + c])))
      sum += gap
      if (gap > 2) changed++
    }
    addRow(ctx, `${label}：法線マップで変わった画素`, area ? Number((100 * changed / area).toFixed(1)) : null, '%')
    addRow(ctx, `${label}：明るさの差の平均`, area ? Number((sum / area).toFixed(2)) : null, '/255')
  }
  await compare('relief', '凹凸だけ')
  await compare('color', '通常表示')
}

async function runMeasure(ctx) {
  const others = ctx.step.other?.trim() ? selectOthers(ctx, ctx.a, ctx.target) : null
  const first = await captureA(ctx, 'mask')
  const second = others ? await captureA(ctx, 'mask', others) : null
  const result = await runMask(ctx, first, second)
  addImage(ctx, '測定結果（灰=対象、紫=相手、赤=最小幅、青=最小の隙間）', toCanvas(result.image))
  addImage(ctx, 'A（現行）', await captureA(ctx, ctx.step.mode, [...ctx.target, ...(others ?? [])]))
}

async function runSilhouette(ctx) {
  if (!ctx.reference && !ctx.b) fail('輪郭比較には参照画像か B のモデルが必要です。')
  const first = await captureA(ctx, 'mask')
  const reference = ctx.reference ? alignReference(ctx, first) : null
  const second = reference ? reference.canvas : await captureB(ctx, 'mask')
  const result = await runMask(ctx, first, second)
  const name = reference ? '参照' : 'B'
  addImage(ctx, `輪郭差（紺=共通、青緑=A のみ、橙=${name}のみ）`, toCanvas(result.image))
  addImage(ctx, reference ? reference.label : 'B（旧版）', second)
  addImage(ctx, 'A（現行）', await captureA(ctx))
}

async function runMask(ctx, first, second) {
  const { kind, roi = null, axis, threshold } = ctx.step
  const result = await runWorker(ctx, './inspection-dispatch.js', {
    kind,
    a: pixelsOf(first),
    b: second ? pixelsOf(second) : null,
    options: { roi, axis, threshold, mmPerPixel: ctx.mmPerPixel }
  })
  addResult(ctx, result)
  ctx.data = { metrics: result.metrics, profiles: result.profiles }
  return result
}

async function runOcclusion(ctx) {
  const others = selectOthers(ctx, ctx.a, ctx.target)
  const { yaw, pitch } = ctx.viewA
  const result = await runWorker(ctx, './inspection-worker.js', {
    kind: 'occlusion',
    meshes: geometry(ctx.a, idsOf([...ctx.target, ...others])),
    a: idsOf(ctx.target),
    b: idsOf(others),
    angles: [{ yaw, pitch }],
    selfOnly: false
  })
  for (const row of result.rows) {
    const percent = row.pixels ? Number(((row.visible / row.pixels) * 100).toFixed(2)) : null
    addRow(ctx, `${row.name}：見えている割合`, percent, '%')
    addRow(ctx, `${row.name}：見えている画素`, `${row.visible} / ${row.pixels}`, 'px')
    for (const blocker of row.blockers) {
      const color = Array.isArray(blocker.color) ? `rgb(${blocker.color.join(', ')})` : blocker.color
      addRow(ctx, `${row.name} を隠す ${blocker.name}（色 ${color}）`,
        `${blocker.pixels} px / ${Number(blocker.percent).toFixed(2)}`, '%')
    }
  }
  addWarnings(ctx, result)
  result.maps.forEach(({ rowIndex, image }, index) => {
    const { name } = result.rows[rowIndex]
    const label = `遮蔽の色分け ${index + 1}/${result.maps.length}：${name}（青緑 #14b8a6 が見えている部分）`
    addImage(ctx, label, toCanvas(image))
  })
  addImage(ctx, 'A（現行）', await captureA(ctx, ctx.step.mode, [...ctx.target, ...others]))
  ctx.data = { rows: result.rows }
}

async function runCollision(ctx) {
  const current = await findCrossings(ctx, ctx.a, ctx.target, 'A')
  const old = ctx.b ? await findCrossings(ctx, ctx.b, ctx.targetB, 'B') : null
  const result = await runWorker(ctx, './inspection-dispatch.js', {
    kind: 'contacts', a: current.cross, b: old?.cross ?? null, options: ctx.step
  })
  addResult(ctx, result)
  for (const pair of result.pairs) {
    const after = pair.after ?? '?'
    const counts = old ? `B ${pair.before ?? '?'} → A ${after}` : `A ${after}`
    const state = PAIR_STATES[pair.state] ?? PAIR_STATES.unknown
    addRow(ctx, `${pair.first} × ${pair.second}`, `${state}（${counts}）`, '件')
  }
  const sitesA = result.pairs.flatMap(pair => pair.sites?.after ?? [])
  const sitesB = old ? result.pairs.flatMap(pair => pair.sites?.before ?? []) : []
  addSiteSummary(ctx, result.pairs, sitesA, sitesB, Boolean(old))
  const imageA = await captureA(ctx, 'clay', current.shown)
  addImage(ctx, 'A（現行）無地', markSites(ctx, imageA, sitesA, 'A'))
  if (old) {
    const imageB = await captureB(ctx, 'clay', old.shown)
    addImage(ctx, 'B（旧版）無地', markSites(ctx, imageB, sitesB, 'B'))
  }
  ctx.data = { pairs: result.pairs, metrics: result.metrics }
}

async function findCrossings(ctx, panel, target, name) {
  const { selfOnly } = ctx.step
  const others = selfOnly ? target : selectOthers(ctx, panel, target)
  const shown = selfOnly ? target : [...target, ...others]
  const cross = await runWorker(ctx, './inspection-worker.js', {
    kind: 'cross',
    meshes: geometry(panel, idsOf(shown)),
    a: idsOf(target),
    b: idsOf(others),
    angles: [],
    selfOnly
  })
  if (cross.truncated) ctx.warnings.push(`${name} の交差判定は上限で打ち切られました。対象を絞ってください。`)
  addRow(ctx, `${name}：判定した組`, cross.tested, '組')
  return { shown, cross: { ...cross, names: Object.fromEntries(shown.map(part => [part.id, part.name])) } }
}

const SITE_STYLES = [
  { state: 'continuing', label: '継続', color: '#7a7f87' },
  { state: 'unknown', label: '判定不能', color: '#8e44ad' },
  { state: 'resolved', label: '解消候補', color: '#1f6feb' },
  { state: 'new', label: '新規候補', color: '#d92d20' },
  { state: 'current', label: '現在の接触（比較なし）', color: '#d97706' }
]

function addSiteSummary(ctx, pairs, sitesA, sitesB, compared) {
  const count = (sites, state) => sites.filter(site => site.state === state).length
  if (compared) {
    addRow(ctx, '位置サンプル：新規候補（A）', count(sitesA, 'new'), '点')
    addRow(ctx, '位置サンプル：解消候補（B）', count(sitesB, 'resolved'), '点')
    addRow(ctx, '位置サンプル：継続（A）', count(sitesA, 'continuing'), '点')
    addRow(ctx, '位置サンプル：判定不能（A・B合計）', count(sitesA, 'unknown') + count(sitesB, 'unknown'), '点')
  } else {
    addRow(ctx, '位置サンプル：現在の接触', sitesA.length, '点')
  }
  const warnOmitted = (name, key, sites) => {
    const omitted = pairs.reduce((sum, pair) => sum + (pair[key] ?? 0), 0) - sites.length
    if (omitted > 0) ctx.warnings.push(`${name}：位置サンプルのない交差 ${omitted} 件は、マーカーを省略しています。`)
  }
  warnOmitted('A', 'after', sitesA)
  if (compared) warnOmitted('B', 'before', sitesB)
  if (sitesA.length || sitesB.length) {
    ctx.warnings.push('手前の部品に隠れた交差のマーカーも、画像の上に重なって見える場合があります。')
  }
}

// 撮影と同じビューと ctx.size で投影し、撮影したキャンバスへ直接描く。失敗時も警告を残して必ず返す。
function markSites(ctx, canvas, sites, name) {
  if (!sites.length) return canvas
  try {
    const [panel, view] = name === 'A' ? [ctx.a, ctx.viewA] : [ctx.b, ctx.viewB]
    const draw = canvas.getContext('2d')
    const legend = []
    let clipped = 0
    for (const { state, label, color } of SITE_STYLES) {
      const list = sites.filter(site => site.state === state)
      if (!list.length) continue
      const dots = projectHeat(panel, view, list.map(({ point }) => [...point, 0]), ctx.size)
      clipped += list.length - dots.length
      legend.push({ text: `${label} ${dots.length}点`, color })
      drawDots(draw, dots, color, Math.max(4, canvas.width / 200))
    }
    drawLegend(draw, legend, Math.max(12, Math.round(canvas.width / 60)))
    if (clipped > 0) ctx.warnings.push(`${name}：画角外のマーカー ${clipped} 点は表示していません。`)
  } catch (error) {
    ctx.warnings.push(`${name}：位置マーカー ${sites.length} 点を描画できませんでした（${error.message}）。`)
  }
  return canvas
}

function drawDots(draw, dots, color, radius) {
  draw.fillStyle = color
  draw.strokeStyle = '#ffffff'
  draw.lineWidth = 1.5
  for (const [x, y] of dots) {
    draw.beginPath()
    draw.arc(x, y, radius, 0, Math.PI * 2)
    draw.fill()
    draw.stroke()
  }
}

function drawLegend(draw, entries, fontSize) {
  draw.font = `${fontSize}px sans-serif`
  draw.textBaseline = 'middle'
  const lineHeight = fontSize * 1.6
  const textWidth = Math.max(...entries.map(({ text }) => draw.measureText(text).width))
  draw.fillStyle = 'rgba(255, 255, 255, 0.85)'
  draw.fillRect(8, 8, textWidth + fontSize * 2.5, lineHeight * entries.length + fontSize * 0.5)
  entries.forEach(({ text, color }, index) => {
    const y = 8 + fontSize * 0.25 + lineHeight * (index + 0.5)
    drawDots(draw, [[8 + fontSize, y]], color, fontSize * 0.35)
    draw.fillStyle = '#1f2328'
    draw.fillText(text, 8 + fontSize * 1.75, y)
  })
}

async function runSurface(ctx) {
  // geometry() creates independent arrays. This step only uses the worker's
  // result afterwards, so transfer these buffers without copying them again.
  const a = geometry(ctx.a, idsOf(ctx.target), true)
  const b = geometry(ctx.b, idsOf(ctx.targetB), true)
  const transfer = []
  for (const mesh of [...a, ...b]) {
    transfer.push(mesh.p.buffer, mesh.index.buffer)
    if (mesh.uv) transfer.push(mesh.uv.buffer)
    if (mesh.skin) transfer.push(mesh.skin.joints.buffer, mesh.skin.weights.buffer)
  }
  const result = await runWorker(ctx, './inspection-dispatch.js', {
    kind: 'surface', a, b, options: ctx.step
  }, transfer)
  addResult(ctx, result)
  const clay = await captureA(ctx, 'clay')
  for (const [key, label] of [['before', '変更前 B から A への距離'], ['after', '変更後 A から B への距離']]) {
    const samples = projectHeat(ctx.a, ctx.viewA, result[key]?.heat ?? [], ctx.size)
    addImage(ctx, label, drawHeat(clay, samples, ctx.step.toleranceMm))
  }
  ctx.warnings.push('距離の標本には、手前の面に隠れた位置のものが含まれる場合があります。')
  ctx.data = result
}

async function runMesh(ctx) {
  const ids = idsOf(ctx.target)
  const result = await runWorker(ctx, './inspection-worker.js', {
    kind: 'mesh', meshes: geometry(ctx.a, ids), a: ids, b: [], angles: [], selfOnly: false
  })
  for (const row of result.rows) addFields(ctx, row.name, row)
  addWarnings(ctx, result)
  addImage(ctx, 'A ワイヤー', await captureA(ctx, 'wire'))
  ctx.data = { rows: result.rows }
}

async function runVertices(ctx) {
  const result = await runWorker(ctx, './inspection-metrics.js', {
    kind: 'vertices',
    a: geometry(ctx.a, idsOf(ctx.target)),
    b: ctx.b ? geometry(ctx.b, idsOf(ctx.targetB)) : null,
    plane: 0,
    tolerance: ctx.step.toleranceMm / 1000
  })
  for (const item of [result.symmetry ?? []].flat()) addFields(ctx, `左右対称 ${item.name ?? ''}`.trim(), item)
  for (const item of result.rows ?? []) addFields(ctx, item.name ?? '頂点差', item)
  addWarnings(ctx, result)
  addImage(ctx, 'A（現行）無地', await captureA(ctx, 'clay'))
  if (ctx.b) addImage(ctx, 'B（旧版）無地', await captureB(ctx, 'clay'))
  ctx.data = { symmetry: result.symmetry, rows: result.rows }
}

async function runLines(ctx) {
  const { size } = ctx
  const roi = ctx.step.roi ?? [0, 0, size, size]
  const imageA = await captureA(ctx)
  const imageB = ctx.b ? await captureB(ctx) : null
  const result = await runWorker(ctx, './inspection-metrics.js', {
    kind: 'lines',
    a: pixelsOf(imageA),
    ...(imageB && { b: pixelsOf(imageB) }),
    roi, threshold: ctx.step.threshold, gap: 6, spacing: 6, radius: 6
  })
  addFields(ctx, '線', result.metrics)
  addWarnings(ctx, result)
  const full = result.pixels.length === size * size * 4
  const [width, height] = full ? [size, size] : [roi[2], roi[3]]
  addImage(ctx, '線の候補', toCanvas({ width, height, data: result.pixels }))
  addImage(ctx, 'A（現行）', imageA)
  if (imageB) addImage(ctx, 'B（旧版）', imageB)
  ctx.data = { metrics: result.metrics, hits: result.hits }
}

// ---- ワーカーと結果の整形 ----

async function runWorker(ctx, file, message, transfer) {
  ctx.signal?.throwIfAborted()
  const start = performance.now()
  const worker = ctx.helpers.openWorker(file, ctx.signal)
  try {
    return await worker.run(message, transfer)
  } finally {
    worker.close()
    ctx.helpers.record?.('worker', performance.now() - start)
  }
}

async function addVision(ctx, label, imageA, imageB, alignment) {
  const { cvMode, pointsA = [], pointsB = [], threshold, roi } = ctx.step
  const result = await runWorker(ctx, './vision-worker.js', {
    a: pixelsOf(imageA),
    b: pixelsOf(imageB),
    options: { mode: cvMode, alignment, pointsA, pointsB, threshold, tolerance: 3, region: roi ?? null }
  })
  for (const [key, value] of Object.entries(result.metrics ?? {})) {
    if (Array.isArray(value) && value.some(item => item && typeof item === 'object')) continue
    if (value && typeof value === 'object' && !Array.isArray(value)) addFields(ctx, `${label}：${key}`, value)
    else addRow(ctx, `${label}：${key}`, value)
  }
  const legend = [result.legend ?? []].flat()
    .map(item => typeof item === 'string'
      ? item
      : Object.values(item ?? {}).filter(value => typeof value !== 'object').join(' '))
    .filter(Boolean)
  if (legend.length) addRow(ctx, `${label}：凡例`, legend.join('、'))
  addWarnings(ctx, result)
  addImage(ctx, `${label}の差`, toCanvas(result.image))
  ctx.data[label] = { metrics: result.metrics, legend: result.legend }
}

function addRow(ctx, label, value, unit = '') {
  let shown = value ?? null
  if (typeof shown === 'number' && !Number.isFinite(shown)) shown = null
  if (typeof shown === 'boolean') shown = shown ? 'あり' : 'なし'
  if (shown !== null && typeof shown === 'object') shown = JSON.stringify(jsonSafe(shown))
  ctx.rows.push({ label: String(label), value: shown, unit: String(unit ?? '') })
}

// 入れ子の集計値を表の行に展開する。配列や座標の標本は data 側にだけ残す。
function addFields(ctx, prefix, fields) {
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (['id', 'name', 'sample', 'bounds'].includes(key) || Array.isArray(value)) continue
    const [label, unit, factor] = FIELDS[key] ?? [key, '', 1]
    if (value && typeof value === 'object') addFields(ctx, `${prefix}：${label}`, value)
    else addRow(ctx, `${prefix}：${label}`, typeof value === 'number' ? value * factor : value, unit)
  }
}

function addResult(ctx, result) {
  for (const row of result.rows ?? []) addRow(ctx, row.label, row.value, row.unit)
  addWarnings(ctx, result)
}

function addWarnings(ctx, result) {
  ctx.warnings.push(...[result.warnings ?? [], result.warning ?? []].flat().filter(Boolean).map(String))
}

// 変換は後から行う場合があるため、渡した後のキャンバスには描き込まないこと。
function addImage(ctx, label, canvas) {
  const image = { label, url: '' }
  ctx.images.push(image)
  if (ctx.encoder) {
    ctx.encoder.add(image, canvas)
    return
  }
  const start = performance.now()
  image.url = canvas.toDataURL('image/png')
  ctx.helpers.record?.('encode', performance.now() - start)
}

// PNGへの変換を並行して進める。並びは addImage の順に保ち、失敗も先の画像から報告する。
function createEncoder(signal, helpers) {
  const jobs = []
  const waiting = []
  let active = 0
  const next = () => {
    while (active < ENCODE_LIMIT && waiting.length) {
      active++
      waiting.shift()().then(() => {
        active--
        next()
      })
    }
  }
  const encode = async (image, canvas) => {
    signal?.throwIfAborted()
    const start = performance.now()
    image.url = await pngUrl(canvas)
    helpers.record?.('encode', performance.now() - start)
  }
  return {
    add(image, canvas) {
      const job = new Promise((resolve, reject) => {
        waiting.push(() => encode(image, canvas).then(resolve, reject))
      })
      // 結果は finish でまとめて確かめる。
      job.catch(() => {})
      jobs.push(job)
      next()
    },
    async finish() {
      const failed = (await Promise.allSettled(jobs)).find(({ status }) => status === 'rejected')
      if (failed) throw failed.reason
    },
    cancel() {
      waiting.length = 0
    }
  }
}

async function pngUrl(canvas) {
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
  if (!blob) fail('画像をPNGに変換できません。')
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error ?? new Error('PNG画像を読み取れません。'))
    reader.readAsDataURL(blob)
  })
}

function jsonSafe(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (!value || typeof value !== 'object') return value
  if (value instanceof Uint8ClampedArray || value instanceof ArrayBuffer) return undefined
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return Array.from(value, item => jsonSafe(item) ?? null)
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'heat' && key !== 'image')
    .map(([key, item]) => [key, jsonSafe(item)]))
}

// ---- 画像 ----

function captureA(ctx, mode = ctx.step.mode, list = ctx.target, extra = {}) {
  return capture(ctx, ctx.a, ctx.viewA, mode, list, extra)
}

function captureB(ctx, mode = ctx.step.mode, list = ctx.targetB) {
  return capture(ctx, ctx.b, ctx.viewB, mode, list)
}

async function capture(ctx, panel, camera, mode, list, extra = {}) {
  ctx.signal?.throwIfAborted()
  const { size } = ctx
  const options = { ...camera, ids: idsOf(list), mode, light: ctx.step.light, size, ...extra }
  const record = (name, value) => ctx.helpers.record?.(name, value)
  const start = performance.now()
  const source = ctx.helpers.fast === true
    ? await shootAsync(panel, options, record)
    : shoot(panel, options)
  record('render', performance.now() - start)
  ctx.signal?.throwIfAborted()
  const canvas = whiteCanvas(size)
  canvas.getContext('2d').drawImage(source, 0, 0, size, size)
  return canvas
}

function whiteCanvas(width, height = width) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const g = canvas.getContext('2d', { willReadFrequently: true })
  g.fillStyle = '#fff'
  g.fillRect(0, 0, width, height)
  return canvas
}

function pixelsOf(canvas) {
  return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)
}

function toCanvas({ width, height, data }) {
  const canvas = whiteCanvas(width, height)
  canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(data), width, height), 0, 0)
  return canvas
}

function drawHeat(base, samples, tolerance) {
  const size = base.width
  const canvas = whiteCanvas(size)
  const g = canvas.getContext('2d')
  g.drawImage(base, 0, 0)
  const points = samples
    .map(([x, y, distance]) => [x, y, Math.abs(distance)])
    .filter(point => point.every(Number.isFinite))
    .sort((first, second) => first[2] - second[2])
  const limit = Math.max(tolerance * 2, points.at(-1)?.[2] ?? 0) || 1
  const color = distance => `hsl(${240 * (1 - Math.min(1, distance / limit))} 90% 45%)`
  for (const [x, y, distance] of points) {
    g.fillStyle = color(distance)
    g.fillRect(x - 1.5, y - 1.5, 3, 3)
  }
  const width = size - 24
  g.fillStyle = 'rgba(255, 255, 255, 0.9)'
  g.fillRect(0, size - 40, size, 40)
  for (let x = 0; x < width; x++) {
    g.fillStyle = color((x / width) * limit)
    g.fillRect(12 + x, size - 34, 1, 10)
  }
  g.fillStyle = '#222'
  g.font = '12px sans-serif'
  g.fillText('0 mm', 12, size - 9)
  g.textAlign = 'center'
  g.fillText(`許容値 ${tolerance} mm`, size / 2, size - 9)
  g.textAlign = 'right'
  g.fillText(`${limit.toFixed(2)} mm`, size - 12, size - 9)
  return canvas
}

// ---- 参照画像 ----

async function loadReference(url, size) {
  const type = ['png', 'jpeg'].find(name =>
    typeof url === 'string' && url.startsWith(`data:image/${name};base64,`))
  if (!type) fail('参照画像は PNG または JPEG のデータURLで指定してください。')
  const encoded = url.slice(url.indexOf(',') + 1)
  if (encoded.length > Math.ceil(MAX_REFERENCE_BYTES / 3) * 4) fail('参照画像は 10MB 以下にしてください。')
  let bytes
  try {
    bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0))
  } catch {
    fail('参照画像の base64 を読み取れません。')
  }
  if (bytes.length > MAX_REFERENCE_BYTES) fail('参照画像は 10MB 以下にしてください。')
  const signature = type === 'png' ? [0x89, 0x50, 0x4e, 0x47] : [0xff, 0xd8, 0xff]
  if (!signature.every((byte, i) => bytes[i] === byte)) fail('参照画像の内容が形式と一致しません。')

  const image = new Image()
  image.src = url
  await image.decode().catch(() => fail('参照画像を読み込めません。'))
  const { naturalWidth: width, naturalHeight: height } = image
  if (!width || !height || width * height > MAX_REFERENCE_PIXELS) fail('参照画像の画素数が不正です。')
  const scale = size / Math.max(width, height)
  const box = [(size - width * scale) / 2, (size - height * scale) / 2, width * scale, height * scale]
  const canvas = whiteCanvas(size)
  canvas.getContext('2d').drawImage(image, ...box)
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const digest = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')
  return { canvas, box, digest }
}

// 位置合わせはここで焼き込み、比較ワーカーには「なし」を渡して二重適用を防ぐ。
// 変換はワーカーの表示用 metrics に頼らず、同じ方式（回転・等倍率・移動）で求める。
function alignReference(ctx, imageA) {
  const { canvas: source, box } = ctx.reference
  const { alignment, pointsA, pointsB } = ctx.step
  if (alignment === 'none') return { canvas: source, label: '参照' }
  const fit = alignment === 'points'
    ? fitPoints(pointsA, pointsB)
    : fitBoxes(edgeBox(imageA, [0, 0, ctx.size, ctx.size]), edgeBox(source, box))
  const canvas = whiteCanvas(ctx.size)
  const g = canvas.getContext('2d')
  g.setTransform(fit.c, fit.s, -fit.s, fit.c, fit.tx, fit.ty)
  g.drawImage(source, 0, 0)
  if (alignment === 'auto') ctx.warnings.push('自動位置合わせは輪郭の範囲による推定です。背景や余白の影響を確認してください。')
  ctx.data.referenceTransform = fit
  return { canvas, label: '参照（位置合わせ済み）' }
}

function fitPoints(pointsA, pointsB) {
  const mean = (list, i) => list.reduce((sum, point) => sum + point[i], 0) / list.length
  const [ax, ay, bx, by] = [mean(pointsA, 0), mean(pointsA, 1), mean(pointsB, 0), mean(pointsB, 1)]
  let dot = 0
  let cross = 0
  let norm = 0
  pointsB.forEach(([x, y], i) => {
    const [u, v, p, q] = [x - bx, y - by, pointsA[i][0] - ax, pointsA[i][1] - ay]
    dot += u * p + v * q
    cross += u * q - v * p
    norm += u * u + v * v
  })
  const c = dot / norm
  const s = cross / norm
  if (!(Math.hypot(c, s) > 1e-6)) fail('対応点が重なっているため、位置合わせできません。')
  return { c, s, tx: ax - c * bx + s * by, ty: ay - s * bx - c * by }
}

function fitBoxes(boxA, boxB) {
  const c = Math.sqrt((boxA.width * boxA.height) / (boxB.width * boxB.height))
  return { c, s: 0, tx: boxA.x - c * boxB.x, ty: boxA.y - c * boxB.y }
}

// 明るさの変化がある範囲。貼り付けた画像の外枠は輪郭として数えない。
function edgeBox(canvas, [left, top, width, height]) {
  const { data, width: stride } = pixelsOf(canvas)
  const light = (x, y) => {
    const i = (y * stride + x) * 4
    return data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114
  }
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity]
  for (let y = Math.ceil(top) + 2; y < Math.floor(top + height) - 3; y++) {
    for (let x = Math.ceil(left) + 2; x < Math.floor(left + width) - 3; x++) {
      const here = light(x, y)
      if (Math.max(Math.abs(here - light(x + 1, y)), Math.abs(here - light(x, y + 1))) < 30) continue
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
    }
  }
  if (!(maxX > minX && maxY > minY)) fail('自動位置合わせに使える輪郭が見つかりません。')
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2, width: maxX - minX, height: maxY - minY }
}
