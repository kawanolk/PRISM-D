'use strict';

// 使い方: node tests/inspection-ui.cjs <prism-d.exe> <GLB_A> <GLB_B> <新規の結果ディレクトリ> [--client]
// 任意の環境変数: CHROME_PATH / PROCESS_A_TARGET / PROCESS_A_BLOCK

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: sleep} = require('node:timers/promises');
const {chromium} = require('playwright-core');

const MINUTE = 60_000;
const LOAD_TIMEOUT = 5 * MINUTE;
const RUN_TIMEOUT = 10 * MINUTE;
const WIDE = {width: 1440, height: 900};
const NARROW = {width: 700, height: 900};
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8'
};

const args = process.argv.slice(2);
const useClient = args.includes('--client');
const paths = args.filter(arg => arg !== '--client');

if (paths.length !== 4) {
  console.error('使い方: node tests/inspection-ui.cjs <prism-d.exe> <GLB_A> <GLB_B> <新規の結果ディレクトリ> [--client]');
  process.exit(2);
}

const [binary, fileA, fileB, outDir] = paths.map(value => path.resolve(value));
const dataDir = path.join(outDir, 'data');
const failures = [];
const pageErrors = [];
const steps = [];
let page;

// ---- プロセス管理 ----

function startServer() {
  const child = spawn(
    binary,
    ['--no-open', '--port', '0', '--idle-seconds', '120', '--data-dir', dataDir],
    {stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true}
  );
  const server = {child, origin: null, output: '', exited: false};
  server.closed = new Promise(resolve => {
    const finish = () => {
      server.exited = true;
      resolve();
    };
    child.once('exit', finish);
    child.once('error', error => {
      server.output += `\n${error.message}`;
      finish();
    });
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', text => {
      server.output += text;
      const match = server.output.match(/http:\/\/127\.0\.0\.1:\d+(?=\/)/);
      if (match) server.origin ??= match[0];
    });
  }
  return server;
}

async function waitForOrigin(server) {
  const limit = Date.now() + 30_000;
  while (!server.origin) {
    if (server.exited) throw new Error(`起動直後に終了しました。\n${server.output}`);
    if (Date.now() > limit) throw new Error(`起動URLを検出できません。\n${server.output}`);
    await sleep(100);
  }
  return server.origin;
}

function portIsOpen(port) {
  return new Promise(resolve => {
    const socket = net.connect({host: '127.0.0.1', port});
    const finish = open => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(1000, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function stopServer(server) {
  if (server.origin && !server.exited) {
    await fetch(`${server.origin}/exit`, {
      method: 'POST',
      headers: {'X-Astra': '1'},
      signal: AbortSignal.timeout(5000)
    }).catch(() => {});
    await Promise.race([server.closed, sleep(10_000)]);
  }
  if (!server.exited) {
    server.child.kill();
    await Promise.race([server.closed, sleep(10_000)]);
  }
  assert.ok(server.exited, '起動したプロセスが終了していません。');
  if (!server.origin) return;
  const port = Number(new URL(server.origin).port);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (!await portIsOpen(port)) return;
    await sleep(500);
  }
  throw new Error(`ポート${port}の待ち受けが残っています。`);
}

// ---- 通信の隔離と制作画面の差し替え ----

function readClientFiles() {
  const root = path.resolve(__dirname, '..');
  const files = new Map();
  for (const entry of fs.readdirSync(root, {withFileTypes: true})) {
    if (entry.isFile() && MIME[path.extname(entry.name)]) {
      files.set(`/${entry.name}`, path.join(root, entry.name));
    }
  }
  const pages = [...files.keys()].filter(name => name.endsWith('.html'));
  const index = files.has('/index.html') ? '/index.html' : pages.length === 1 ? pages[0] : null;
  assert.ok(index, '制作画面のHTMLを特定できません。');
  files.set('/', files.get(index));
  return files;
}

function readClientFile(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (path.extname(file) !== '.html' || /name=["']astra-runtime["']/i.test(text)) return text;
  const charset = /<meta\s+charset=["']?utf-8["']?\s*\/?>/i;
  assert.match(text, charset, 'HTMLにmeta charsetがありません。');
  return text.replace(charset, tag => `${tag}\n<meta name="astra-runtime" content="rust">`);
}

async function isolatePage(origin) {
  const clientFiles = useClient ? readClientFiles() : new Map();
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.protocol === 'data:' || url.protocol === 'blob:') return route.continue();
    if (url.origin !== origin) return route.abort();
    const file = request.method() === 'GET' && clientFiles.get(decodeURIComponent(url.pathname));
    if (!file) return route.continue();
    return route.fulfill({
      status: 200,
      contentType: MIME[path.extname(file)],
      headers: {'Cache-Control': 'no-store'},
      body: readClientFile(file)
    });
  });
}

// ---- 画面操作 ----

const dialog = () => page.locator('#inspection');
const ref = name => dialog().locator(`[data-ref="${name}"]`);
const field = name => dialog().locator(`[name="${name}"]`);
const action = name => dialog().locator(`[data-action="${name}"]`);

async function openInspection() {
  if (!await dialog().isVisible()) await page.locator('#inspectionOpen').click();
  await dialog().waitFor({state: 'visible'});
}

async function closeInspection() {
  if (!await dialog().isVisible()) return;
  if (await ref('viewer').isVisible()) await action('viewer-close').click();
  await action('close').click();
  await dialog().waitFor({state: 'hidden'});
}

async function selectTab(name) {
  await dialog().locator(`[role="tab"][data-tab="${name}"]`).click();
}

async function setCompare({layout, preset, framing = 'keep', diff = false}) {
  await selectTab('compare');
  await field('target').fill('');
  if (await field('diff').isVisible()) await field('diff').setChecked(false);
  await field('layout').selectOption(layout);
  await field('preset').selectOption(preset);
  await field('framing').selectOption(framing);
  if (diff) await field('diff').setChecked(true);
}

async function beginRun() {
  await ref('status').evaluate(node => {
    node.dataset.type = 'pending';
  });
  await ref('run').click();
}

async function waitForRun() {
  await page.waitForFunction(() => {
    const root = document.querySelector('#inspection');
    const type = root.querySelector('[data-ref="status"]').dataset.type;
    const cancel = root.querySelector('[data-ref="cancel"]');
    return cancel.hidden && !['pending', 'running'].includes(type);
  }, null, {timeout: RUN_TIMEOUT, polling: 250});
  return ref('status').evaluate(node => ({
    text: node.textContent.trim(),
    type: node.dataset.type
  }));
}

async function run(expected = 'success') {
  await beginRun();
  const status = await waitForRun();
  assert.equal(status.type, expected, `検査の状態: ${status.text}`);
  return status.text;
}

async function waitForStatus(text) {
  await page.waitForFunction(
    expected => document.querySelector('#inspection [data-ref="status"]').textContent.includes(expected),
    text,
    {polling: 100}
  );
}

async function saveDownload(trigger, name) {
  const [download] = await Promise.all([
    page.waitForEvent('download', {timeout: LOAD_TIMEOUT}),
    trigger()
  ]);
  const file = path.join(outDir, name);
  await download.saveAs(file);
  return file;
}

async function saveRecord(name) {
  const file = await saveDownload(
    () => dialog().getByRole('button', {name: '記録をJSON保存'}).click(),
    name
  );
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function exportSettings(name) {
  const details = dialog().locator('details.ins-saved');
  if (!await details.evaluate(node => node.open)) await details.locator('summary').click();
  const file = await saveDownload(() => action('export-settings').click(), name);
  return {file, content: JSON.parse(fs.readFileSync(file, 'utf8'))};
}

// ---- 検証 ----

function pngSize(bytes) {
  const buffer = Buffer.from(bytes);
  assert.equal(buffer.toString('hex', 0, 8), '89504e470d0a1a0a', 'PNGの署名が不正です。');
  return {width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20)};
}

async function inspectCellMargin(bytes, margin) {
  const base64 = Buffer.from(bytes).toString('base64');
  return page.evaluate(async ({base64, margin}) => {
    const binary = atob(base64);
    const data = Uint8Array.from(binary, char => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([data], {type: 'image/png'}));
    const {width, height} = bitmap;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', {willReadFrequently: true});
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, 0);
    bitmap.close();

    const pixels = context.getImageData(0, 0, width, height).data;
    const edges = {上: 0, 下: 0, 左: 0, 右: 0};
    let drawn = 0;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = (y * width + x) * 4;
        if (pixels[i] >= 250 && pixels[i + 1] >= 250 && pixels[i + 2] >= 250) continue;
        drawn += 1;
        if (y < margin) edges.上 += 1;
        if (y >= height - margin) edges.下 += 1;
        if (x < margin) edges.左 += 1;
        if (x >= width - margin) edges.右 += 1;
      }
    }
    return {drawn, edges};
  }, {base64, margin});
}

async function checkCellMargin(key, bytes) {
  const margin = 4;
  const {drawn, edges} = await inspectCellMargin(bytes, margin);
  assert.ok(drawn > 0, `${key}は空白のみの画像です。`);
  const clipped = Object.entries(edges)
    .filter(([, count]) => count > 0)
    .map(([edge, count]) => `${edge}辺（${count}画素）`);
  assert.equal(
    clipped.length,
    0,
    `${key}の${clipped.join('、')}で、外側${margin}ピクセルの余白に絵がかかっています。`,
  );
}

async function saveAndCheckZip(name, cellCount) {
  const file = await saveDownload(() => dialog().locator('[data-save="zip"]').click(), name);
  const {unzipSync} = await import('three/examples/jsm/libs/fflate.module.js');
  const entries = unzipSync(new Uint8Array(fs.readFileSync(file)));
  assert.ok(entries['inspection.json'], 'ZIPにinspection.jsonがありません。');
  const record = JSON.parse(Buffer.from(entries['inspection.json']).toString('utf8'));
  assert.ok(record.sheets?.length, '比較シートの記録がありません。');
  for (const sheet of record.sheets) {
    assert.ok(entries[sheet], `ZIPに${sheet}がありません。`);
    assert.deepEqual(pngSize(entries[sheet]), {width: 1920, height: 1080});
  }
  const cells = Object.keys(entries).filter(key => key.endsWith('.png') && !record.sheets.includes(key));
  assert.equal(cells.length, cellCount, '個別画像の枚数が違います。');
  for (const key of cells) {
    const {width, height} = pngSize(entries[key]);
    assert.ok(width > 0 && height > 0, `${key}の寸法が不正です。`);
    if (name === 'compare_six.zip') await checkCellMargin(key, entries[key]);
  }
  return record;
}

async function checkButtons(label) {
  const clipped = await dialog().evaluate(root => {
    const scrollable = node => {
      for (let parent = node.parentElement; parent && parent !== root; parent = parent.parentElement) {
        const overflow = getComputedStyle(parent).overflowX;
        if (/auto|scroll/.test(overflow) && parent.scrollWidth > parent.clientWidth) return true;
      }
      return false;
    };
    return [...root.querySelectorAll('button')].filter(node => {
      if (!node.checkVisibility() || scrollable(node)) return false;
      const rect = node.getBoundingClientRect();
      const outside = rect.left < -1 || rect.right > innerWidth + 1;
      return outside || node.scrollWidth > node.clientWidth + 1;
    }).map(node => node.textContent.trim().slice(0, 40));
  });
  if (clipped.length) failures.push(`${label}: ボタンの見切れ: ${clipped.join(' / ')}`);

  if (await ref('viewer').isVisible()) return;
  for (const target of [ref('run'), action('close')]) {
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    const size = page.viewportSize();
    const visible = box && box.x >= -1 && box.y >= -1 &&
      box.x + box.width <= size.width + 1 && box.y + box.height <= size.height + 1;
    if (!visible) failures.push(`${label}: 主要ボタンが画面内に収まりません。`);
  }
}

async function shot(name) {
  await page.screenshot({path: path.join(outDir, `${name}.png`), timeout: 2 * MINUTE});
  if (await dialog().isVisible()) await checkButtons(name);
}

async function captureStable(side) {
  const canvas = page.locator(`.${side} canvas:visible`).first();
  const target = await canvas.count() ? canvas : page.locator(`.${side}`).first();
  await page.mouse.move(0, 0);
  let previous = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const image = await target.screenshot({timeout: 2 * MINUTE});
    if (previous?.equals(image)) return image;
    previous = image;
    await sleep(500);
  }
  throw new Error(`${side}の描画が静止しません。`);
}

async function captureMain(name) {
  const images = {};
  for (const side of ['A', 'B']) {
    images[side] = await captureStable(side);
    fs.writeFileSync(path.join(outDir, `${name}_${side}.png`), images[side]);
  }
  return images;
}

async function readCamera(name) {
  await setCompare({layout: 'a', preset: 'current'});
  return (await exportSettings(name)).content.settings.view;
}

function assertClose(actual, expected, label = 'view') {
  if (typeof expected === 'number') {
    assert.ok(Math.abs(actual - expected) <= 1e-5 * Math.max(1, Math.abs(expected)), `${label}が変化しました。`);
  } else if (expected && typeof expected === 'object') {
    assert.deepEqual(Object.keys(actual ?? {}), Object.keys(expected), `${label}の項目が違います。`);
    for (const key of Object.keys(expected)) assertClose(actual[key], expected[key], `${label}.${key}`);
  } else {
    assert.equal(actual, expected, `${label}が変化しました。`);
  }
}

function sumNumbers(value, pattern, key = '', totals = {}) {
  if (typeof value === 'number' && pattern.test(key)) {
    totals[key] = (totals[key] ?? 0) + value;
  } else if (Array.isArray(value)) {
    for (const item of value) sumNumbers(item, pattern, `${key}[]`, totals);
  } else if (value && typeof value === 'object') {
    for (const [name, item] of Object.entries(value)) {
      sumNumbers(item, pattern, key ? `${key}.${name}` : name, totals);
    }
  }
  return totals;
}

async function step(name, task, fatal = false) {
  const started = Date.now();
  const failureCount = failures.length;
  console.log(`開始: ${name}`);
  try {
    await task();
  } catch (error) {
    const status = await ref('status').textContent({timeout: 1000}).catch(() => '（パネルなし）');
    failures.push(`${name}: ${error.message}\n  検証パネル: ${status}`);
    await page.screenshot({
      path: path.join(outDir, `failure_${String(steps.length + 1).padStart(2, '0')}.png`),
      timeout: MINUTE
    }).catch(() => {});
    if (fatal) throw error;
    if (await ref('cancel').isVisible().catch(() => false)) {
      await ref('cancel').click().catch(() => {});
      await waitForRun().catch(() => {});
    }
    if (await ref('viewer').isVisible().catch(() => false)) {
      await action('viewer-close').click().catch(() => {});
    }
  } finally {
    const ok = failures.length === failureCount;
    steps.push({name, ok, seconds: (Date.now() - started) / 1000});
    console.log(`${ok ? '成功' : '失敗'}: ${name}`);
  }
}

// ---- テスト内容 ----

async function importModels(origin) {
  await page.goto(`${origin}/`);
  await page.waitForLoadState('networkidle');
  await page.locator('#file').setInputFiles(fileA);
  await page.locator('.A .stats b').first().waitFor({state: 'visible', timeout: LOAD_TIMEOUT});
  await page.locator('#repairMode').click();
  await page.locator('#file').setInputFiles(fileB);
  await page.locator('.B .stats b').first().waitFor({state: 'visible', timeout: LOAD_TIMEOUT});
}

async function testCompare() {
  await setCompare({layout: 'ab', preset: 'current', diff: true});
  await run();
  await shot('compare_ab');

  await ref('output').locator('img').first().click();
  await ref('viewer').waitFor({state: 'visible'});
  await shot('viewer');
  const image = await saveDownload(() => action('viewer-save').click(), 'viewer_image.png');
  const {width, height} = pngSize(fs.readFileSync(image));
  assert.ok(width > 0 && height > 0, '個別PNGの寸法が不正です。');
  if (await ref('viewerNext').isEnabled()) {
    const title = await ref('viewerTitle').textContent();
    const info = await ref('viewerInfo').textContent();
    await ref('viewerNext').click();
    const changed = title !== await ref('viewerTitle').textContent() ||
      info !== await ref('viewerInfo').textContent();
    assert.ok(changed, '次の画像に切り替わりません。');
  }
  await action('viewer-close').click();
  await ref('viewer').waitFor({state: 'hidden'});

  const memo = '統合テストのメモ\n2行目';
  await dialog().locator('.ins-memo textarea').fill(memo);
  const record = await saveRecord('compare_ab.json');
  assert.equal(record.memo, memo, 'JSONのメモが一致しません。');
  const zipped = await saveAndCheckZip('compare_ab.zip', 3);
  assert.equal(zipped.memo, memo, 'ZIP内のメモが一致しません。');

  await page.setViewportSize(NARROW);
  await shot('compare_narrow');
  await page.setViewportSize(WIDE);
}

async function testDirections() {
  await setCompare({layout: 'a', preset: 'six', framing: 'whole'});
  await run();
  await shot('compare_six');
  await saveAndCheckZip('compare_six.zip', 6);
}

async function testLights() {
  await setCompare({layout: 'lights', preset: 'current'});
  await run();
  await shot('compare_lights');
  await saveAndCheckZip('compare_lights.zip', 5);
}

async function testCancel() {
  await setCompare({layout: 'a', preset: 'twelve', framing: 'whole'});
  await beginRun();
  await ref('cancel').click();
  const status = await waitForRun();
  assert.match(status.text, /中止/, `中止後の状態: ${status.text}`);
  assert.ok(await ref('run').isEnabled(), '中止後に再実行できません。');
}

async function testSurfaces() {
  const target = process.env.PROCESS_A_TARGET;
  for (const layout of ['clay', 'wire']) {
    await setCompare({layout, preset: 'current'});
    if (target) {
      await field('target').fill(target);
      await field('framing').selectOption('target');
    } else {
      console.log(`${layout}: 対象の環境変数がないため、現在の画角で全体を比較します。`);
    }
    await run();
    await shot(`compare_${layout}`);
    await saveAndCheckZip(`compare_${layout}.zip`, 2);
  }
}

async function testMesh() {
  await selectTab('mesh');
  await field('target').fill('');
  await run();
  const summary = await dialog()
    .locator('.ins-summary')
    .filter({hasText: '三角形の合計'})
    .innerText();
  await shot('mesh');
  const record = await saveRecord('mesh.json');

  assert.ok(Array.isArray(record.rows) && record.rows.length, 'メッシュ検査の記録にrowsがありません。');
  const triangles = record.rows.reduce((sum, row) => sum + row.triangles, 0);
  assert.ok(Number.isFinite(triangles), '記録の三角形数に数値でない値があります。');
  const shown = summary.match(/三角形の合計：([\d,]+)/)?.[1];
  assert.equal(shown, triangles.toLocaleString('en-US'), '三角形の合計が記録と一致しません。');

  const uvButton = dialog().getByRole('button', {name: 'UV', exact: true});
  const shapeButton = dialog().getByRole('button', {name: '形状', exact: true});
  const tableSwitch = dialog()
    .locator('.ins-table-switch')
    .filter({has: page.getByRole('button', {name: 'UV', exact: true})});
  const shapeBox = tableSwitch.locator('xpath=following-sibling::*[1]');
  const uvBox = tableSwitch.locator('xpath=following-sibling::*[2]');

  await uvButton.click();
  await uvBox.waitFor({state: 'visible'});
  await shapeBox.waitFor({state: 'hidden'});
  assert.equal(await uvButton.getAttribute('aria-pressed'), 'true', 'UVボタンが選択中になっていません。');
  await shot('uv');

  await shapeButton.click();
  await shapeBox.waitFor({state: 'visible'});
  await uvBox.waitFor({state: 'hidden'});

  const totals = sumNumbers(record, /triang|tris|三角|uv/i);
  console.log('三角形・UVの項目別合計:', Object.keys(totals).length ? totals : '該当項目なし');
}

function checkSightRows(record) {
  assert.ok(Array.isArray(record.rows), '見える割合の記録にrowsがありません。');
  assert.equal(record.rows.length, 6, '見える割合の行数が6件ではありません。');
  record.rows.forEach((row, index) => {
    const label = `見える割合の${index + 1}行目`;
    const validPercent = row.percent === null
      || (typeof row.percent === 'number' && row.percent >= 0 && row.percent <= 100);
    assert.ok(validPercent, `${label}のpercentが不正です: ${row.percent}`);
    assert.ok(Number.isInteger(row.pixels), `${label}のpixelsが整数ではありません: ${row.pixels}`);
  });
}

async function testCrossDetails(record) {
  await shot('cross-pair');

  if (record.rows.length > 0) {
    await dialog().locator('button', {hasText: '交点を拡大'}).first().click();
    await ref('viewer').waitFor({state: 'visible'});
    await shot('cross-viewer');
    await action('viewer-close').click();
    await ref('viewer').waitFor({state: 'hidden'});
  }

  await field('selfOnly').setChecked(true);
  try {
    await run();
    const selfRecord = await saveRecord('cross-self.json');
    assert.equal(selfRecord.settings.selfOnly, true);
    assert.ok(Number.isInteger(selfRecord.tested) && selfRecord.tested > 0, '自己交差の検査対象がありません。');
    assert.ok(selfRecord.rows.length <= selfRecord.tested, '自己交差の行数が検査対象数を超えています。');
    for (const row of selfRecord.rows) {
      assert.ok(row.a === row.b, '自己交差の結果に別メッシュの組が含まれています。');
      assert.ok(row.count > 0, '自己交差の件数がありません。');
    }
    await shot('cross-self');
  } finally {
    await field('selfOnly').setChecked(false);
  }
}

async function testPairs() {
  const target = process.env.PROCESS_A_TARGET;
  const other = process.env.PROCESS_A_BLOCK;
  for (const tab of ['cross', 'sight']) {
    await selectTab(tab);
    if (target && other) {
      await field('target').fill(target);
      await field('other').fill(other);
      if (tab === 'sight') {
        await field('preset').selectOption('six');
      }
      await run();
      const record = await saveRecord(`${tab}.json`);
      assert.ok(Object.keys(sumNumbers(record, /./)).length, '記録に数値がありません。');
      if (tab === 'sight') checkSightRows(record);
      if (tab === 'cross') await testCrossDetails(record);
    } else {
      console.log(`${tab}: 対象の環境変数がないため計測を省略し、画面だけ確認します。`);
    }
    await shot(tab);
  }
}

async function testDuplicate() {
  const name = process.env.PROCESS_A_TARGET;
  await selectTab('cross');
  await field('target').fill(name || 'a');
  await field('other').fill(name || 'a');
  const message = await run('error');
  assert.ok(message, 'エラーの説明がありません。');
  console.log(`${name ? '重複指定' : '同じ文字列の指定（重複または該当なし）'}のエラー: ${message}`);
  await shot('duplicate_error');
  await field('target').fill('');
  await field('other').fill('');
}

async function testSettings() {
  const name = '統合テスト条件';
  const angles = '0:0, 30:10';
  const assertRestored = async () => {
    await page.waitForFunction(
      () => document.querySelector('#inspection [name="preset"]').value === 'custom',
      null,
      {polling: 100}
    );
    assert.equal(await field('angleText').inputValue(), angles, '角度列が復元されません。');
  };
  const changeForm = async () => {
    await field('angleText').fill('90:0');
    await field('preset').selectOption('six');
  };

  await setCompare({layout: 'a', preset: 'custom'});
  await field('angleText').fill(angles);
  const details = dialog().locator('details.ins-saved');
  if (!await details.evaluate(node => node.open)) await details.locator('summary').click();
  await ref('savedName').fill(name);
  await action('save-settings').click();
  await waitForStatus('保存しました');

  await changeForm();
  await ref('savedList').selectOption(name);
  await action('load-settings').click();
  await waitForStatus('呼び出しました');
  await assertRestored();

  const {file, content} = await exportSettings('settings.json');
  assert.equal(content.version, 1);
  assert.equal(content.settings.angleText, angles);
  await changeForm();
  await ref('settingsFile').setInputFiles(file);
  await assertRestored();
  await shot('settings');
}

async function testReopen() {
  await closeInspection();
  await openInspection();
  assert.ok((await ref('nameA').textContent()).trim(), '再表示後にAの名前がありません。');
  assert.ok(await ref('run').isEnabled(), '再表示後に検査を実行できません。');
}

async function createTestArt() {
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 600;
    canvas.height = 900;
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, 600, 900);
    context.fillStyle = '#506080';
    context.beginPath();
    context.ellipse(300, 450, 150, 350, 0, 0, Math.PI * 2);
    context.fill();
    return canvas.toDataURL('image/png').split(',')[1];
  });
  const file = path.join(outDir, 'test-art.png');
  fs.writeFileSync(file, Buffer.from(base64, 'base64'));
  return file;
}

async function testArt() {
  const art = await createTestArt();
  await closeInspection();
  await page.locator('#double').click();
  await page.locator('.B input[type="file"]:not(#artFile)').first().setInputFiles(art);

  // 画像の読み込み完了は、検証画面を開いたときのBの名前で判断する。
  for (let attempt = 0; attempt < 15; attempt += 1) {
    await openInspection();
    if ((await ref('nameB').textContent()).includes('test-art')) break;
    await closeInspection();
    await sleep(1000);
  }
  await openInspection();
  await setCompare({layout: 'ab', preset: 'current', diff: true});
  await run();
  assert.ok((await ref('nameB').textContent()).includes('test-art'), 'Bがtest-artになっていません。');
  await shot('compare_art');
  const record = await saveAndCheckZip('compare_art.zip', 3);
  assert.strictEqual(record.models.b.id, null, '画像のBにモデルIDが記録されています。');
  assert.strictEqual(record.models.b.digest, null, '画像のBにdigestが記録されています。');
  assert.ok(record.models.b.name.includes('test-art'), 'ZIPの記録のBがtest-artではありません。');
}

async function testFiles() {
  const art = await createTestArt();
  await openInspection();
  await setCompare({layout: 'files', preset: 'current', diff: true});
  await ref('files').setInputFiles([art]);
  await run();
  await shot('compare_files');
  await saveAndCheckZip('compare_files.zip', 3);
}

async function testAll(origin) {
  let before;
  let camera;
  await step('モデルA・Bの読み込み', () => importModels(origin), true);
  await step('検証前の描画を記録', async () => {
    before = await captureMain('main_before');
    await openInspection();
    camera = await readCamera('camera_before.json');
  }, true);
  await step('A・Bと差分の比較、拡大、メモ、保存', testCompare);
  await step('A全体の6方向', testDirections);
  await step('Aの5照明', testLights);
  await step('検査の中止', testCancel);
  await step('Aと無地・ワイヤの比較', testSurfaces);
  await step('全メッシュの計測', testMesh);
  await step('干渉・見える割合', testPairs);
  await step('対象と相手の重複エラー', testDuplicate);
  await step('条件の保存・呼び出し・読み書き', testSettings);
  await step('閉じて再度開く', testReopen);
  await step('カメラとメイン描画の維持', async () => {
    const after = await readCamera('camera_after.json');
    if (camera) assertClose(after, camera);
    else console.log('書き出した条件に視点がないため、カメラは描画だけで比較します。');
    await closeInspection();
    const images = await captureMain('main_after');
    for (const side of ['A', 'B']) {
      assert.ok(images[side].equals(before[side]), `${side}のメイン描画が変化しました。`);
    }
  });
  await step('Bの設定画との差分', testArt);
  await step('資料ファイルとの差分', testFiles);
}

async function main() {
  for (const file of [binary, fileA, fileB]) {
    assert.ok(fs.statSync(file).isFile(), `ファイルではありません: ${file}`);
  }
  fs.mkdirSync(path.dirname(outDir), {recursive: true});
  fs.mkdirSync(outDir);
  fs.mkdirSync(dataDir);

  const server = startServer();
  let browser;
  try {
    const origin = await waitForOrigin(server);
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROME_PATH || undefined,
      args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']
    });
    const context = await browser.newContext({
      viewport: WIDE,
      acceptDownloads: true,
      serviceWorkers: 'block'
    });
    page = await context.newPage();
    page.setDefaultTimeout(MINUTE);
    page.on('pageerror', error => pageErrors.push(`pageerror: ${error.message}`));
    page.on('crash', () => pageErrors.push('ページがクラッシュしました。'));
    page.on('console', message => {
      const text = message.text();
      const graphicsError = message.type() === 'error' && /webgl|shader/i.test(text);
      if (graphicsError || /context lost/i.test(text)) pageErrors.push(`WebGL: ${text}`);
    });
    await isolatePage(origin);
    await testAll(origin);
  } catch (error) {
    if (!failures.some(text => text.includes(error.message))) failures.push(error.stack);
  } finally {
    await browser?.close().catch(error => failures.push(`ブラウザの終了: ${error.message}`));
    await stopServer(server).catch(error => failures.push(`サーバーの停止: ${error.message}`));
  }

  failures.push(...pageErrors);
  fs.writeFileSync(
    path.join(outDir, 'report.json'),
    JSON.stringify({client: useClient, steps, failures}, null, 2)
  );
  if (failures.length) {
    console.error(`失敗: ${failures.length}件\n- ${failures.join('\n- ')}`);
    process.exitCode = 1;
  } else {
    console.log(`すべて成功しました。結果: ${outDir}`);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
