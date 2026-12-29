// OpenCV comparison panel. Reads viewer pixels only and never touches cameras, selection or notes.
const MAX_SIDE = 800
const LIVE_INTERVAL = 700
const WORKER_TIMEOUT = 60000
const DRAG_START = 6
const MIN_REGION = 16
const MAX_POINTS = 3

const TEMPLATE = `
  <div class="vision-head">
    <strong>OpenCV 画像比較</strong>
    <select id="visionSize" aria-label="パネルの大きさ">
      <option value="compact">小型</option>
      <option value="normal" selected>標準</option>
      <option value="large">拡大</option>
    </select>
    <button id="visionDock" type="button" title="パネルを左側へ移動" aria-label="パネルを左側へ移動">←</button>
    <button id="visionClose" type="button" title="閉じる (Esc)" aria-label="閉じる">×</button>
  </div>
  <div class="vision-body">
    <div class="vision-row">
      <label class="vision-field">表示
        <select id="visionMode">
          <option value="edges" selected>輪郭の比較</option>
          <option value="distance">輪郭の距離</option>
          <option value="color">色の差</option>
          <option value="flow">画像の線の向き</option>
          <option value="curve">曲線・曲がり</option>
          <option value="detail">細部の差</option>
          <option value="overlay">重ね合わせ</option>
        </select>
      </label>
      <label class="vision-field">比較対象
        <select id="visionSource">
          <option value="ab" selected>A と B</option>
          <option value="previous">今の A と前回の A</option>
        </select>
      </label>
    </div>
    <div class="vision-row vision-actions">
      <button id="visionRefresh" type="button">再取得</button>
      <label class="vision-check"><input id="visionLive" type="checkbox">ライブ更新</label>
    </div>
    <p id="visionNote" class="vision-note" hidden>連続する 2 回の取得を比べます。カメラやモデルの動きも差として現れるため、ちらつきの確認では視点を固定してください。</p>
    <div class="vision-status">
      <span id="visionStatus" role="status"></span>
      <button id="visionRetry" type="button" hidden>再試行</button>
    </div>
    <div id="visionFrameResult" class="vision-frame" hidden>
      <canvas id="visionResult" aria-label="比較結果"></canvas>
      <div class="vision-marks"></div>
    </div>
    <p id="visionWarning" class="vision-warning" hidden></p>
    <p id="visionLegend" class="vision-note"></p>
    <details class="vision-settings">
      <summary>位置合わせ・範囲・しきい値</summary>
      <label class="vision-range">輪郭検出のしきい値 <output id="visionThresholdValue">30</output>
        <input id="visionThreshold" type="range" min="5" max="200" value="30">
      </label>
      <label class="vision-range">許容するずれ <output id="visionToleranceValue">3 px</output>
        <input id="visionTolerance" type="range" min="1" max="30" value="3">
      </label>
      <label class="vision-field">位置合わせ
        <select id="visionAlign">
          <option value="none" selected>なし</option>
          <option value="auto">自動</option>
          <option value="points">対応点を指定</option>
        </select>
      </label>
      <p id="visionHint" class="vision-note"></p>
      <div class="vision-previews">
        <figure>
          <figcaption>A</figcaption>
          <div id="visionFrameA" class="vision-frame"><canvas></canvas><div class="vision-marks"></div></div>
        </figure>
        <figure>
          <figcaption id="visionLabelB">B</figcaption>
          <div id="visionFrameB" class="vision-frame"><canvas></canvas><div class="vision-marks"></div></div>
        </figure>
      </div>
      <div class="vision-row vision-actions">
        <button id="visionUndo" type="button" disabled>点を 1 つ戻す</button>
        <button id="visionResetPoints" type="button" disabled>点をリセット</button>
        <button id="visionResetRegion" type="button" disabled>範囲を解除</button>
      </div>
      <label class="vision-check" title="prism-vision-result イベントで指標と設定だけを通知します">
        <input id="visionEvents" type="checkbox">結果をページ内イベントで通知
      </label>
    </details>
    <div class="vision-row vision-actions">
      <button id="visionPng" type="button" disabled>PNG 保存</button>
      <button id="visionJson" type="button" disabled>JSON 保存</button>
    </div>
    <dl id="visionMetrics"></dl>
  </div>`

// Errors whose message is safe to show as is.
class UserError extends Error {}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))

function sourceOf(panel) {
  if (!panel || panel.el.hidden) return null
  if (panel.current === 8 && panel.display?.uv?.canvas) return panel.display.uv.canvas
  const image = panel.stage.querySelector('img')
  if (image) return image.complete && image.naturalWidth ? image : null
  const canvas = panel.root && panel.r?.domElement
  if (!canvas || canvas.hidden || !canvas.getClientRects().length) return null
  return canvas.width && canvas.height ? canvas : null
}

// Identifies the displayed content so points and baselines never carry over to another item.
function contentKey(panel) {
  let item = ''
  try {
    item = JSON.stringify(panel?.a) ?? ''
  } catch {
    // Items that cannot be serialized are identified by their image only.
  }
  return `${item}|${panel?.stage.querySelector('img')?.currentSrc ?? ''}`
}

function analysisSize(stage) {
  const { clientWidth, clientHeight } = stage
  if (clientWidth < MIN_REGION || clientHeight < MIN_REGION) throw new UserError('A の表示領域が小さすぎます。')
  const scale = Math.min(1, MAX_SIDE / Math.max(clientWidth, clientHeight))
  return {
    width: Math.max(1, Math.round(clientWidth * scale)),
    height: Math.max(1, Math.round(clientHeight * scale))
  }
}

// Draws a source onto a white canvas with "contain" fitting.
function readPixels(source, { width, height }) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d', { willReadFrequently: true })
  const sourceWidth = source.naturalWidth || source.width
  const sourceHeight = source.naturalHeight || source.height
  const scale = Math.min(width / sourceWidth, height / sourceHeight)
  const w = sourceWidth * scale
  const h = sourceHeight * scale
  context.fillStyle = '#fff'
  context.fillRect(0, 0, width, height)
  context.imageSmoothingQuality = 'high'
  context.drawImage(source, (width - w) / 2, (height - h) / 2, w, h)
  return context.getImageData(0, 0, width, height)
}

function paint(frame, image, size = image) {
  const canvas = frame.querySelector('canvas')
  canvas.width = size.width
  canvas.height = size.height
  frame.style.setProperty('--vision-ratio', size.width / size.height)
  if (image) canvas.getContext('2d').putImageData(image, 0, 0)
}

function download(blob, name) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

export function setupVision({ panels }) {
  const bar = document.getElementById('bar')
  const redPen = document.getElementById('redPen')
  const openButton = document.createElement('button')
  openButton.id = 'visionOpen'
  openButton.type = 'button'
  openButton.textContent = 'CV'
  openButton.title = 'OpenCV 画像比較'
  openButton.setAttribute('aria-controls', 'visionPanel')
  openButton.setAttribute('aria-expanded', 'false')
  if (redPen) redPen.before(openButton)
  else bar.append(openButton)

  const panel = document.createElement('div')
  panel.setAttribute('role', 'region')
  panel.id = 'visionPanel'
  panel.hidden = true
  panel.dataset.size = 'normal'
  panel.setAttribute('aria-label', 'OpenCV 画像比較')
  panel.innerHTML = TEMPLATE
  document.body.append(panel)

  const ui = name => panel.querySelector(`#vision${name}`)
  const [mode, source, align, live] = ['Mode', 'Source', 'Align', 'Live'].map(ui)
  const [threshold, tolerance] = ['Threshold', 'Tolerance'].map(ui)
  const [frameA, frameB, frameResult] = ['FrameA', 'FrameB', 'FrameResult'].map(ui)
  const resultCanvas = ui('Result')

  let worker = null
  let job = null
  let watchdog = 0
  let liveTimer = 0
  let session = 0
  let revision = 0
  let capturing = false
  let frames = null
  let previous = null
  let result = null
  let picks = []
  let region = null
  let draft = null
  let lastSize = ''
  let lastContent = ''

  const pointsOf = side => picks.filter(pick => pick.side === side).map(pick => [pick.x, pick.y])

  function setStatus(text, kind = '') {
    ui('Status').textContent = text
    ui('Status').dataset.kind = kind
    ui('Retry').hidden = kind !== 'error'
  }

  function setExportable(enabled) {
    ui('Png').disabled = !enabled
    ui('Json').disabled = !enabled
    frameResult.classList.toggle('is-stale', !enabled)
  }

  function clearReport() {
    ui('Metrics').replaceChildren()
    ui('Legend').textContent = ''
    ui('Warning').textContent = ''
    ui('Warning').hidden = true
  }

  function markStale() {
    result = null
    setExportable(false)
    clearReport()
  }

  // Resizing a canvas to zero discards its pixels. The next paint restores the size.
  function wipeFrames() {
    for (const frame of [frameA, frameB, frameResult]) {
      for (const canvas of frame.querySelectorAll('canvas')) {
        canvas.width = 0
        canvas.height = 0
      }
    }
    frameResult.hidden = true
  }

  function drawMarks() {
    const size = frames?.a
    const showPoints = align.value === 'points'
    const box = draft || region
    for (const [frame, side] of [[frameA, 'a'], [frameB, 'b'], [frameResult, '']]) {
      const marks = []
      // The region lives in A space, so it is not shown on the unaligned B preview.
      if (size && box && side !== 'b') {
        const element = document.createElement('div')
        element.className = 'vision-region'
        element.style.left = `${box[0] / size.width * 100}%`
        element.style.top = `${box[1] / size.height * 100}%`
        element.style.width = `${box[2] / size.width * 100}%`
        element.style.height = `${box[3] / size.height * 100}%`
        marks.push(element)
      }
      if (size && side && showPoints) {
        pointsOf(side).forEach(([x, y], index) => {
          const element = document.createElement('span')
          element.className = 'vision-point'
          element.textContent = index + 1
          element.style.left = `${x / size.width * 100}%`
          element.style.top = `${y / size.height * 100}%`
          marks.push(element)
        })
      }
      frame.querySelector('.vision-marks').replaceChildren(...marks)
    }
    ui('Undo').disabled = !picks.length
    ui('ResetPoints').disabled = !picks.length
    ui('ResetRegion').disabled = !region
    ui('Hint').textContent = showPoints
      ? '目尻やあご先など、同じ場所を A と B で同じ順に 2〜3 点クリックします。A または結果をドラッグすると範囲を絞れます。'
      : 'A または結果をドラッグすると、比較する範囲を絞れます。'
  }

  function readOptions() {
    const usePoints = align.value === 'points'
    return {
      mode: mode.value,
      alignment: align.value,
      pointsA: usePoints ? pointsOf('a') : [],
      pointsB: usePoints ? pointsOf('b') : [],
      threshold: threshold.valueAsNumber,
      tolerance: tolerance.valueAsNumber,
      region: region && [...region]
    }
  }

  function stopWorker() {
    clearTimeout(watchdog)
    worker?.terminate()
    worker = null
    job = null
  }

  function crash(message) {
    stopWorker()
    live.checked = false
    clearTimeout(liveTimer)
    markStale()
    setStatus(message, 'error')
  }

  function startWorker() {
    const instance = new Worker(new URL('./vision-worker.js', import.meta.url))
    const failed = () => {
      if (instance === worker) crash('解析処理を実行できませんでした。再試行してください。')
    }
    instance.onmessage = event => {
      if (instance === worker) receive(event.data)
    }
    instance.onerror = event => {
      event.preventDefault()
      failed()
    }
    instance.onmessageerror = failed
    return instance
  }

  // Runs on the frozen frames. While a job is active, its completion picks up newer settings.
  function analyse(quiet = false) {
    if (panel.hidden || !frames || job) return
    if (!frames.b) {
      markStale()
      setStatus('今の A を基準として記録しました。「再取得」またはライブ更新で次の取得と比べます。')
      return
    }
    const options = readOptions()
    const { pointsA, pointsB } = options
    if (options.alignment === 'points' && (pointsA.length < 2 || pointsA.length !== pointsB.length)) {
      markStale()
      setStatus(`対応点を同じ数だけ 2〜3 点指定してください（A: ${pointsA.length} 点、B: ${pointsB.length} 点）。`)
      return
    }
    try {
      worker ??= startWorker()
      worker.postMessage({ a: frames.a, b: frames.b, options })
    } catch {
      crash('解析処理を開始できませんでした。再試行してください。')
      return
    }
    job = {
      revision,
      options,
      comparison: source.value,
      size: { width: frames.a.width, height: frames.a.height }
    }
    watchdog = setTimeout(() => crash('解析が時間内に終わりませんでした。再試行してください。'), WORKER_TIMEOUT)
    if (!quiet) setStatus('解析中…', 'busy')
  }

  function receive(data) {
    const finished = job
    if (!finished) return
    job = null
    clearTimeout(watchdog)
    if (finished.revision !== revision) {
      analyse()
      return
    }
    if (data?.error || !(data?.image instanceof ImageData)) {
      markStale()
      setStatus(data?.error ? String(data.error) : '解析結果を読み取れませんでした。', 'error')
      return
    }
    showResult(data, finished)
  }

  function showResult(data, { options, comparison, size }) {
    const metrics = Object.fromEntries(Object.entries(data.metrics ?? {})
      .filter(([, value]) => typeof value === 'string' || Number.isFinite(value)))
    result = { comparison, analysisSize: size, options, metrics }
    frameResult.hidden = false
    paint(frameResult, data.image)
    ui('Legend').textContent = data.legend ?? ''
    ui('Warning').textContent = data.warning ?? ''
    ui('Warning').hidden = !data.warning
    ui('Metrics').replaceChildren(...Object.entries(metrics).flatMap(([name, value]) => {
      const term = document.createElement('dt')
      const detail = document.createElement('dd')
      term.textContent = name
      // Show the translated mode name while the exported metrics keep the raw value.
      const modeOption = name === '表示モード'
        ? [...ui('Mode').options].find(option => option.value === value)
        : null
      detail.textContent = typeof value === 'number'
        ? value.toLocaleString('ja-JP', { maximumFractionDigits: 3 })
        : modeOption?.text ?? value
      return [term, detail]
    }))
    setExportable(true)
    drawMarks()
    setStatus(`解析完了（${size.width} × ${size.height} px）`, 'done')
    if (ui('Events').checked) {
      window.dispatchEvent(new CustomEvent('prism-vision-result', { detail: structuredClone(result) }))
    }
  }

  function changed() {
    revision++
    markStale()
    drawMarks()
    analyse()
  }

  function grabFrames() {
    const usePrevious = source.value === 'previous'
    const sourceA = sourceOf(panels[0])
    if (!sourceA) throw new UserError('A がまだ表示されていません。読み込み後に再試行してください。')
    const sourceB = usePrevious ? null : sourceOf(panels[1])
    if (!usePrevious && !sourceB) {
      throw new UserError('B がまだ表示されていません。A だけの場合は比較対象を「今の A と前回の A」にしてください。')
    }
    const size = analysisSize(panels[0].stage)
    const sizeKey = `${size.width}x${size.height}`
    const content = [source.value, contentKey(panels[0]), usePrevious ? '' : contentKey(panels[1])].join('\n')
    if (sizeKey !== lastSize || content !== lastContent) {
      region = null
      picks = []
      previous = null
    }
    lastSize = sizeKey
    lastContent = content
    const a = readPixels(sourceA, size)
    const b = usePrevious ? previous : readPixels(sourceB, size)
    previous = usePrevious ? a : null
    return { a, b }
  }

  function captureMessage(error) {
    if (error instanceof UserError) return error.message
    if (error.name === 'SecurityError') return 'ブラウザの制限により、この画像の画素を読み取れません。'
    return '画面を取得できませんでした。再試行してください。'
  }

  async function capture(quiet = false) {
    if (panel.hidden || capturing) return
    const current = session
    capturing = true
    // Two frames give the host's on-demand renderer time to finish a pending draw.
    await nextFrame()
    await nextFrame()
    if (current !== session) return
    capturing = false
    revision++
    try {
      frames = grabFrames()
    } catch (error) {
      frames = null
      previous = null
      markStale()
      drawMarks()
      wipeFrames()
      setStatus(captureMessage(error), 'error')
      return
    }
    // Live updates keep the last complete result usable until the next one replaces it.
    if (!quiet) markStale()
    paint(frameA, frames.a)
    paint(frameB, frames.b, frames.a)
    drawMarks()
    analyse(quiet)
  }

  function scheduleLive() {
    clearTimeout(liveTimer)
    if (panel.hidden || !live.checked) return
    liveTimer = setTimeout(async () => {
      if (!job && !capturing && !draft) await capture(true)
      scheduleLive()
    }, LIVE_INTERVAL)
  }

  function addPick(side, [x, y]) {
    const placed = pointsOf(side)
    if (placed.length >= MAX_POINTS) {
      setStatus(`${side.toUpperCase()} の対応点は ${MAX_POINTS} 点までです。`)
      return
    }
    const point = {
      side,
      x: Math.min(frames.a.width - 1, Math.round(x)),
      y: Math.min(frames.a.height - 1, Math.round(y))
    }
    if (placed.some(([px, py]) => Math.hypot(px - point.x, py - point.y) < 4)) {
      setStatus('既存の点に近すぎます。離れた場所を選んでください。')
      return
    }
    picks.push(point)
    changed()
  }

  // A click places a point, and a drag on A or the result selects a region.
  function bindFrame(frame, side) {
    let start = null
    const locate = event => {
      const rect = frame.getBoundingClientRect()
      const { width, height } = frames.a
      return [
        clamp((event.clientX - rect.left) / rect.width, 0, 1) * width,
        clamp((event.clientY - rect.top) / rect.height, 0, 1) * height
      ]
    }
    const cancel = () => {
      start = null
      draft = null
      drawMarks()
    }
    frame.addEventListener('pointerdown', event => {
      if (!frames || event.button) return
      const canvas = frame.querySelector('canvas')
      if (canvas.width !== frames.a.width || canvas.height !== frames.a.height) return
      start = { x: event.clientX, y: event.clientY, point: locate(event) }
      frame.setPointerCapture(event.pointerId)
    })
    frame.addEventListener('pointermove', event => {
      if (!start || !frames || side === 'b') return
      if (!draft && Math.hypot(event.clientX - start.x, event.clientY - start.y) < DRAG_START) return
      const [x, y] = locate(event)
      const left = Math.floor(Math.min(x, start.point[0]))
      const top = Math.floor(Math.min(y, start.point[1]))
      const right = Math.ceil(Math.max(x, start.point[0]))
      const bottom = Math.ceil(Math.max(y, start.point[1]))
      draft = [left, top, right - left, bottom - top]
      drawMarks()
    })
    frame.addEventListener('pointerup', () => {
      if (!start) return
      const { point } = start
      const selected = draft
      cancel()
      if (!frames) return
      if (!selected) {
        if (side && align.value === 'points') addPick(side, point)
      } else if (selected[2] < MIN_REGION || selected[3] < MIN_REGION) {
        setStatus(`範囲は縦横とも ${MIN_REGION} px 以上にしてください。`)
      } else {
        region = selected
        changed()
      }
    })
    frame.addEventListener('pointercancel', cancel)
  }

  function place() {
    const top = Math.min(bar.getBoundingClientRect().bottom + 8, window.innerHeight / 3)
    panel.style.setProperty('--vision-top', `${Math.max(8, top)}px`)
  }

  function open() {
    if (!panel.hidden) return
    session++
    panel.hidden = false
    openButton.setAttribute('aria-expanded', 'true')
    place()
    setStatus('画面を取得しています…', 'busy')
    ui('Close').focus({ preventScroll: true })
    capture()
  }

  function close() {
    if (panel.hidden) return
    session++
    stopWorker()
    clearTimeout(liveTimer)
    live.checked = false
    capturing = false
    frames = null
    previous = null
    draft = null
    picks = []
    region = null
    lastSize = ''
    lastContent = ''
    align.value = 'none'
    markStale()
    drawMarks()
    wipeFrames()
    setStatus('')
    panel.hidden = true
    openButton.setAttribute('aria-expanded', 'false')
    openButton.focus({ preventScroll: true })
  }

  function fileName(extension) {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    return `prism-vision-${result.options.mode}-${stamp}.${extension}`
  }

  function savePng() {
    if (!result) return
    const name = fileName('png')
    resultCanvas.toBlob(blob => {
      if (blob) download(blob, name)
      else setStatus('PNG を作成できませんでした。')
    }, 'image/png')
  }

  function saveJson() {
    if (!result) return
    download(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }), fileName('json'))
  }

  bindFrame(frameA, 'a')
  bindFrame(frameB, 'b')
  bindFrame(frameResult, '')

  openButton.addEventListener('click', () => panel.hidden ? open() : close())
  ui('Close').addEventListener('click', close)
  ui('Dock').addEventListener('click', () => {
    const dockLeft = panel.dataset.dock !== 'left'
    const button = ui('Dock')
    const action = `パネルを${dockLeft ? '右' : '左'}側へ移動`
    panel.dataset.dock = dockLeft ? 'left' : 'right'
    button.textContent = dockLeft ? '→' : '←'
    button.title = action
    button.setAttribute('aria-label', action)
  })
  ui('Size').addEventListener('change', event => {
    panel.dataset.size = event.target.value
  })
  ui('Refresh').addEventListener('click', () => capture())
  ui('Retry').addEventListener('click', () => frames ? analyse() : capture())
  ui('Png').addEventListener('click', savePng)
  ui('Json').addEventListener('click', saveJson)
  mode.addEventListener('change', changed)
  align.addEventListener('change', changed)
  threshold.addEventListener('input', () => {
    ui('ThresholdValue').textContent = threshold.value
    changed()
  })
  tolerance.addEventListener('input', () => {
    ui('ToleranceValue').textContent = `${tolerance.value} px`
    changed()
  })
  source.addEventListener('change', () => {
    const usePrevious = source.value === 'previous'
    ui('Note').hidden = !usePrevious
    ui('LabelB').textContent = usePrevious ? 'B（前回の A）' : 'B'
    // Drop the old pair at once so a running job cannot be shown under the new label.
    revision++
    frames = null
    previous = null
    picks = []
    markStale()
    drawMarks()
    capture()
  })
  live.addEventListener('change', () => {
    if (live.checked && !job) capture(true)
    scheduleLive()
  })
  ui('Undo').addEventListener('click', () => {
    picks.pop()
    changed()
  })
  ui('ResetPoints').addEventListener('click', () => {
    picks = []
    changed()
  })
  ui('ResetRegion').addEventListener('click', () => {
    region = null
    changed()
  })
  // Keep typing inside the panel away from the viewer's shortcuts.
  panel.addEventListener('keydown', event => {
    event.stopPropagation()
    if (event.key === 'Escape') close()
  })
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !document.querySelector('dialog[open]')) close()
  })
  window.addEventListener('resize', () => {
    if (!panel.hidden) place()
  })

  drawMarks()
  return { open, close }
}
