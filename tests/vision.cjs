'use strict'

const assert = require('node:assert/strict')

const MODES = ['edges', 'distance', 'color', 'flow', 'curve', 'detail', 'overlay']

// Runs inside the browser, so it must not reference anything in module scope.
async function runWorkerSuite(modes) {
  const size = 128
  const shift = 8
  const deadline = performance.now() + 90000
  const worker = new Worker(new URL('vision-worker.js', document.baseURI))
  const pointsA = [[40, 36], [84, 36], [40, 88]]
  const pointsB = pointsA.map(([x, y]) => [x + shift, y])

  function scene(dx, side = size, blank = false) {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = side
    const context = canvas.getContext('2d')
    context.fillStyle = '#fff'
    context.fillRect(0, 0, side, side)
    if (!blank) {
      context.fillStyle = '#234'
      context.fillRect(40 + dx, 36, 44, 52)
      context.fillStyle = '#e54'
      context.beginPath()
      context.arc(60 + dx, 58, 11, 0, Math.PI * 2)
      context.fill()
      context.fillStyle = '#4be'
      context.fillRect(66 + dx, 74, 12, 8)
    }
    return context.getImageData(0, 0, side, side)
  }

  function ask(a, b, options = {}) {
    const defaults = {mode: 'edges', alignment: 'none', pointsA: [], pointsB: [], threshold: 30, tolerance: 3, region: null}
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Vision worker timed out')), Math.max(0, deadline - performance.now()))
      const settle = (action, value) => {
        clearTimeout(timer)
        action(value)
      }
      worker.onmessage = event => settle(resolve, event.data)
      worker.onmessageerror = () => settle(reject, new Error('Vision worker reply could not be cloned'))
      worker.onerror = event => settle(reject, new Error(event.message || 'Vision worker failed to load'))
      worker.postMessage({a, b, options: {...defaults, ...options}})
    })
  }

  function summarize({image, ...reply}) {
    if (!image) return reply
    const colors = new Set(new Uint32Array(image.data.buffer.slice(0)))
    return {...reply, isImage: image instanceof ImageData, width: image.width, height: image.height, colors: colors.size}
  }

  // The margin is skipped because shifted images have no overlap at the border.
  function interiorDelta(first, second) {
    if (!first.image || !second.image) throw new Error(first.error || second.error || 'Missing result image')
    const {width, height, data} = first.image
    if (second.image.width !== width || second.image.height !== height) throw new Error('Result sizes differ')
    let total = 0
    for (let y = 24; y < height - 24; y++) {
      for (let x = 24; x < width - 24; x++) {
        const offset = (y * width + x) * 4
        for (let channel = 0; channel < 3; channel++) total += Math.abs(data[offset + channel] - second.image.data[offset + channel])
      }
    }
    return total
  }

  try {
    const a = scene(0)
    const b = scene(shift)
    const empty = scene(0, size, true)
    const results = {modes: {}, deltas: {}}
    for (const mode of modes) results.modes[mode] = summarize(await ask(a, b, {mode}))
    for (const mode of ['edges', 'color']) {
      const identity = await ask(a, a, {mode})
      const shifted = await ask(a, b, {mode})
      const aligned = await ask(a, b, {mode, alignment: 'points', pointsA, pointsB})
      results.deltas[mode] = {shifted: interiorDelta(identity, shifted), aligned: interiorDelta(identity, aligned)}
    }
    results.identity = summarize(await ask(a, a, {mode: 'distance'}))
    results.identityColor = summarize(await ask(a, a, {mode: 'color'}))
    results.region = summarize(await ask(a, b, {region: [32, 28, 68, 68]}))
    results.auto = summarize(await ask(a, b, {alignment: 'auto'}))
    results.empty = summarize(await ask(empty, empty))
    results.sizeError = summarize(await ask(a, scene(0, 96)))
    results.pointError = summarize(await ask(a, b, {alignment: 'points', pointsA: [[40, 36]], pointsB: [[48, 36]]}))
    // x === width is the first coordinate outside the frame.
    results.boundsError = summarize(await ask(a, b, {alignment: 'points', pointsA: [[a.width, 36], [40, 60]], pointsB: [[48, 36], [48, 60]]}))
    results.recovered = summarize(await ask(a, b))
    return results
  } finally {
    worker.terminate()
  }
}

const METRIC = {
  area: '比較領域の画素数 (px)',
  color: '平均色差 ΔE (OKLab, 比較領域全体)',
  distanceMean: 'A→B 最近傍エッジ距離の平均 (px)',
  distanceP95: 'A→B 最近傍エッジ距離の P95 (px)',
  shiftX: 'B の平行移動 X (px)'
}

function checkMetrics(metrics, label) {
  const entries = Object.entries(metrics || {})
  assert(entries.length > 0, `${label}: metrics are empty`)
  for (const [key, value] of entries) {
    assert(typeof value === 'string' || Number.isFinite(value), `${label}: invalid metric ${key}`)
    assert.doesNotMatch(key, /類似度|一致率|similarity/i, `${label}: similarity ratings are not allowed`)
  }
}

function checkResult(result, label) {
  assert(!result.error, `${label}: ${result.error}`)
  assert(result.isImage && result.width > 0 && result.height > 0, `${label}: invalid image`)
  assert.equal(typeof result.legend, 'string', `${label}: legend`)
  assert.equal(typeof result.warning, 'string', `${label}: warning`)
  checkMetrics(result.metrics, label)
}

function checkError(result, label) {
  assert(typeof result.error === 'string' && result.error.length > 0, `${label}: expected an error`)
}

async function testWorker(p) {
  const results = await p.evaluate(runWorkerSuite, MODES)
  for (const mode of MODES) {
    checkResult(results.modes[mode], mode)
    assert(results.modes[mode].colors > 1, `${mode}: image is blank`)
  }
  for (const [mode, delta] of Object.entries(results.deltas)) {
    assert(delta.shifted > 0, `${mode}: shift was not visible`)
    assert(delta.aligned < delta.shifted, `${mode}: paired points did not improve alignment`)
  }
  checkResult(results.identity, 'identity')
  assert.equal(results.identity.metrics[METRIC.distanceMean], 0, 'identity: mean edge distance')
  assert.equal(results.identity.metrics[METRIC.distanceP95], 0, 'identity: P95 edge distance')
  checkResult(results.identityColor, 'identity color')
  assert.equal(results.identityColor.metrics[METRIC.color], 0, 'identity: color difference')
  assert(results.modes.color.metrics[METRIC.color] > 0, 'color: shift was not measured')
  assert.notDeepEqual(results.identity.metrics, results.modes.distance.metrics, 'distance metrics ignored the shift')
  checkResult(results.region, 'region')
  const regionArea = results.region.metrics[METRIC.area]
  const fullArea = results.modes.edges.metrics[METRIC.area]
  assert(regionArea > 0 && regionArea < fullArea, `region: area ${regionArea} is not smaller than ${fullArea}`)
  // B is shifted 8px to the right, so aligning it onto A must move it back to the left.
  checkResult(results.auto, 'auto')
  const shiftX = results.auto.metrics[METRIC.shiftX]
  assert(Math.abs(shiftX + 8) <= 2, `auto: expected a shift near -8px, got ${shiftX}`)
  // Empty scenes may be rejected, but must never yield invalid numbers.
  if (results.empty.error) checkError(results.empty, 'empty')
  else checkResult(results.empty, 'empty')
  checkError(results.sizeError, 'size mismatch')
  checkError(results.pointError, 'single point pair')
  checkError(results.boundsError, 'out-of-bounds point')
  checkResult(results.recovered, 'recovery')
  assert.deepEqual(results.recovered.metrics, results.modes.edges.metrics, 'results changed after an error')
}

async function testPanel(p, shot) {
  await p.evaluate(() => {
    // Result events are opt-in, and the checkbox may still be hidden at this point.
    document.querySelector('#visionEvents').checked = true
    window.visionTestResults = []
    window.addEventListener('prism-vision-result', event => window.visionTestResults.push(event.detail.metrics))
  })
  const waitForResult = count => p.waitForFunction(previous => window.visionTestResults.length > previous, count, {timeout: 60000})
  const lastMetrics = () => p.evaluate(() => window.visionTestResults.at(-1))

  const button = p.locator('#bar #visionOpen')
  assert.equal((await button.innerText()).trim(), 'CV')
  await button.click()
  const panel = p.locator('#visionPanel')
  await panel.waitFor({state: 'visible'})
  assert.equal(await panel.evaluate(element => element.matches(':modal')), false, 'panel must be nonmodal')
  await waitForResult(0)
  checkMetrics(await lastMetrics(), 'panel')

  const options = await p.locator('#visionMode option').evaluateAll(items => items.map(item => item.value))
  assert.deepEqual(options.sort(), [...MODES].sort())
  const colors = await p.locator('#visionResult').evaluate(canvas => {
    if (!canvas.width || !canvas.height) return 0
    const {data} = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)
    return new Set(new Uint32Array(data.buffer)).size
  })
  assert(colors > 1, 'panel result is blank')

  const count = await p.evaluate(() => window.visionTestResults.length)
  await p.locator('#visionMode').selectOption('distance')
  await waitForResult(count)
  checkMetrics(await lastMetrics(), 'panel distance')
  await shot('astra-cv.png')

  const download = async selector => {
    const [file] = await Promise.all([p.waitForEvent('download'), p.locator(selector).click()])
    return require('node:fs/promises').readFile(await file.path())
  }
  const png = await download('#visionPng')
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature')
  assert(png.length > 100, 'PNG download is empty')
  const json = JSON.parse((await download('#visionJson')).toString('utf8'))
  assert(json && Object.keys(json).length > 0, 'JSON download is empty')

  const countResults = () => p.evaluate(() => window.visionTestResults.length)
  const waitForReference = () => p.waitForFunction(() => document.querySelector('#visionStatus').textContent.includes('基準'), null, {timeout: 60000})

  // The first frame in previous mode is only a reference. The next capture is compared with it.
  const beforePrevious = await countResults()
  await p.locator('#visionSource').selectOption('previous')
  await waitForReference()
  assert.equal(await countResults(), beforePrevious, 'reference frame must not produce a result')
  await p.locator('#visionRefresh').click()
  await waitForResult(beforePrevious)
  checkMetrics(await lastMetrics(), 'panel previous')

  const live = p.locator('#visionLive')
  await live.check()
  await live.press('Escape')
  await panel.waitFor({state: 'hidden'})
  assert.equal(await live.isChecked(), false, 'closing must disable live mode')

  // Reopening must start from a new reference instead of the frame kept before closing.
  const beforeReopen = await countResults()
  await button.click()
  await panel.waitFor({state: 'visible'})
  await waitForReference()
  assert.equal(await countResults(), beforeReopen, 'closing must reset the previous frame')
  await p.locator('#visionSource').press('Escape')
  await panel.waitFor({state: 'hidden'})
}

module.exports = async function testVision(p, shot) {
  await testWorker(p)
  const settings = p.locator('#visionPanel .vision-settings')
  assert.equal(await settings.evaluate(element => element.open), false, 'settings must start collapsed')
  // The panel test operates controls inside the collapsible settings.
  await settings.evaluate(element => { element.open = true })
  await testPanel(p, shot)
}

// Compares the two models already loaded side by side without changing them.
module.exports.models = async function testVisionModels(p, shot) {
  const panel = p.locator('#visionPanel')
  const live = p.locator('#visionLive')
  const dock = p.locator('#visionDock')
  const frame = p.locator('#visionFrameResult')
  const countResults = () => p.evaluate(() => window.visionModelResults.length)
  const waitForCount = count => p.waitForFunction(
    minimum => window.visionModelResults.length >= minimum, count, {timeout: 60000})
  const assertModelResult = detail => {
    const text = JSON.stringify(detail)
    assert.ok(JSON.stringify([detail.comparison, detail.options]).includes('"ab"'), `source must be A/B: ${text}`)
    assert.equal(detail.metrics['表示モード'], 'edges')
    assert.ok(Object.values(detail.metrics).some(Number.isFinite), `metrics must contain numbers: ${text}`)
  }

  if (await panel.isVisible()) await p.locator('#visionClose').click()
  await p.evaluate(() => {
    window.visionModelResults = []
    window.addEventListener('prism-vision-result', event => window.visionModelResults.push(event.detail))
    document.querySelector('#visionEvents').checked = true
    document.querySelector('#visionPanel .vision-settings').open = false
  })
  await p.locator('#visionOpen').click()
  await panel.waitFor({state: 'visible'})
  await p.locator('#visionSize').selectOption('normal')
  await p.locator('#visionSource').selectOption('ab')
  await p.locator('#visionMode').selectOption('edges')
  await p.waitForFunction(
    () => window.visionModelResults.at(-1)?.metrics['表示モード'] === 'edges', null, {timeout: 60000})
  assertModelResult(await p.evaluate(() => window.visionModelResults.at(-1)))
  await frame.waitFor({state: 'visible'})

  const rightEdgeX = (await panel.boundingBox()).x
  await dock.click()
  assert.equal(await panel.getAttribute('data-dock'), 'left')
  assert.equal(await dock.getAttribute('aria-label'), 'パネルを右側へ移動')
  assert.ok((await panel.boundingBox()).x < rightEdgeX, 'docking left must move the panel')
  await dock.click()
  assert.equal(await panel.getAttribute('data-dock'), 'right')
  assert.equal((await panel.boundingBox()).x, rightEdgeX, 'docking right must restore the position')
  await shot('astra-cv-models.png')

  // Dragging over the result limits the analysis to the selected region.
  await frame.scrollIntoViewIfNeeded()
  const box = await frame.boundingBox()
  await p.mouse.move(box.x + box.width * .25, box.y + box.height * .25)
  await p.mouse.down()
  await p.mouse.move(box.x + box.width * .75, box.y + box.height * .75, {steps: 8})
  await p.mouse.up()
  await p.waitForFunction(
    () => Boolean(window.visionModelResults.at(-1)?.options.region), null, {timeout: 60000})

  const beforeLive = await countResults()
  await live.check()
  await waitForCount(beforeLive + 3)
  const liveResults = await p.evaluate(start => window.visionModelResults.slice(start), beforeLive)
  liveResults.forEach(assertModelResult)
  await live.press('Escape')
  await panel.waitFor({state: 'hidden'})
  assert.equal(await live.isChecked(), false, 'Esc must disable live mode')

  // Reopening adds exactly one result, so nothing was produced while the panel was closed.
  const afterClose = await countResults()
  await p.locator('#visionOpen').click()
  await panel.waitFor({state: 'visible'})
  await waitForCount(afterClose + 1)
  assert.equal(await countResults(), afterClose + 1, 'closing must stop live updates')
  await p.locator('#visionClose').click()
  await panel.waitFor({state: 'hidden'})
}
