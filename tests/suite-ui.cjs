'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { withSession } = require('../scripts/prism-api.cjs');

const [binary, fileA, fileB, outputArg] = process.argv.slice(2);
const target = process.env.PROCESS_A_TARGET;
const other = process.env.PROCESS_A_BLOCK;
const LIMIT = 300000;
const EVIL = '<img src=x onerror=alert(1)></script>"&\'試験';
const FORMULA = '=HYPERLINK("x")';
const KINDS = [
  'compare', 'three', 'layers', 'measure', 'silhouette', 'occlusion',
  'collision', 'surface', 'mesh', 'vertices', 'lines',
];
const FINAL = ['completed', 'cancelled', 'failed'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function limited(promise, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: 時間切れです`)), LIMIT);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function readZip(bytes) {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'ZIPの終端がありません');
  const files = new Map();
  let at = bytes.readUInt32LE(end + 16);
  for (let i = 0; i < bytes.readUInt16LE(end + 10); i += 1) {
    assert.equal(bytes.readUInt32LE(at), 0x02014b50, 'ZIPの目次が壊れています');
    const method = bytes.readUInt16LE(at + 10);
    const packed = bytes.readUInt32LE(at + 20);
    const nameSize = bytes.readUInt16LE(at + 28);
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.toString('utf8', at + 46, at + 46 + nameSize);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const body = bytes.subarray(start, start + packed);
    assert.ok(!name.includes('..') && !/^[\\/]|:/.test(name), `ZIP内の名前が危険です: ${name}`);
    files.set(name, method === 8 ? zlib.inflateRawSync(body) : body);
    at += 46 + nameSize + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  return files;
}

function sameCamera(actual, expected) {
  const flat = (view) => [view.yaw, view.pitch, ...view.focus, view.span];
  const wanted = flat(expected);
  flat(actual).forEach((value, i) => {
    assert.ok(Math.abs(value - wanted[i]) < 1e-4, `カメラが一致しません: ${value} / ${wanted[i]}`);
  });
}

function checkReport(report, kinds) {
  assert.equal(report.type, 'prism-inspection-set');
  assert.equal(report.version, 1);
  assert.ok(report.id && Number.isFinite(new Date(report.createdAt).getTime()));
  assert.ok(report.models.a.id && report.models.a.digest);
  assert.deepEqual(report.steps.map((result) => result.step.kind), kinds);
  const failed = report.steps.filter((result) => result.status === 'failed' || result.error);
  assert.deepEqual(failed.map((result) => result.step.kind), [], '失敗した検査があります');
  for (const { step, rows, warnings, images, data } of report.steps) {
    assert.ok(!JSON.stringify(step).includes('data:image'), `${step.kind}: 条件に画像が残っています`);
    assert.ok([step.view.yaw, step.view.pitch, step.view.span, ...step.view.focus].every(Number.isFinite));
    assert.ok(Number.isInteger(step.size));
    assert.ok(Array.isArray(warnings) && data && typeof data === 'object');
    const markerErrors = warnings.filter((text) => /位置マーカー.*描画できません/.test(text));
    assert.deepEqual(markerErrors, [], `${step.kind}: 位置マーカーを描画できていません`);
    assert.ok(rows.length + images.length > 0, `${step.kind}: 結果が空です`);
    for (const row of rows) assert.ok(typeof row.label === 'string' && 'value' in row);
    for (const image of images) {
      assert.ok(image.label);
      assert.match(image.url.slice(0, 40), /^data:image\/png;base64,/);
    }
  }
}

async function suite(page, output) {
  const failures = [];
  const pageErrors = [];
  const external = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('dialog', (dialog) => dialog.accept().catch(() => {}));
  page.on('request', (request) => {
    const url = new URL(request.url());
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (/^(https?|wss?):$/.test(url.protocol) && !local) external.push(url.origin);
  });

  const api = (method, input = {}) => limited(
    page.evaluate((call) => window.PRISMD[call.method](call.input), { method, input }),
    method,
  );
  const rejected = async (method, input, label) => {
    const message = await limited(page.evaluate(async (call) => {
      try {
        await window.PRISMD[call.method](call.input);
        return null;
      } catch (error) {
        return String(error?.message || error);
      }
    }, { method, input }), label);
    assert.ok(message, `拒否されませんでした: ${label}`);
  };
  const poll = async (id) => {
    const deadline = Date.now() + LIMIT;
    while (Date.now() < deadline) {
      const result = await api('getResults', { id });
      if (FINAL.includes(result.state)) return result;
      await sleep(200);
    }
    throw new Error('検査の完了を待てませんでした');
  };
  const check = async (name, work) => {
    try {
      await work();
      console.log(`OK  ${name}`);
    } catch (error) {
      failures.push(name);
      console.error(`NG  ${name}: ${error.stack || error}`);
      if (failures.length === 1) {
        await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
      }
    }
  };

  const small = (kind, extra = {}) => ({ kind, target, size: 256, ...extra });
  let report;
  let asyncId;
  let html;
  let zip;
  let suiteInput;

  await check('モデルとパーツの一覧・読み込み', async () => {
    const before = await api('inspect', small('mesh'));
    checkReport(before, ['mesh']);
    const { id, digest } = before.models.a;
    const models = await api('listModels');
    assert.ok(models.every((model) => model.id && typeof model.name === 'string'));
    assert.ok(models.some((model) => model.id === id), '現在のモデルが一覧にありません');
    await api('loadModel', { slot: 'a', id });
    for (const slot of ['a', 'b']) {
      const parts = await api('listParts', { slot });
      assert.ok(parts.length, `${slot}のパーツがありません`);
      assert.ok(parts.every((part) => typeof part.name === 'string' && Array.isArray(part.materials)));
    }
    const after = await api('inspect', small('mesh'));
    assert.equal(after.models.a.digest, digest);
  });

  await check('カメラの取得と設定', async () => {
    const original = await api('getCamera');
    const wanted = { ...original, yaw: 25, pitch: 5 };
    sameCamera(await api('setCamera', wanted), wanted);
    sameCamera(await api('getCamera'), wanted);
    sameCamera(await api('setCamera', original), original);
  });

  await check('全11種類の一括検査とカメラの保持', async () => {
    const reference = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 256;
      const context = canvas.getContext('2d');
      context.fillStyle = '#fff';
      context.fillRect(0, 0, 256, 256);
      context.fillStyle = '#36c';
      context.arc(128, 128, 70, 0, Math.PI * 2);
      context.fill();
      return canvas.toDataURL('image/png');
    });
    const camera = await api('getCamera');
    const options = {
      compare: { useB: true, label: FORMULA },
      three: { target: '', alignment: 'none', view: { yaw: 30 } },
      layers: { target: '', modes: ['color', 'clay', 'albedo', 'grid'] },
      measure: { other, axis: 'y' },
      silhouette: { useB: true, alignment: 'none' },
      occlusion: { other },
      collision: { other },
      surface: { textureSize: 256 },
      lines: { cvMode: 'edges' },
    };
    const steps = KINDS.map((kind) => small(kind, options[kind]));
    suiteInput = { name: EVIL, steps, reference };
    report = await api('runInspectionSet', suiteInput);
    checkReport(report, KINDS);
    assert.equal(report.name, EVIL);
    assert.ok(report.models.b?.digest, 'Bの情報がありません');
    assert.ok(report.steps.every((result) => result.step.size === 256));
    const byKind = Object.fromEntries(report.steps.map((result) => [result.step.kind, result]));
    assert.equal(byKind.three.step.view.yaw, 30);
    assert.ok(byKind.compare.images.length >= 2);
    assert.ok(byKind.three.images.length >= 3);
    assert.ok(byKind.layers.images.length >= 4);
    assert.match(JSON.stringify({ ...byKind.three, images: [] }), /[0-9a-f]{64}/i);
    sameCamera(await api('getCamera'), camera);
  });

  await check('個別の検査メソッド', async () => {
    checkReport(await api('compare', small('compare', { size: 384 })), ['compare']);
    checkReport(await api('measureGap', small('measure', { other })), ['measure']);
    checkReport(await api('checkCollision', small('collision', { other })), ['collision']);
  });

  await check('非同期の実行・中止・結果の分離', async () => {
    asyncId = (await api('submit', { name: EVIL, steps: [small('layers'), small('mesh')] })).id;
    const result = await poll(asyncId);
    assert.equal(result.state, 'completed', result.error);
    assert.equal(result.done, result.total);
    checkReport(result.report, ['layers', 'mesh']);
    const name = await page.evaluate(async (id) => {
      const first = await window.PRISMD.getResults({ id });
      first.report.name = '改変';
      return (await window.PRISMD.getResults({ id })).report.name;
    }, asyncId);
    assert.equal(name, EVIL, '返却値の変更が保存結果に影響しました');
    const ids = await page.evaluate(async (steps) => {
      const first = await window.PRISMD.submit({ name: '中止1', steps });
      const second = await window.PRISMD.submit({ name: '中止2', steps });
      await window.PRISMD.cancel({ id: second.id });
      await window.PRISMD.cancel({ id: first.id });
      return [first.id, second.id];
    }, Array.from({ length: 8 }, () => small('layers')));
    for (const id of ids) assert.equal((await poll(id)).state, 'cancelled');
    await rejected('getResults', { id: 'missing-job' }, '存在しない検査');
  });

  await check('不正な入力の拒否', async () => {
    const missing = 'no-such-part-7f3a9c';
    const bad = {
      '不明な種類': { kind: 'unknown' },
      '小さすぎる画像': small('layers', { size: 100 }),
      '整数でない画像サイズ': small('layers', { size: 256.5 }),
      '不明な照明': small('layers', { light: 'neon' }),
      '範囲外のしきい値': small('silhouette', { threshold: 0 }),
      '負の表示範囲': small('layers', { view: { span: -1 } }),
      '存在しないパーツ': small('layers', { target: missing }),
      '外部の参照画像': small('silhouette', { reference: 'https://example.invalid/a.png' }),
    };
    for (const [label, step] of Object.entries(bad)) {
      await rejected('runInspectionSet', { name: '不正', steps: [step] }, label);
    }
    await rejected('runInspectionSet', { name: '空', steps: [] }, '空の工程');
    const many = Array.from({ length: 65 }, () => small('mesh'));
    await rejected('runInspectionSet', { name: '多数', steps: many }, '65工程');
    await rejected('listParts', { slot: 'c' }, '不明なスロット');
    await rejected('setCamera', { span: 0 }, '表示範囲0');
    checkReport(await api('inspect', small('mesh')), ['mesh']);
  });

  await check('HTML・JSON・ZIPの書き出し', async () => {
    assert.ok(report && asyncId, '書き出す検査結果がありません');
    const save = async (input) => {
      const file = await api('exportReport', input);
      assert.ok(file.name && !/[\\/:*?"<>|]/.test(file.name), 'ファイル名が安全ではありません');
      assert.ok(file.mime);
      return Buffer.from(file.base64, 'base64');
    };
    const json = JSON.parse((await save({ report, format: 'json' })).toString('utf8'));
    assert.equal(json.name, EVIL);
    assert.equal(json.steps.length, KINDS.length);
    html = await save({ report, format: 'html' });
    const audit = await page.evaluate((source) => {
      const doc = new DOMParser().parseFromString(source, 'text/html');
      const urls = [...doc.querySelectorAll('[src], link[href]')]
        .map((el) => el.getAttribute('src') || el.getAttribute('href'));
      return {
        injected: doc.querySelectorAll('[onerror]').length,
        remote: urls.filter((url) => !url.startsWith('data:')).length,
        images: doc.images.length,
        named: doc.body.textContent.includes('<img src=x onerror=alert(1)>'),
      };
    }, html.toString('utf8'));
    assert.deepEqual({ ...audit, images: audit.images > 0 }, { injected: 0, remote: 0, images: true, named: true });
    zip = await save({ report, format: 'zip' });
    const files = readZip(zip);
    const csv = [...files].filter(([name]) => /\.csv$/i.test(name));
    assert.ok(csv.length, 'ZIPにCSVがありません');
    for (const [, body] of csv) assert.doesNotMatch(body.toString('utf8'), /(^|[,"\ufeff])=HYPERLINK/m);
    assert.ok([...files.keys()].some((name) => /\.png$/i.test(name)), 'ZIPに画像がありません');
    readZip(await save({ id: asyncId, format: 'zip' }));
    await rejected('exportReport', { id: asyncId, format: 'exe' }, '不明な形式');
  });

  await check('高速検査の再実行とキャッシュの一致', async () => {
    assert.ok(report && suiteInput, '比較元の検査結果がありません');
    const digests = (images) => limited(page.evaluate(async (list) => {
      const results = [];
      for (const { label, url } of list) {
        const bytes = Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), (char) => char.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
        const sha256 = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
        results.push({ label, width: canvas.width, height: canvas.height, sha256 });
      }
      return results;
    }, images), '画像の照合');
    // 統計の置き場所は固定せず、steps 以外にある「〜hit(s)」の数値を集める。見つからなければ失敗とする。
    const countHits = (value) => Object.entries(value ?? {}).reduce((found, [key, item]) => {
      if (key === 'steps') return found;
      if (typeof item === 'number') return /hits?$/i.test(key) ? [...found, item] : found;
      return item && typeof item === 'object' ? [...found, ...countHits(item)] : found;
    }, []);
    const expected = [];
    for (const { images } of report.steps) expected.push(await digests(images));
    const camera = await api('getCamera');
    const hits = [];
    for (const extra of [{ clearCache: true }, {}]) {
      const run = await api('runInspectionSet', { ...suiteInput, fast: true, ...extra });
      checkReport(run, KINDS);
      assert.equal(run.models.a.digest, report.models.a.digest);
      assert.equal(run.models.b?.digest, report.models.b?.digest);
      for (const [i, result] of run.steps.entries()) {
        const before = report.steps[i];
        for (const key of ['step', 'rows', 'warnings']) {
          assert.deepEqual(result[key], before[key], `${KINDS[i]}: ${key}が通常の検査と一致しません`);
        }
        assert.deepEqual(await digests(result.images), expected[i], `${KINDS[i]}: 画像が通常の検査と一致しません`);
      }
      sameCamera(await api('getCamera'), camera);
      const found = countHits(run);
      assert.ok(found.length, `キャッシュの統計がありません（項目: ${Object.keys(run).join(', ')}）`);
      hits.push(found.reduce((sum, count) => sum + count, 0));
    }
    assert.ok(hits[1] > hits[0], `再実行でキャッシュが使われていません: ${hits.join(' → ')}`);
  });

  const panel = page.locator('#insSuite');
  const kind = panel.locator('select:has(option[value="occlusion"])').first();
  const targetInput = panel.locator('input[list="insSuite-a"]').first();
  let opened = false;
  const requireOpen = () => assert.ok(opened, '検査画面が開いていないため確認できません');
  const open = async () => {
    opened = false;
    const button = page.locator('#insSuiteOpen');
    if (!(await button.isVisible())) await page.locator('#inspectionOpen').click({ timeout: 15000 });
    await button.waitFor({ state: 'visible', timeout: 15000 });
    await button.click({ timeout: 15000 });
    await panel.waitFor({ state: 'visible', timeout: 15000 });
    opened = true;
  };

  await check('画面からの検査', async () => {
    await page.setViewportSize({ width: 1440, height: 920 });
    await open();
    await page.screenshot({ path: path.join(output, 'editor.png') });
    await page.setViewportSize({ width: 1280, height: 900 });
    for (const [value, field] of [['measure', 'other'], ['surface', 'targetB']]) {
      await kind.selectOption(value);
      await panel.locator(`[data-field="${field}"]`).first().waitFor({ state: 'visible', timeout: 15000 });
    }
    await kind.selectOption('layers');
    await targetInput.fill('');
    await targetInput.press('Tab');
    await panel.locator('[data-act="run"]').click();
    try {
      await panel.locator('[data-act="html"]:not([disabled])').waitFor({ state: 'attached', timeout: 60000 });
    } catch (error) {
      const status = await panel.locator('[role="status"]').allTextContents().catch(() => []);
      const text = status.map((item) => item.trim()).filter(Boolean).join(' / ') || '表示なし';
      throw new Error(`検査結果を60秒以内に確認できません（状態: ${text}）`, { cause: error });
    }
    const shots = panel.locator('.shot img');
    const widths = await shots.evaluateAll((images) => Promise.all(images.map(async ({ src }) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      return image.naturalWidth;
    })));
    assert.ok(widths.length >= 4 && widths.every((width) => width >= 256), '結果画像が不足しています');
    await shots.first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, 'suite.png') });
    await targetInput.fill(target);
    await targetInput.press('Tab');
  });

  await check('保存と再表示', async () => {
    requireOpen();
    await kind.selectOption('layers', { timeout: 15000 });
    await targetInput.fill(target, { timeout: 15000 });
    await targetInput.press('Tab');
    await panel.locator('[data-act="save"]').first().click({ timeout: 15000 });
    await panel.locator('[role="status"]').filter({ hasText: '保存' }).first().waitFor({ timeout: 15000 });
    const close = panel.locator('[data-act="close"]').first();
    if (await close.count()) await close.click();
    else await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    await open();
    assert.equal(await kind.inputValue(), 'layers');
    assert.equal(await targetInput.inputValue(), target);
  });

  await check('狭い画面の表示', async () => {
    requireOpen();
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(300);
    const size = await panel.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return { left: box.left, right: box.right, extra: el.scrollWidth - el.clientWidth, width: innerWidth };
    });
    await page.screenshot({ path: path.join(output, 'suite-narrow.png') });
    assert.ok(size.left >= -1 && size.right <= size.width + 1, '画面の外にはみ出しています');
    assert.ok(size.extra <= 1, `横に${size.extra}pxはみ出しています`);
  });

  await check('ページエラーと外部通信なし', async () => {
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(external, []);
  });

  if (failures.length) throw new Error(`${failures.length}件失敗: ${failures.join('、')}`);
  fs.writeFileSync(path.join(output, 'sample.zip'), zip);
  fs.writeFileSync(path.join(output, 'report.html'), html);
}

async function main() {
  assert.ok(binary && fileA && fileB && outputArg, '使い方: node tests/suite-ui.cjs 実行ファイル A.glb B.glb 新規出力先');
  assert.ok(target && other, 'PROCESS_A_TARGET と PROCESS_A_BLOCK を指定してください');
  const output = path.resolve(outputArg);
  fs.mkdirSync(output);
  await withSession(binary, fileA, fileB, async (page) => {
    const gpu = await page.locator('.A .stage canvas').first().evaluate((canvas) => {
      const gl = canvas.getContext('webgl2');
      const info = gl?.getExtension('WEBGL_debug_renderer_info');
      return {
        renderer: gl ? String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || '') : '',
        powerPreference: gl?.getContextAttributes()?.powerPreference
      };
    });
    if (!gpu.renderer || /swiftshader|llvmpipe|softpipe|lavapipe|basic render|\bwarp\b|software|^webkit webgl$/i.test(gpu.renderer)) {
      throw new Error(`AのビューアーがハードウェアGPUで描画されていません: ${gpu.renderer || '不明'}`);
    }
    if (gpu.powerPreference !== 'high-performance') {
      throw new Error(`AのビューアーのpowerPreferenceが想定と異なります: ${gpu.powerPreference}`);
    }
    await suite(page, output);
  });
  console.log('すべての検査に合格しました');
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
