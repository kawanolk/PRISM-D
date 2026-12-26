// ===== FILE: inspection-detail.js =====
// 比較結果の 1 角度を拡大し、線の途切れ・二重線・急な曲がりを調べる独立ダイアログ。
const SIZE = 512
const FULL = [0, 0, SIZE, SIZE]
const MIN_ROI = 8
const ABORT = Symbol('abort')

const HIT_TYPES = {
  gap: { label: '途切れ', unit: 'px', color: '#ff0000' },
  double: { label: '二重線', unit: 'px', color: '#00d2ff' },
  turn: { label: '急な曲がり', unit: '°', color: '#ff8c00' },
  deviation: { label: 'A・B 線のずれ', unit: 'px', color: '#e600e6' }
}
const LINE_LEGEND = '赤: 途切れ / 水色: 二重線 / 橙: 急な曲がり / 赤紫: A・B 線のずれ (いずれも候補)'
const LINE_LABELS = {
  gaps: ['途切れ候補', '件'],
  doubles: ['二重線候補', '件'],
  turns: ['急な曲がり候補', '件'],
  maxTurn: ['最大の曲がり', '°'],
  roughness: ['線のがたつき', 'px'],
  samples: ['断面の測定数', '点'],
  meanDistance: ['A・B 線間の平均距離', 'px'],
  maxDistance: ['A・B 線間の最大距離', 'px']
}
const MODE_LABELS = { edges: '輪郭の差', distance: '輪郭の距離', overlay: '重ね合わせ', curve: '曲線の差' }

const style = `
#inspection-detail { box-sizing: border-box; width: min(1240px, 96vw); max-width: none; height: 94vh; height: 94dvh; max-height: none; margin: auto; padding: 0; overflow: hidden; color: #d5dde4; background: #11161c; border: 1px solid #2c3944; border-radius: 14px; box-shadow: 0 24px 80px #000a; font: 14px/1.6 system-ui, sans-serif; }
#inspection-detail[open] { display: flex; flex-direction: column; }
#inspection-detail::backdrop { background: #05080bcc; }
#inspection-detail * { box-sizing: border-box; }
#inspection-detail [hidden] { display: none !important; }
#inspection-detail header, #inspection-detail footer { position: static; inset: auto; display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: 10px; width: auto; height: auto; min-height: 0; max-height: none; margin: 0; padding: 12px 18px; overflow: visible; color: #d5dde4; background: #161d25; }
#inspection-detail header { border-bottom: 1px solid #2c3944; }
#inspection-detail footer { position: sticky; bottom: 0; z-index: 1; justify-content: flex-end; border-top: 1px solid #2c3944; }
#inspection-detail h2 { flex: 1; min-width: 0; margin: 0; color: #f0f5f8; font-size: 17px; line-height: 1.4; overflow-wrap: anywhere; }
#inspection-detail h3 { margin: 0 0 8px; color: #62d9ee; font-size: 14px; }
#inspection-detail .body { flex: 1; min-height: 0; padding: 16px 18px; overflow: auto; }
#inspection-detail section, #inspection-detail fieldset { position: static; display: block; container-type: normal; width: auto; min-width: 0; height: auto; min-height: 0; max-height: none; margin: 0 0 16px; padding: 14px; overflow: visible; color: #d5dde4; background: #171f27; border: 1px solid #26323c; border-radius: 10px; }
#inspection-detail p { margin: 6px 0; color: inherit; }
#inspection-detail :is(li, span) { color: inherit; }
#inspection-detail .note { color: #9aa8b4; font-size: 12px; }
#inspection-detail .warn { color: #ffd07a; }
#inspection-detail .status { flex: 1; min-width: 180px; max-height: 4.8em; margin: 0; overflow: auto; overflow-wrap: anywhere; }
#inspection-detail .status.error { color: #ff9c9c; }
#inspection-detail .pair, #inspection-detail .zoom { display: grid; gap: 12px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
#inspection-detail figure { min-width: 0; margin: 0; }
#inspection-detail figcaption { margin: 0 0 4px; padding: 0; color: #e3eaf0; font-size: 12px; text-align: left; overflow-wrap: anywhere; }
#inspection-detail canvas { display: block; width: 100%; height: auto; background: #fff; border-radius: 6px; }
#inspection-detail .pair canvas { max-width: 512px; margin: 0 auto; cursor: crosshair; }
#inspection-detail [data-r="pickA"] { touch-action: none; }
#inspection-detail .row { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; margin-top: 10px; }
#inspection-detail label { display: grid; gap: 3px; width: auto; height: auto; margin: 0; padding: 0; color: #c6d1da; font-size: 12px; line-height: 1.5; }
#inspection-detail label.check { display: flex; align-items: center; gap: 6px; min-height: 34px; }
#inspection-detail input, #inspection-detail select, #inspection-detail button { width: auto; height: auto; min-height: 34px; margin: 0; padding: 5px 10px; color: #e3eaf0; background: #0f151b; border: 1px solid #3a4955; border-radius: 7px; font: inherit; }
#inspection-detail input[type="number"] { width: 92px; }
#inspection-detail input[type="file"] { max-width: 270px; }
#inspection-detail input[type="checkbox"] { min-height: 0; width: 17px; height: 17px; accent-color: #35c6df; }
#inspection-detail select { max-width: 100%; }
#inspection-detail button { cursor: pointer; background: #202b35; }
#inspection-detail button:hover:not(:disabled) { border-color: #62d9ee; }
#inspection-detail button.primary { color: #041418; background: #4bd0e6; border-color: #4bd0e6; font-weight: 700; }
#inspection-detail :disabled { cursor: not-allowed; opacity: .5; }
#inspection-detail :focus-visible { outline: 2px solid #62d9ee; outline-offset: 2px; }
#inspection-detail dl { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 8px; margin: 8px 0; }
#inspection-detail dl div { padding: 7px 10px; background: #10161c; border-radius: 7px; }
#inspection-detail dt { color: #9aa8b4; font-size: 11px; }
#inspection-detail dd { margin: 0; color: #e3eaf0; overflow-wrap: anywhere; }
#inspection-detail ul { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 8px 0; padding: 0; color: #e3eaf0; list-style: none; }
#inspection-detail li { margin: 0; padding: 0; }
#inspection-detail .hits { max-height: 220px; overflow: auto; }
#inspection-detail .swatch { display: inline-block; width: 11px; height: 11px; margin-right: 6px; border-radius: 3px; }
@media (max-width: 560px) {
  #inspection-detail .pair, #inspection-detail .zoom { grid-template-columns: minmax(0, 1fr); }
  #inspection-detail .body { padding: 10px; }
  #inspection-detail header, #inspection-detail footer { gap: 8px; padding: 8px 10px; }
  #inspection-detail .status { flex: 1 1 100%; min-width: 0; max-height: 3.2em; }
}
`

const markup = `
<header>
  <h2 data-r="title" id="inspection-detail-title"></h2>
  <button type="button" data-r="close">閉じる</button>
</header>
<div class="body">
  <fieldset data-r="controls">
    <h3>1. 範囲と対応点</h3>
    <p class="note">A の上をドラッグすると検査範囲を選べます。A と B の同じ場所を順にクリックすると、対応点を 2〜3 組追加できます。</p>
    <div class="pair">
      <figure><figcaption data-r="nameA"></figcaption><canvas data-r="pickA" width="512" height="512" role="img" aria-label="画像 A。ドラッグで検査範囲を選択"></canvas></figure>
      <figure data-r="figureB"><figcaption data-r="nameB"></figcaption><canvas data-r="pickB" width="512" height="512" role="img" aria-label="画像 B。クリックで対応点を追加"></canvas></figure>
    </div>
    <div class="row">
      <label>範囲 X<input type="number" data-r="roiX" min="0" max="504" step="1"></label>
      <label>範囲 Y<input type="number" data-r="roiY" min="0" max="504" step="1"></label>
      <label>幅<input type="number" data-r="roiW" min="8" max="512" step="1"></label>
      <label>高さ<input type="number" data-r="roiH" min="8" max="512" step="1"></label>
      <button type="button" data-r="clearRoi">範囲を解除</button>
      <button type="button" data-r="undoPoint">対応点を 1 つ取り消す</button>
      <button type="button" data-r="clearPoints">対応点をすべて消す</button>
    </div>
    <div class="row">
      <label>B を設定画に差し替え<input type="file" data-r="file" accept="image/png,image/jpeg,image/webp"></label>
      <button type="button" data-r="resetB" hidden>元の B に戻す</button>
      <label class="check"><input type="checkbox" data-r="flip">B を左右反転</label>
    </div>
    <h3 style="margin-top:18px">2. 解析条件</h3>
    <div class="row">
      <label>A・B の表示<select data-r="mode"></select></label>
      <label>位置合わせ<select data-r="alignment"><option value="none">なし</option><option value="auto">自動</option><option value="points">対応点 (2〜3 組)</option></select></label>
      <label>許容距離 (px)<input type="number" data-r="tolerance" min="1" max="32" step="1" value="3"></label>
      <label>線の濃さの下限<input type="number" data-r="threshold" min="1" max="255" step="1" value="96"></label>
      <label>途切れの最大長 (px)<input type="number" data-r="gap" min="1" max="24" step="1" value="8"></label>
      <label>二重線の最大間隔 (px)<input type="number" data-r="spacing" min="1" max="40" step="1" value="8"></label>
      <label>曲がりの測定半径 (px)<input type="number" data-r="radius" min="2" max="24" step="1" value="6"></label>
    </div>
    <p class="note">「線の濃さの下限」を小さくすると薄い線も拾い、大きくすると濃い線だけを調べます。</p>
    <div class="row" data-r="historyRow" hidden>
      <label>この角度の過去の解析<select data-r="history"></select></label>
      <button type="button" data-r="restore">条件を復元</button>
    </div>
  </fieldset>
  <section>
    <h3>3. 拡大比較</h3>
    <div class="zoom">
      <figure><figcaption>A</figcaption><canvas data-r="zoomA" role="img" aria-label="A の拡大"></canvas></figure>
      <figure data-r="zoomFigureB"><figcaption data-r="zoomNameB">B</figcaption><canvas data-r="zoomB" role="img" aria-label="B の拡大"></canvas></figure>
      <figure data-r="zoomFigureDiff"><figcaption>差分</figcaption><canvas data-r="zoomDiff" role="img" aria-label="差分の拡大"></canvas></figure>
      <figure><figcaption>線検出 (A)</figcaption><canvas data-r="zoomLines" role="img" aria-label="線検出結果の拡大"></canvas></figure>
    </div>
    <div class="row"><button type="button" data-r="resetView" hidden>検査範囲全体に戻す</button></div>
  </section>
  <section data-r="result" hidden>
    <h3>4. 結果</h3>
    <p class="note">検出結果は候補です。拡大画像で意図した線かどうかを確認してください。</p>
    <p class="warn" data-r="warning" hidden></p>
    <ul data-r="legend"></ul>
    <h3>線の測定値</h3><dl data-r="lineMetrics"></dl>
    <div data-r="cvBlock"><h3>A・B の比較値</h3><dl data-r="cvMetrics"></dl></div>
    <h3>候補の位置 (選ぶと拡大)</h3><ul class="hits" data-r="hits"></ul>
  </section>
</div>
<footer>
  <p class="status" data-r="status" role="status" aria-live="polite"></p>
  <button type="button" data-r="savePng" disabled>注釈付き PNG</button>
  <button type="button" data-r="saveJson" disabled>JSON</button>
  <button type="button" data-r="cancel" hidden>中止</button>
  <button type="button" class="primary" data-r="run" disabled>解析する</button>
</footer>
`

const spawn = {
  vision: () => new Worker(new URL('./vision-worker.js', import.meta.url)),
  metrics: () => new Worker(new URL('./inspection-metrics.js', import.meta.url))
}

function makeCanvas(draw) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = SIZE
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, SIZE, SIZE)
  if (draw) draw(ctx)
  return canvas
}

async function loadCanvas(blob) {
  const bitmap = await createImageBitmap(blob)
  try {
    const scale = Math.min(SIZE / bitmap.width, SIZE / bitmap.height)
    const w = bitmap.width * scale, h = bitmap.height * scale
    return makeCanvas(ctx => {
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(bitmap, (SIZE - w) / 2, (SIZE - h) / 2, w, h)
    })
  } finally {
    bitmap.close()
  }
}

const pixelsOf = canvas => canvas.getContext('2d').getImageData(0, 0, SIZE, SIZE)

function canvasOf(imageData) {
  const layer = document.createElement('canvas')
  layer.width = imageData.width
  layer.height = imageData.height
  layer.getContext('2d').putImageData(imageData, 0, 0)
  return makeCanvas(ctx => ctx.drawImage(layer, 0, 0, SIZE, SIZE))
}

function flipCanvas(source) {
  return makeCanvas(ctx => {
    ctx.setTransform(-1, 0, 0, 1, SIZE, 0)
    ctx.drawImage(source, 0, 0)
  })
}

// 解析ワーカーが返した倍率・回転・移動を使い、B を A の座標へ重ねる。
function alignCanvas(source, alignment, metrics) {
  if (alignment === 'none') return source
  const read = key => {
    const value = Number(metrics?.[key] ?? NaN)
    if (!Number.isFinite(value)) throw new Error('位置合わせの結果を読み取れませんでした')
    return value
  }
  const scale = read('B の倍率 (倍)')
  const angle = read('B の回転 (度)') * Math.PI / 180
  const c = scale * Math.cos(angle), s = scale * Math.sin(angle)
  // OpenCV は画素の中心、Canvas は画素の端を基準にするため 0.5px 分を補正する。
  const tx = read('B の平行移動 X (px)') + (1 - c + s) / 2
  const ty = read('B の平行移動 Y (px)') + (1 - s - c) / 2
  return makeCanvas(ctx => {
    ctx.setTransform(c, s, -s, c, tx, ty)
    ctx.drawImage(source, 0, 0)
  })
}

function drawRoi(ctx, roi, dashed) {
  const [x, y, w, h] = roi
  ctx.save()
  ctx.fillStyle = 'rgba(8, 16, 22, .35)'
  ctx.beginPath()
  ctx.rect(0, 0, SIZE, SIZE)
  ctx.rect(x, y, w, h)
  ctx.fill('evenodd')
  ctx.strokeStyle = '#00a9c7'
  ctx.lineWidth = 2
  if (dashed) ctx.setLineDash([7, 5])
  ctx.strokeRect(x, y, w, h)
  ctx.restore()
}

function drawPoints(ctx, points) {
  ctx.save()
  ctx.font = 'bold 13px system-ui, sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  points.forEach(([x, y], index) => {
    const left = x > SIZE - 30 ? -15 : 15
    const top = y < 30 ? 15 : -15
    ctx.strokeStyle = '#d6176b'
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(x - 6, y + .5)
    ctx.lineTo(x + 7, y + .5)
    ctx.moveTo(x + .5, y - 6)
    ctx.lineTo(x + .5, y + 7)
    ctx.stroke()
    ctx.fillStyle = '#d6176b'
    ctx.beginPath()
    ctx.arc(x + left, y + top, 10, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#fff'
    ctx.fillText(String(index + 1), x + left, y + top)
  })
  ctx.restore()
}

// 制御文字や書字方向の指定を除き、長すぎる名前を短くして描画する。
function safeText(value, limit = 200) {
  const chars = Array.from(String(value ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim())
  return chars.length <= limit ? chars.join('') : `${chars.slice(0, limit - 1).join('')}…`
}

function drawZoom(canvas, source, [x, y, w, h]) {
  const scale = SIZE / Math.max(w, h)
  canvas.width = Math.max(1, Math.round(w * scale))
  canvas.height = Math.max(1, Math.round(h * scale))
  const ctx = canvas.getContext('2d')
  if (source) {
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(source, x, y, w, h, 0, 0, canvas.width, canvas.height)
    return
  }
  ctx.fillStyle = '#0d1217'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = '#8c9aa6'
  ctx.font = '24px system-ui, sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText('解析後に表示', canvas.width / 2, canvas.height / 2, canvas.width * .9)
}

function formatValue(value, unit = '') {
  if (value == null) return '—'
  if (typeof value === 'number') return `${Math.round(value * 100) / 100}${unit && ` ${unit}`}`
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

function fillMetrics(list, entries) {
  list.replaceChildren(...entries.map(([name, text]) => {
    const box = document.createElement('div')
    const term = document.createElement('dt'), value = document.createElement('dd')
    term.textContent = name
    value.textContent = text
    box.append(term, value)
    return box
  }))
}

function legendItem(label, color) {
  const item = document.createElement('li')
  if (color) {
    const swatch = document.createElement('span')
    swatch.className = 'swatch'
    swatch.style.backgroundColor = Array.isArray(color) ? `rgb(${color.slice(0, 3).join(',')})` : String(color)
    item.append(swatch)
  }
  item.append(String(label))
  return item
}

function legendItems(legend) {
  if (!legend) return []
  if (typeof legend === 'string') return [legendItem(legend)]
  if (!Array.isArray(legend)) return Object.entries(legend).map(([label, color]) => legendItem(label, color))
  return legend.map(entry => {
    if (Array.isArray(entry)) {
      const colorFirst = Array.isArray(entry[0]) || /^(#|rgb)/.test(String(entry[0]))
      return colorFirst ? legendItem(entry[1], entry[0]) : legendItem(entry[0], entry[1])
    }
    if (entry && typeof entry === 'object') return legendItem(entry.label ?? entry.text ?? entry.name ?? '', entry.color)
    return legendItem(entry)
  })
}

function download(blob, name) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

export function openDetail(frame, record, remember) {
  if (document.getElementById('inspection-detail')) return
  const returnFocus = document.activeElement
  const dialog = document.createElement('dialog')
  dialog.className = 'ix-dialog'
  dialog.id = 'inspection-detail'
  dialog.setAttribute('aria-labelledby', 'inspection-detail-title')
  dialog.innerHTML = markup
  const css = document.createElement('style')
  css.textContent = style
  dialog.append(css)

  const ui = {}
  for (const node of dialog.querySelectorAll('[data-r]')) ui[node.dataset.r] = node
  for (const [value, label] of Object.entries(MODE_LABELS)) ui.mode.add(new Option(label, value))

  const recordSettings = record?.settings || {}
  const view = frame.view || {}
  const [cellA, cellB] = frame.cells || []
  const titleOf = (cell, fallback) => cell?.info?.title || fallback
  const nameA = titleOf(cellA, 'A')
  const images = { a: null, original: null, rawB: null, b: null }
  const roiInputs = [ui.roiX, ui.roiY, ui.roiW, ui.roiH]
  const workers = {}
  let roi = null, points = [], reference = null, focusRect = null, drag = null
  let result = null, busy = false, closed = false, cancelJob = null

  const pointsOf = side => points.filter(p => p.side === side).map(p => [p.x, p.y])
  const nameB = () => reference || titleOf(cellB, 'B')
  const activeRoi = () => roi || FULL

  // B が画像ファイルのときだけ名前を返す。モデル同士の比較では null。
  function referenceFileName() {
    if (reference) return reference
    if (recordSettings.layout !== 'files') return null
    const pictures = Array.isArray(frame.images) ? frame.images : []
    const pictureName = pictures.find(picture => picture?.referenceName)?.referenceName
    return cellB?.info?.referenceName || pictureName || frame.referenceName ||
      recordSettings.referenceName || titleOf(cellB, 'B')
  }

  function say(text, isError = false) {
    ui.status.textContent = text
    ui.status.classList.toggle('error', isError)
  }

  function paintPicker(canvas, source, side, box) {
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, SIZE, SIZE)
    if (!source) return
    ctx.drawImage(source, 0, 0)
    if (box) drawRoi(ctx, box, side === 'b')
    drawPoints(ctx, pointsOf(side))
  }

  function paint(draft) {
    const hasB = Boolean(images.b)
    const box = draft || roi
    paintPicker(ui.pickA, images.a, 'a', box)
    paintPicker(ui.pickB, images.b, 'b', box)
    for (const node of [ui.figureB, ui.zoomFigureB, ui.zoomFigureDiff]) node.hidden = !hasB
    ui.nameA.textContent = `A: ${nameA}`
    ui.nameB.textContent = `B: ${nameB()}${reference ? ' (設定画)' : ''}`
    ui.zoomNameB.textContent = result?.aligned && result.detail.settings.alignment !== 'none' ? 'B (位置合わせ後)' : 'B'
    ui.flip.disabled = ui.mode.disabled = ui.alignment.disabled = ui.tolerance.disabled = !hasB
    ui.undoPoint.disabled = ui.clearPoints.disabled = !points.length
    ui.clearRoi.disabled = !roi
    ui.resetB.hidden = !reference
    ui.resetB.textContent = images.original ? '元の B に戻す' : '設定画を外す'
    ui.resetView.hidden = !focusRect
    const rect = focusRect || box || FULL
    drawZoom(ui.zoomA, images.a, rect)
    if (hasB) {
      drawZoom(ui.zoomB, result?.aligned || images.b, rect)
      drawZoom(ui.zoomDiff, result?.diff, rect)
    }
    drawZoom(ui.zoomLines, result?.lines, rect)
    if (!draft) activeRoi().forEach((value, i) => { roiInputs[i].value = value })
  }

  function refreshButtons() {
    ui.controls.disabled = busy
    ui.run.disabled = busy || !images.a
    ui.savePng.disabled = ui.saveJson.disabled = busy || !result
  }

  // 条件が変わったら、古い結果を残さない。
  function invalidate(message) {
    const hadResult = Boolean(result)
    result = null
    focusRect = null
    ui.result.hidden = true
    refreshButtons()
    paint()
    if (message) say(message)
    else if (hadResult) say('条件が変わりました。もう一度解析してください。')
  }

  function setBusy(value) {
    busy = value
    refreshButtons()
  }

  function setB(canvas) {
    images.rawB = canvas
    images.b = canvas && ui.flip.checked ? flipCanvas(canvas) : canvas
  }

  function stopWorkers() {
    for (const key of Object.keys(workers)) {
      workers[key].terminate()
      delete workers[key]
    }
  }

  function ask(kind, message) {
    return new Promise((resolve, reject) => {
      const worker = workers[kind] ||= spawn[kind]()
      const finish = (settle, value) => {
        worker.onmessage = worker.onerror = worker.onmessageerror = null
        cancelJob = null
        settle(value)
      }
      const crash = text => {
        stopWorkers()
        finish(reject, new Error(text))
      }
      cancelJob = () => {
        stopWorkers()
        finish(reject, ABORT)
      }
      worker.onmessage = ({ data }) => {
        if (!data || data.error) finish(reject, new Error(data?.error || '解析結果が空です'))
        else finish(resolve, data)
      }
      worker.onerror = event => {
        event.preventDefault()
        crash(`解析処理を実行できませんでした${event.message ? `: ${event.message}` : ''}`)
      }
      worker.onmessageerror = () => crash('解析結果を受け取れませんでした')
      worker.postMessage(message)
    })
  }

  function readInteger(input) {
    const value = Number(input.value), min = Number(input.min), max = Number(input.max)
    if (input.value === '' || !Number.isInteger(value) || value < min || value > max) {
      throw new Error(`「${input.parentElement.firstChild.textContent}」は ${min}〜${max} の整数で指定してください`)
    }
    return value
  }

  function readSettings() {
    const settings = {
      label: frame.label,
      target: recordSettings.target ?? '',
      pair: `${nameA}${images.b ? ` × ${nameB()}` : ''}`,
      layout: recordSettings.layout,
      // ワイヤーや光の比較では、共通設定ではなく実際に描画した条件を残す。
      material: cellA?.info?.mode ?? recordSettings.mode,
      light: cellA?.info?.light ?? recordSettings.light,
      yaw: view.yaw, pitch: view.pitch, focus: view.focus, span: view.span,
      titleA: nameA,
      titleB: images.b ? nameB() : null,
      reference,
      // 同じAの描画違いを比べるときは、画像が2枚あってもモデルBは使わない。
      compareB: Boolean(images.b && (reference || ['ab', 'files'].includes(recordSettings.layout))),
      roi: [...activeRoi()]
    }
    for (const key of ['threshold', 'gap', 'spacing', 'radius']) settings[key] = readInteger(ui[key])
    if (!images.b) return settings
    const referenceName = referenceFileName()
    Object.assign(settings, {
      referenceName,
      // 同じ B でも角度ごとに別ファイルになるため、角度名も識別値に含める。
      referenceId: referenceName ? `file:${frame.label || ''}:${referenceName}` : null,
      flip: ui.flip.checked,
      mode: ui.mode.value,
      cvMode: ui.mode.value,
      alignment: ui.alignment.value,
      tolerance: readInteger(ui.tolerance),
      pointsA: pointsOf('a'),
      pointsB: pointsOf('b')
    })
    if (settings.alignment === 'points') checkPoints(settings.pointsA, settings.pointsB)
    return settings
  }

  function checkPoints(a, b) {
    if (a.length !== b.length || a.length < 2) throw new Error('対応点を A・B それぞれ同じ数だけ、2〜3 組指定してください')
    const tooClose = list => list.some((p, i) => list.slice(i + 1).some(q => Math.hypot(p[0] - q[0], p[1] - q[1]) < 4))
    if (tooClose(a) || tooClose(b)) throw new Error('対応点どうしが近すぎます。離れた位置を選んでください')
  }

  async function analyse() {
    if (busy || !images.a) return
    let settings
    try {
      settings = readSettings()
    } catch (error) {
      say(error.message, true)
      return
    }
    invalidate()
    setBusy(true)
    ui.cancel.hidden = false
    try {
      const a = pixelsOf(images.a)
      let compared = null, aligned = null
      if (images.b) {
        say('A と B を比較しています…')
        const options = { mode: settings.mode, alignment: settings.alignment, tolerance: settings.tolerance, region: settings.roi }
        if (settings.alignment === 'points') Object.assign(options, { pointsA: settings.pointsA, pointsB: settings.pointsB })
        compared = await ask('vision', { a, b: pixelsOf(images.b), options })
        aligned = alignCanvas(images.b, settings.alignment, compared.metrics)
      }
      say('線を調べています…')
      const { threshold, gap, spacing, radius } = settings
      const request = { kind: 'lines', a, roi: settings.roi, threshold, gap, spacing, radius }
      if (aligned) request.b = pixelsOf(aligned)
      const answer = await ask('metrics', request)
      const warning = [compared?.warning, answer.warning].filter(Boolean).join(' / ')
      const detail = {
        type: 'inspection-detail', kind: 'detail', version: 1, models: record.models, createdAt: new Date().toISOString(),
        settings, metrics: answer.metrics, cvMetrics: compared?.metrics || null, hits: answer.hits, warning
      }
      result = {
        detail, aligned,
        diff: compared ? canvasOf(compared.image) : null,
        lines: canvasOf(new ImageData(answer.pixels, SIZE, SIZE))
      }
      showResult(compared?.legend)
      say(`解析が終わりました。候補は ${answer.metrics.gaps + answer.metrics.doubles + answer.metrics.turns} 件です。`)
      store(detail)
    } catch (error) {
      if (closed) return
      if (error === ABORT) say('解析を中止しました。')
      else say(error?.message || '解析に失敗しました', true)
    } finally {
      if (!closed) {
        ui.cancel.hidden = true
        setBusy(false)
        paint()
      }
    }
  }

  function store(detail) {
    try {
      if (!Array.isArray(record.details)) record.details = []
      record.details.push(detail)
      fillHistory()
      remember?.(detail)
    } catch (error) {
      say(`解析は終わりましたが、履歴に保存できませんでした: ${error?.message || error}`, true)
    }
  }

  function showResult(legend) {
    const { detail } = result
    ui.result.hidden = false
    // 色の凡例は下の一覧に出すため、画面の注意文からは省く。保存用の警告は変更しない。
    const shownWarning = String(detail.warning || '')
      .replaceAll(LINE_LEGEND, '')
      .split(/(?<=。)|\n/)
      .map(sentence => sentence.trim())
      .filter(sentence => /[^\s。]/.test(sentence) && !/赤.*水色/.test(sentence))
      .join('')
    ui.warning.hidden = !shownWarning
    ui.warning.textContent = shownWarning
    ui.legend.replaceChildren(
      ...Object.values(HIT_TYPES).map(type => legendItem(type.label, type.color)),
      ...legendItems(legend)
    )
    const lineEntries = Object.entries(LINE_LABELS).filter(([key]) => images.b || !key.endsWith('Distance'))
    fillMetrics(ui.lineMetrics, lineEntries.map(([key, [label, unit]]) => [label, formatValue(detail.metrics[key], unit)]))
    ui.cvBlock.hidden = !detail.cvMetrics
    fillMetrics(ui.cvMetrics, Object.entries(detail.cvMetrics || {}).map(([key, value]) => [key, formatValue(value)]))
    const items = detail.hits.map(hit => {
      const type = HIT_TYPES[hit.type]
      const item = document.createElement('li'), button = document.createElement('button')
      button.type = 'button'
      button.style.borderLeft = `5px solid ${type.color}`
      button.textContent = `${type.label} (${Math.round(hit.x)}, ${Math.round(hit.y)}) ${formatValue(hit.value, type.unit)}`
      button.addEventListener('click', () => focusHit(hit))
      item.append(button)
      return item
    })
    ui.hits.replaceChildren(...(items.length ? items : [legendItem('候補は見つかりませんでした')]))
  }

  function focusHit(hit) {
    const side = 72
    const start = value => Math.max(0, Math.min(SIZE - side, Math.round(value - side / 2)))
    focusRect = [start(hit.x), start(hit.y), side, side]
    paint()
    ui.zoomA.scrollIntoView({ block: 'nearest' })
  }

  function matchingDetails() {
    const key = s => JSON.stringify([s?.label, s?.yaw, s?.pitch, s?.focus, s?.span])
    const current = key({ label: frame.label, ...view })
    return (Array.isArray(record.details) ? record.details : []).filter(d => d?.kind === 'detail' && key(d.settings) === current)
  }

  function fillHistory() {
    const list = matchingDetails()
    ui.historyRow.hidden = !list.length
    ui.history.replaceChildren(...list.map((detail, index) => {
      const date = new Date(detail.createdAt).toLocaleString('ja-JP')
      return new Option(`${date} ${detail.settings.target || ''}`, String(index))
    }).reverse())
  }

  function restore() {
    const settings = matchingDetails()[Number(ui.history.value)]?.settings
    if (!settings) return
    const isFull = !settings.roi || settings.roi.every((value, i) => value === FULL[i])
    roi = isFull ? null : [...settings.roi]
    for (const key of ['threshold', 'gap', 'spacing', 'radius', 'tolerance', 'mode']) {
      if (settings[key] != null) ui[key].value = settings[key]
    }
    const sameB = Boolean(images.b) && settings.titleB === nameB() && (settings.reference || null) === reference
    points = []
    if (sameB) {
      ui.flip.checked = Boolean(settings.flip)
      setB(images.rawB)
      ui.alignment.value = settings.alignment || 'none'
      const pointsA = settings.pointsA || [], pointsB = settings.pointsB || []
      for (let i = 0; i < Math.max(pointsA.length, pointsB.length); i++) {
        if (pointsA[i]) points.push({ side: 'a', x: pointsA[i][0], y: pointsA[i][1] })
        if (pointsB[i]) points.push({ side: 'b', x: pointsB[i][0], y: pointsB[i][1] })
      }
    } else if (ui.alignment.value === 'points') {
      ui.alignment.value = 'none'
    }
    const missing = settings.titleB && !sameB
    invalidate(missing
      ? `範囲と数値を復元しました。B が当時の「${settings.titleB}」と異なるため、反転と位置合わせは復元していません。`
      : '条件を復元しました。「解析する」を押すと再現できます。')
  }

  function addPoint(side, [x, y]) {
    if (!images.b) return
    if (pointsOf(side).length >= 3) {
      say(`${side.toUpperCase()} の対応点は 3 つまでです。`, true)
      return
    }
    points.push({ side, x, y })
    ui.alignment.value = 'points'
    invalidate(`対応点: A ${pointsOf('a').length} 個 / B ${pointsOf('b').length} 個`)
  }

  function spot(canvas, event) {
    const box = canvas.getBoundingClientRect()
    const place = (value, length) => Math.max(0, Math.min(SIZE - 1, Math.floor(value / length * SIZE)))
    return [place(event.clientX - box.left, box.width), place(event.clientY - box.top, box.height)]
  }

  function dragBox(event) {
    const [x, y] = spot(ui.pickA, event), [sx, sy] = drag.start
    return [Math.min(x, sx), Math.min(y, sy), Math.abs(x - sx) + 1, Math.abs(y - sy) + 1]
  }

  ui.pickA.addEventListener('pointerdown', event => {
    if (busy || !images.a || event.button !== 0 || drag) return
    drag = { id: event.pointerId, start: spot(ui.pickA, event) }
    ui.pickA.setPointerCapture(event.pointerId)
  })
  ui.pickA.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return
    const box = dragBox(event)
    if (Math.max(box[2], box[3]) > 5) paint(box)
  })
  ui.pickA.addEventListener('pointerup', event => {
    if (!drag || drag.id !== event.pointerId) return
    const box = dragBox(event), start = drag.start
    drag = null
    if (Math.max(box[2], box[3]) <= 5) {
      paint()
      addPoint('a', start)
    } else if (Math.min(box[2], box[3]) < MIN_ROI) {
      paint()
      say(`範囲は縦横とも ${MIN_ROI}px 以上で選んでください。`, true)
    } else {
      roi = box
      invalidate(`検査範囲を ${box[2]}×${box[3]}px に設定しました。`)
    }
  })
  ui.pickA.addEventListener('pointercancel', () => {
    drag = null
    paint()
  })
  ui.pickB.addEventListener('click', event => {
    if (!busy) addPoint('b', spot(ui.pickB, event))
  })

  for (const input of roiInputs) {
    input.addEventListener('change', () => {
      const [x, y, w, h] = roiInputs.map(node => Math.round(Number(node.value)) || 0)
      const left = Math.max(0, Math.min(SIZE - MIN_ROI, x)), top = Math.max(0, Math.min(SIZE - MIN_ROI, y))
      const width = Math.max(MIN_ROI, Math.min(SIZE - left, w)), height = Math.max(MIN_ROI, Math.min(SIZE - top, h))
      roi = width === SIZE && height === SIZE ? null : [left, top, width, height]
      invalidate()
    })
  }
  for (const key of ['mode', 'alignment', 'tolerance', 'threshold', 'gap', 'spacing', 'radius']) {
    ui[key].addEventListener('input', () => invalidate())
  }
  ui.clearRoi.addEventListener('click', () => {
    roi = null
    invalidate('検査範囲を解除しました。')
  })
  ui.undoPoint.addEventListener('click', () => {
    points.pop()
    invalidate('最後の対応点を取り消しました。')
  })
  ui.clearPoints.addEventListener('click', () => {
    points = []
    invalidate('対応点をすべて消しました。')
  })
  ui.flip.addEventListener('change', () => {
    setB(images.rawB)
    points = points.map(p => p.side === 'b' ? { ...p, x: SIZE - 1 - p.x } : p)
    invalidate()
  })
  ui.file.addEventListener('change', async () => {
    const file = ui.file.files[0]
    ui.file.value = ''
    if (!file || busy) return
    setBusy(true)
    say('設定画を読み込んでいます…')
    try {
      const canvas = await loadCanvas(file)
      if (closed) return
      reference = file.name
      setB(canvas)
      points = points.filter(p => p.side === 'a')
      invalidate('B を設定画に差し替えました。')
    } catch {
      if (!closed) say('画像を読み込めませんでした。PNG・JPEG・WebP を選んでください。', true)
    } finally {
      if (!closed) setBusy(false)
    }
  })
  ui.resetB.addEventListener('click', () => {
    reference = null
    setB(images.original)
    points = points.filter(p => p.side === 'a')
    invalidate(images.original ? '元の B に戻しました。' : '設定画を外しました。')
  })
  ui.resetView.addEventListener('click', () => {
    focusRect = null
    paint()
  })
  ui.restore.addEventListener('click', restore)
  ui.run.addEventListener('click', analyse)
  ui.cancel.addEventListener('click', () => cancelJob?.())
  ui.close.addEventListener('click', () => dialog.close())

  const fileName = extension => `detail-${result.detail.createdAt.replace(/[:.]/g, '-')}.${extension}`
  ui.saveJson.addEventListener('click', () => {
    if (result) download(new Blob([JSON.stringify(result.detail, null, 2)], { type: 'application/json' }), fileName('json'))
  })
  ui.savePng.addEventListener('click', () => {
    if (!result) return
    const name = fileName('png')
    renderSheet().toBlob(blob => {
      if (blob) download(blob, name)
      else if (!closed) say('PNG を作成できませんでした。', true)
    }, 'image/png')
  })

  function renderSheet() {
    const { detail, aligned, diff, lines } = result
    const { settings, metrics } = detail
    const panels = [['A', images.a, settings.pointsA]]
    if (aligned) panels.push([settings.alignment === 'none' ? 'B' : 'B (位置合わせ後)', aligned], [`差分: ${MODE_LABELS[settings.mode]}`, diff])
    panels.push(['線検出 (A)', lines])
    const pad = 24, caption = 30, top = 122
    const sheet = document.createElement('canvas')
    sheet.width = 1920
    sheet.height = 1080
    const size = Math.min(540, Math.floor((sheet.width - pad * (panels.length + 1)) / panels.length))
    const ctx = sheet.getContext('2d')
    ctx.fillStyle = '#11161c'
    ctx.fillRect(0, 0, sheet.width, sheet.height)
    const write = (text, x, y, font = '18px system-ui, sans-serif', color = '#d5dde4', maxWidth = sheet.width - x - pad) => {
      ctx.font = font
      ctx.fillStyle = color
      ctx.fillText(safeText(text), x, y, maxWidth)
    }
    const modelText = (side, model) => {
      if (!model) return ''
      const id = model.id == null ? '' : `（ID ${safeText(model.id, 24)}）`
      return `${side}: ${safeText(model.name || '名称なし', 60)}${id}`
    }
    const textB = settings.referenceName
      ? `B: ${safeText(settings.referenceName, 60)}（画像）`
      : modelText('B', detail.models?.b)
    const modelLine = [modelText('A', detail.models?.a), aligned ? textB : ''].filter(Boolean).join('   ')
    const heading = [
      safeText(settings.label || '詳細解析', 40),
      safeText(settings.pair, 90),
      `対象: ${safeText(settings.target || '全体', 40)}`
    ].join('  ')
    write(heading, pad, 42, 'bold 26px system-ui, sans-serif')
    write(modelLine, pad, 74, undefined, '#9aa8b4')

    // 上段は検査範囲の拡大。対応点も同じ倍率で移し、位置を揃える。
    const [roiX, roiY, roiW, roiH] = settings.roi
    const left = (sheet.width - panels.length * size - (panels.length - 1) * pad) / 2
    panels.forEach(([label, source, marks], index) => {
      const x = left + index * (size + pad)
      const zoom = document.createElement('canvas')
      drawZoom(zoom, source, settings.roi)
      if (marks) {
        const scaleX = zoom.width / roiW, scaleY = zoom.height / roiH
        drawPoints(zoom.getContext('2d'), marks.map(([px, py]) => [(px - roiX) * scaleX, (py - roiY) * scaleY]))
      }
      const w = zoom.width * size / SIZE, h = zoom.height * size / SIZE
      write(`${label}（範囲を拡大）`, x, top - 10, undefined, '#62d9ee', size)
      ctx.fillStyle = '#0d1217'
      ctx.fillRect(x, top, size, size)
      ctx.drawImage(zoom, x + (size - w) / 2, top + (size - h) / 2, w, h)
    })

    // 下段は全体の中での位置と、数値の要約。
    const lower = top + size + pad
    const thumb = sheet.height - pad - lower - caption
    const overviews = panels.filter(([, source]) => source === images.a || source === aligned)
    overviews.forEach(([label, source, marks], index) => {
      const x = pad + index * (thumb + pad)
      write(`${label}（全体と検査範囲）`, x, lower + 20, undefined, '#62d9ee', thumb)
      ctx.save()
      ctx.translate(x, lower + caption)
      ctx.scale(thumb / SIZE, thumb / SIZE)
      ctx.drawImage(source, 0, 0)
      drawRoi(ctx, settings.roi, false)
      if (marks) drawPoints(ctx, marks)
      ctx.restore()
    })

    const summary = Object.entries(LINE_LABELS).filter(([key]) => metrics[key] != null)
      .map(([key, [label, unit]]) => `${label}: ${formatValue(metrics[key], unit)}`)
    const rows = [
      `検査範囲: X ${Math.round(roiX)}、Y ${Math.round(roiY)}、幅 ${Math.round(roiW)}、高さ ${Math.round(roiH)} px（画像全体 ${SIZE} × ${SIZE} px）`
    ]
    if (Number.isFinite(settings.yaw) && Number.isFinite(settings.pitch)) {
      rows.push(`角度: 左右 ${settings.yaw.toFixed(1)}°、上下 ${settings.pitch.toFixed(1)}°`)
    }
    if (aligned) {
      const alignment = { none: 'なし', points: '対応点' }[settings.alignment] || '自動'
      rows.push(`差分: ${MODE_LABELS[settings.mode]}   位置合わせ: ${alignment}`)
    }
    for (let index = 0; index < summary.length; index += 2) rows.push(summary.slice(index, index + 2).join('   '))
    const textX = pad + overviews.length * (thumb + pad)
    rows.forEach((text, index) => write(text, textX, lower + 50 + index * 28))
    const noteY = lower + 50 + rows.length * 28
    write(LINE_LEGEND, textX, noteY, undefined, '#9aa8b4')
    if (detail.warning) write(`注意: ${detail.warning}`, textX, noteY + 28, undefined, '#ffb86b')
    return sheet
  }

  // 背後の画面のショートカットへキー入力を渡さない。Esc は通常どおり閉じる。
  const guardKeys = event => {
    if (event.key !== 'Escape' && !dialog.contains(event.target)) event.stopPropagation()
  }
  window.addEventListener('keydown', guardKeys, true)
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Escape') event.stopPropagation()
  })
  dialog.addEventListener('close', () => {
    closed = true
    cancelJob?.()
    stopWorkers()
    window.removeEventListener('keydown', guardKeys, true)
    dialog.remove()
    result = null
    images.a = images.b = images.rawB = images.original = null
    if (returnFocus?.isConnected) returnFocus.focus?.()
  }, { once: true })

  async function start() {
    setBusy(true)
    say('画像を読み込んでいます…')
    try {
      if (!cellA?.blob) throw new Error('画像 A がありません')
      const [a, b] = await Promise.all([loadCanvas(cellA.blob), cellB?.blob ? loadCanvas(cellB.blob) : null])
      if (closed) return
      images.a = a
      images.original = b
      setB(b)
      say(b ? '範囲と条件を選び、「解析する」を押してください。' : 'A の線を解析できます。設定画を選ぶと比較もできます。')
    } catch (error) {
      if (!closed) say(`画像を読み込めませんでした: ${error?.message || error}`, true)
    } finally {
      if (!closed) {
        setBusy(false)
        paint()
      }
    }
  }

  ui.title.textContent = `詳細解析: ${frame.label || '選択した角度'}`
  fillHistory()
  document.body.append(dialog)
  dialog.showModal()
  paint()
  start()
}
