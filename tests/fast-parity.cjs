'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { withSession, callApi } = require('../scripts/prism-api.cjs');

const [binary, fileA, fileB] = process.argv.slice(2);
const MODES = ['color', 'clay', 'wire', 'albedo', 'grid', 'mask'];
const SIZE = 512;
const LIGHTS = ['normal', 'left'];
const LIMIT = 600000;
const PNG_SIGNATURE = '89504e470d0a1a0a';
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const pad = (number) => String(number).padStart(2, '0');
const seconds = (ms) => `${(ms / 1000).toFixed(3)}秒`;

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

// ブラウザー内で実行する。画素は転送せず、比較結果だけを返す。
function installHelpers() {
  const baselines = new Map();
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) throw new Error('画素の比較に使うWebGL2を利用できません');
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());

  // 2Dキャンバスの乗算済みアルファによる丸めを避け、RGBAをそのまま読み取る。
  async function decode(url) {
    const prefix = 'data:image/png;base64,';
    if (!url.startsWith(prefix)) throw new Error('結果の画像がPNGではありません');
    const bytes = Uint8Array.from(atob(url.slice(prefix.length)), (char) => char.charCodeAt(0));
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), {
      premultiplyAlpha: 'none', colorSpaceConversion: 'none',
    });
    const { width, height } = bitmap;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    bitmap.close();
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, gl.getParameter(gl.TEXTURE_BINDING_2D), 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('画素を読み取る準備ができません');
    }
    const pixels = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const error = gl.getError();
    if (error) throw new Error(`画素の読み取りに失敗しました: ${error}`);
    const sha = [...hash].map((value) => value.toString(16).padStart(2, '0')).join('');
    return { width, height, pixels, bytes: bytes.length, sha };
  }

  function difference(actual, expected) {
    if (!expected || actual.width !== expected.width || actual.height !== expected.height) {
      return { sizeMismatch: true, pixels: -1, max: -1 };
    }
    const left = new Uint32Array(actual.pixels.buffer);
    const right = new Uint32Array(expected.pixels.buffer);
    let pixels = 0;
    let max = 0;
    for (let i = 0; i < left.length; i += 1) {
      if (left[i] === right[i]) continue;
      pixels += 1;
      for (let c = i * 4; c < i * 4 + 4; c += 1) {
        max = Math.max(max, Math.abs(actual.pixels[c] - expected.pixels[c]));
      }
    }
    return { sizeMismatch: false, pixels, max };
  }

  window.__fastParity = {
    async run({ params, save, against }) {
      const started = performance.now();
      const report = await window.PRISMD.runInspectionSet(params);
      const ms = performance.now() - started;
      const baseline = against ? baselines.get(against) : null;
      if (against && !baseline) throw new Error(`比較元がありません: ${against}`);
      const saved = [];
      const steps = [];
      for (const [s, result] of report.steps.entries()) {
        const images = [];
        saved.push([]);
        for (const [i, image] of result.images.entries()) {
          const decoded = await decode(image.url);
          const colors = new Uint32Array(decoded.pixels.buffer);
          images.push({
            label: image.label,
            width: decoded.width,
            height: decoded.height,
            bytes: decoded.bytes,
            sha: decoded.sha,
            flat: colors.every((value) => value === colors[0]),
            opaque: colors.every((value) => value >>> 24 === 255),
            diff: baseline ? difference(decoded, baseline[s]?.[i]) : null,
          });
          if (save) saved[s].push(decoded);
        }
        steps.push({
          kind: result.step.kind,
          modes: result.step.modes ?? null,
          rows: result.rows,
          warnings: result.warnings,
          images,
        });
      }
      if (save) baselines.set(save, saved);
      const { a, b } = report.models;
      return {
        id: report.id,
        ms,
        performance: report.performance ?? null,
        models: {
          a: { id: a.id, digest: a.digest },
          b: b ? { id: b.id, digest: b.digest } : null,
        },
        steps,
      };
    },
    // 2つの比較元の間で、一致しない画像の枚数を返す。
    changed(first, second) {
      const left = baselines.get(first).flat();
      const right = baselines.get(second).flat();
      return left.filter((image, i) => difference(image, right[i]).pixels !== 0).length;
    },
  };
}

function readRenderer(page) {
  return page.locator('.A .stage canvas').first().evaluate((canvas) => {
    const gl = canvas.getContext('webgl2');
    if (!gl || gl.isContextLost()) return '';
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || '');
  });
}

function readZip(bytes) {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'ZIPの終端がありません');
  const files = new Map();
  let at = bytes.readUInt32LE(end + 16);
  for (let i = 0; i < bytes.readUInt16LE(end + 10); i += 1) {
    assert.equal(bytes.readUInt32LE(at), 0x02014b50, 'ZIPの目次が壊れています');
    const method = bytes.readUInt16LE(at + 10);
    const crc = bytes.readUInt32LE(at + 16);
    const packed = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameSize = bytes.readUInt16LE(at + 28);
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.toString('utf8', at + 46, at + 46 + nameSize);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50, `ZIPの項目が壊れています: ${name}`);
    assert.ok(method === 0 || method === 8, `不明な圧縮方式です: ${name}`);
    assert.ok(!files.has(name), `ZIP内の名前が重複しています: ${name}`);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const body = bytes.subarray(start, start + packed);
    assert.equal(body.length, packed, `ZIPの項目が途中で切れています: ${name}`);
    const data = method === 8 ? zlib.inflateRawSync(body) : body;
    assert.equal(data.length, size, `展開後のサイズが一致しません: ${name}`);
    if (typeof zlib.crc32 === 'function') assert.equal(zlib.crc32(data), crc, `CRCが一致しません: ${name}`);
    files.set(name, data);
    at += 46 + nameSize + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  return files;
}

function checkZip(files, result, compact) {
  const expected = new Map();
  result.steps.forEach((step, s) => step.images.forEach((image, i) => {
    expected.set(`images/step-${pad(s + 1)}_image-${pad(i + 1)}.png`, image);
  }));
  const names = [...expected.keys()];
  assert.deepEqual([...files.keys()].filter((name) => name.startsWith('images/')).sort(), [...names].sort());
  for (const [name, image] of expected) {
    const body = files.get(name);
    assert.equal(body.toString('hex', 0, 8), PNG_SIGNATURE, `PNGではありません: ${name}`);
    assert.equal(body.length, image.bytes, `画像のサイズが一致しません: ${name}`);
    assert.equal(body.readUInt32BE(16), image.width, `画像の幅が一致しません: ${name}`);
    assert.equal(body.readUInt32BE(20), image.height, `画像の高さが一致しません: ${name}`);
    assert.equal(sha256(body), image.sha, `画像の内容が一致しません: ${name}`);
  }
  assert.ok(files.has('report.html') && files.has('report.json'), 'レポート本体がありません');
  const html = files.get('report.html').toString('utf8');
  const json = files.get('report.json').toString('utf8');
  const report = JSON.parse(json);
  assert.equal(report.id, result.id);
  const links = html.split(' src="').slice(1).map((text) => text.slice(0, text.indexOf('"')));
  const urls = report.steps.flatMap((step) => step.images.map((image) => image.url));
  assert.equal(links.length, names.length, 'HTMLの画像数が一致しません');
  assert.equal(urls.length, names.length, 'JSONの画像数が一致しません');
  if (compact) {
    assert.deepEqual(links, names, 'HTMLの画像リンクが一致しません');
    assert.deepEqual(urls, names, 'JSONの画像リンクが一致しません');
    assert.ok(!html.includes('data:image') && !json.includes('data:image'), '画像が重複して埋め込まれています');
    return;
  }
  const prefix = 'data:image/png;base64,';
  for (const [label, sources] of [['HTML', links], ['JSON', urls]]) {
    sources.forEach((source, i) => {
      assert.ok(source.startsWith(prefix), `${label}に画像が埋め込まれていません: ${names[i]}`);
      const hash = sha256(Buffer.from(source.slice(prefix.length), 'base64'));
      assert.equal(hash, expected.get(names[i]).sha, `${label}の画像が一致しません: ${names[i]}`);
    });
  }
}

async function parity(page) {
  const renderer = await readRenderer(page);
  assert.ok(renderer, 'GPUレンダラーを確認できません');
  console.log(`GPUレンダラー: ${renderer}`);
  const { yaw, pitch, focus, span } = await callApi(page, 'getCamera', {});
  const view = { yaw, pitch, focus, span };
  const moved = { yaw: yaw + 35, pitch: pitch > 0 ? pitch - 10 : pitch + 10, focus, span: span * 0.8 };
  console.log(`照明: ${LIGHTS[0]} → ${LIGHTS[1]} / 画像サイズ: ${SIZE}px / モード: ${MODES.join(', ')}`);

  const steps = (camera, light) => {
    const common = { target: '', size: SIZE, view: camera, light };
    const layers = { ...common, kind: 'layers', modes: MODES };
    return fileB ? [layers, { ...common, kind: 'compare', useB: true }] : [layers];
  };
  const base = steps(view, LIGHTS[0]);
  const camera = steps(moved, LIGHTS[0]);
  const light = steps(view, LIGHTS[1]);
  const sets = { base, camera, light, mixed: [...base, ...camera, ...light, ...base] };

  await page.evaluate(installHelpers);
  const failures = [];
  const timings = [];
  const references = {};
  const check = async (name, work) => {
    try {
      await work();
      console.log(`OK  ${name}`);
    } catch (error) {
      failures.push(name);
      console.error(`NG  ${name}: ${error.stack || error}`);
    }
  };
  const run = async (label, key, { fast = false, clearCache = false, save, against } = {}) => {
    const params = { name: label, steps: sets[key], ...(fast && { fast }), ...(clearCache && { clearCache }) };
    const result = await limited(
      page.evaluate((input) => window.__fastParity.run(input), { params, save, against }),
      label,
    );
    timings.push({ label, ms: result.ms });
    console.log(`時間 ${label}: ${seconds(result.ms)} / performance: ${JSON.stringify(result.performance)}`);
    assert.equal(result.steps.length, sets[key].length, '工程の数が一致しません');
    assert.equal(result.performance !== null, fast, '高速実行の計測情報の有無が正しくありません');
    for (const step of result.steps) {
      assert.ok(step.images.length >= (step.kind === 'layers' ? MODES.length : 1), `${step.kind}: 画像が不足しています`);
      if (step.kind !== 'layers') continue;
      assert.deepEqual(step.modes, MODES, '表示モードが一致しません');
      const flat = step.images.filter((image) => image.flat).map((image) => image.label);
      assert.deepEqual(flat, [], '単色の画像があります');
      const transparent = step.images.filter((image) => !image.opaque).map((image) => image.label);
      assert.deepEqual(transparent, [], '不透明でない画像があります');
    }
    return result;
  };
  const match = async (label, key, fast = true, clearCache = false) => {
    const result = await run(label, key, { fast, clearCache, against: key });
    const reference = references[key];
    result.steps.forEach((step, s) => {
      const wanted = reference.steps[s];
      assert.deepEqual(step.images.map((image) => image.label), wanted.images.map((image) => image.label));
      assert.deepEqual(step.rows, wanted.rows, `${step.kind}: 計測値が一致しません`);
      if (JSON.stringify(step.warnings) !== JSON.stringify(wanted.warnings)) {
        console.log(`警告の差 ${label} ${step.kind}: ${JSON.stringify({ 通常: wanted.warnings, 今回: step.warnings })}`);
      }
    });
    const different = result.steps.flatMap((step, s) => step.images
      .filter((image) => image.diff.sizeMismatch || image.diff.pixels)
      .map((image) => `工程${s + 1} ${image.label}: ${JSON.stringify(image.diff)}`));
    assert.deepEqual(different, [], '画素が一致しません');
    return result;
  };
  const cacheHits = (result) => {
    const hits = result.performance?.cache?.hits;
    assert.ok(Number.isInteger(hits), 'キャッシュの利用回数を取得できません');
    return hits;
  };

  for (const key of Object.keys(sets)) references[key] = await run(`通常 ${key}`, key, { save: key });
  await check('カメラと照明の変更が画像に反映される', async () => {
    for (const key of ['camera', 'light']) {
      const count = await page.evaluate((name) => window.__fastParity.changed('base', name), key);
      assert.ok(count > 0, `${key}: 変更前と全画像が同じです`);
    }
  });
  await check('通常の再実行', () => match('通常 base 再実行', 'base', false));
  await check('高速・キャッシュなし', async () => {
    const result = await match('高速 base 初回', 'base', true, true);
    assert.equal(cacheHits(result), 0, '初回にキャッシュが使われています');
  });
  await check('高速・キャッシュあり', async () => {
    const result = await match('高速 base 再実行', 'base');
    assert.ok(cacheHits(result) > 0, '再実行でキャッシュが使われていません');
  });
  await check('高速・カメラ変更', () => match('高速 camera', 'camera'));
  await check('高速・照明変更', () => match('高速 light', 'light'));
  await check('高速・元の条件に戻す', () => match('高速 base 復帰', 'base'));
  await check('高速・キャッシュ破棄後', async () => {
    const result = await match('高速 base 破棄後', 'base', true, true);
    assert.equal(result.models.a.digest, references.base.models.a.digest, 'モデルAが変わっています');
    assert.equal(cacheHits(result), 0, 'キャッシュが破棄されていません');
  });
  await check('高速の後の通常', () => match('通常 base 高速の後', 'base', false));
  await check('高速・条件の混在とZIP・compactの書き出し', async () => {
    const result = await match('高速 mixed', 'mixed');
    const sizes = {};
    for (const format of ['zip', 'compact']) {
      const started = performance.now();
      const file = await limited(callApi(page, 'exportReport', { id: result.id, format }), format);
      const ms = performance.now() - started;
      const bytes = Buffer.from(file.base64, 'base64');
      assert.equal(file.mime, 'application/zip');
      assert.match(file.name, /\.zip$/);
      timings.push({ label: `書き出し ${format}`, ms });
      sizes[format] = bytes.length;
      console.log(`時間 書き出し ${format}: ${seconds(ms)} / ${bytes.length}バイト`);
      checkZip(readZip(bytes), result, format === 'compact');
    }
    assert.ok(sizes.compact < sizes.zip, 'compactがZIPより小さくなっていません');
  });
  await check('GPUが途中で変わらない', async () => assert.equal(await readRenderer(page), renderer));

  console.log(`計測結果: ${JSON.stringify(timings.map(({ label, ms }) => ({ label, ms: Math.round(ms) })))}`);
  if (failures.length) throw new Error(`${failures.length}件失敗: ${failures.join('、')}`);
}

async function main() {
  assert.ok(binary && fileA, '使い方: node tests/fast-parity.cjs 実行ファイル A.glb [B.glb]');
  const files = [fileA, fileB].filter(Boolean);
  const before = files.map((file) => fs.readFileSync(file));
  assert.equal(before[0].toString('latin1', 0, 4), 'glTF', 'モデルAは実物のGLBを指定してください');
  const hashes = before.map(sha256);
  files.forEach((file, i) => console.log(`モデル: ${path.basename(file)} / ${before[i].length}バイト / SHA-256 ${hashes[i]}`));
  await withSession(binary, fileA, fileB, parity);
  assert.deepEqual(files.map((file) => sha256(fs.readFileSync(file))), hashes, '元のモデルが変更されています');
  console.log('すべての検査に合格しました');
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
