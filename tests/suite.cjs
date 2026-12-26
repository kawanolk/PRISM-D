'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'web', name), 'utf8');
const load = (name) => import(`data:text/javascript;base64,${Buffer.from(read(name)).toString('base64')}`);
const scanModule = load('inspection-scan.js');
const surfaceModule = load('inspection-surface.js');

function near(actual, expected, tolerance, label = '値') {
  assert.ok(Number.isFinite(actual), `${label}が有限の数値ではありません: ${actual}`);
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual}(期待値 ${expected} ± ${tolerance})`);
}

// 矩形は[x0, y0, x1, y1, 明度]。終端は含まない。
function picture(width, height, rects) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const [x0, y0, x1, y1, shade = 0] of rects) {
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) data.fill(shade, (y * width + x) * 4, (y * width + x) * 4 + 3);
    }
  }
  return { width, height, data };
}

function plane({ id = 1, name = '板', n = 1, x0 = 0, x1 = 0.1, z = 0, shiftU = 0, skin } = {}) {
  const [p, uv, index] = [[], [], []];
  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      const x = x0 + ((x1 - x0) * i) / n;
      const y = (0.1 * j) / n;
      p.push(x, y, z);
      uv.push(x * 5 + shiftU, y * 5);
      if (i === n || j === n) continue;
      const k = j * (n + 1) + i;
      index.push(k, k + 1, k + n + 2, k, k + n + 2, k + n + 1);
    }
  }
  const mesh = { id, name, p: new Float32Array(p), uv: new Float32Array(uv), index: new Uint32Array(index) };
  if (skin) {
    const count = p.length / 3;
    mesh.skin = {
      names: skin.names,
      joints: new Uint32Array(Array(count).fill(skin.joints).flat()),
      weights: new Float32Array(Array(count).fill(skin.weights).flat()),
    };
  }
  return mesh;
}

const TETRA_FACES = [0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3];

function tetra(size, faces = TETRA_FACES) {
  const p = new Float32Array([0, 0, 0, size, 0, 0, 0, size, 0, 0, 0, size]);
  return { id: 1, name: '四面体', p, index: new Uint32Array(faces), uv: null };
}

const OPTIONS = { samples: 2000 };

test('面比較: 分割が違う平面の1mm移動を両方向で測る', async () => {
  const { surface } = await surfaceModule;
  const result = surface([plane({ n: 3, z: 0.001 })], [plane()], OPTIONS);
  for (const side of [result.before, result.after]) {
    for (const key of ['maxMm', 'p95Mm', 'meanMm', 'rmsMm']) near(side[key], 1, 1e-3, key);
    near(side.overRatio, 1, 1e-9, '超過率');
  }
  near(result.areaDeltaMm2, 0, 0.05, '面積差');
  result.boundsDeltaMm.forEach((value) => near(value, 0, 1e-3, '寸法差'));
});

test('面比較: 2部品に分割しても同じ面なら距離は0', async () => {
  const { surface } = await surfaceModule;
  const halves = [plane({ n: 2, x1: 0.05 }), plane({ id: 2, name: '板2', n: 3, x0: 0.05 })];
  const { before, after, areaDeltaMm2 } = surface(halves, [plane()], OPTIONS);
  near(before.maxMm, 0, 1e-3);
  near(after.maxMm, 0, 1e-3);
  assert.equal(before.over + after.over, 0);
  near(areaDeltaMm2, 0, 0.05);
});

test('面比較: 欠けた範囲は基準→試作だけに現れる', async () => {
  const { surface } = await surfaceModule;
  const result = surface([plane({ x1: 0.05 })], [plane()], OPTIONS);
  near(result.before.maxMm, 50, 0.01);
  near(result.after.maxMm, 0, 1e-3);
  near(result.boundsDeltaMm[0], -50, 0.01);
  near(result.areaDeltaMm2, -5000, 0.1);
});

test('面比較: 許容差とヒート値の範囲が距離に一致する', async () => {
  const { surface } = await surfaceModule;
  const loose = surface([plane({ z: 0.001 })], [plane()], { ...OPTIONS, toleranceMm: 2 });
  assert.equal(loose.before.over, 0);
  const { before } = surface([plane({ x1: 0.05 })], [plane()], OPTIONS);
  assert.ok(before.over > 0 && before.over < before.samples);
  assert.equal(before.heat[0][3], before.maxMm);
  assert.deepEqual(before.worst, before.heat[0]);
  for (const point of before.heat) {
    assert.ok(point.slice(0, 4).every(Number.isFinite));
    assert.ok(point[3] >= 0 && point[3] <= before.maxMm);
  }
});

test('面比較: 形が同じでもUVのずれを画素数で検出する', async () => {
  const { surface } = await surfaceModule;
  const options = { ...OPTIONS, textureSize: 1000 };
  const { before, after } = surface([plane({ n: 2, shiftU: 0.01 })], [plane()], options);
  for (const side of [before, after]) {
    near(side.maxMm, 0, 1e-3);
    near(side.uvP95Px, 10, 0.02, 'UV差');
    near(side.uvMaxPx, 10, 0.02, 'UV最大差');
  }
});

test('面比較: ボーンの並び順が違っても名前でウェイトを照合する', async () => {
  const { surface } = await surfaceModule;
  const base = { names: ['上腕', '前腕'], joints: [0, 1, 0, 0], weights: [0.75, 0.25, 0, 0] };
  const reordered = { names: ['前腕', '上腕'], joints: [1, 0, 0, 0], weights: [0.75, 0.25, 0, 0] };
  const changed = { ...reordered, weights: [0.25, 0.75, 0, 0] };
  const same = surface([plane({ skin: reordered })], [plane({ skin: base })], OPTIONS);
  assert.ok(same.before.weightSamples > 0);
  near(same.before.weightMax, 0, 1e-5);
  near(same.after.weightMax, 0, 1e-5);
  const different = surface([plane({ skin: changed })], [plane({ skin: base })], OPTIONS);
  near(different.before.maxMm, 0, 1e-3);
  assert.ok(different.before.weightMax > 0.4);
});

test('面比較: 閉じた四面体の体積差を求める', async () => {
  const { surface } = await surfaceModule;
  const { volumeDeltaMl, boundsDeltaMm } = surface([tetra(0.2)], [tetra(0.1)], OPTIONS);
  near(volumeDeltaMl, 7000 / 6, 0.01, '体積差');
  boundsDeltaMm.forEach((value) => near(value, 100, 0.001));
});

test('面比較: 頂点が分離していても同じ座標なら閉じた面とみなす', async () => {
  const { surface } = await surfaceModule;
  const solid = tetra(0.1);
  const p = new Float32Array(TETRA_FACES.flatMap((i) => Array.from(solid.p.slice(i * 3, i * 3 + 3))));
  const separated = { ...solid, p, index: Uint32Array.from(TETRA_FACES, (_, i) => i) };
  near(surface([separated], [solid], OPTIONS).volumeDeltaMl, 0, 1e-3);
});

test('面比較: 開いた面と向きが不揃いな面では体積差を出さない', async () => {
  const { surface } = await surfaceModule;
  const open = surface([tetra(0.1, TETRA_FACES.slice(3))], [tetra(0.1)], OPTIONS);
  assert.equal(open.volumeDeltaMl, null);
  near(open.areaDeltaMm2, -5000, 0.05);
  const flipped = tetra(0.1, [0, 1, 2, ...TETRA_FACES.slice(3)]);
  assert.equal(surface([flipped], [tetra(0.1)], OPTIONS).volumeDeltaMl, null);
});

test('面比較: 不正な設定値を拒否する', async () => {
  const { surface } = await surfaceModule;
  for (const options of [{ samples: 0 }, { toleranceMm: -1 }, { textureSize: 0 }, { textureSize: 65537 }]) {
    assert.throws(() => surface([plane()], [plane()], options), JSON.stringify(options));
  }
});

test('計測: 横方向の線幅と隙間', async () => {
  const { measure } = await scanModule;
  const a = picture(16, 12, [[2, 3, 5, 7]]);
  const { metrics } = measure(a, picture(16, 12, [[9, 3, 12, 7]]), { axis: 'x' });
  assert.deepEqual([metrics.minWidth, metrics.medianWidth, metrics.maxWidth], [3, 3, 3]);
  assert.deepEqual([metrics.minGap, metrics.medianGap, metrics.maxGap], [4, 4, 4]);
  assert.deepEqual([metrics.scans, metrics.validWidths, metrics.missingWidths], [12, 4, 8]);
  assert.deepEqual(metrics.minWidthSegment, [2, 3.5, 5, 3.5]);
  assert.deepEqual(metrics.minGapSegment, [5, 3.5, 9, 3.5]);
});

test('計測: 縦方向の線幅と隙間', async () => {
  const { measure } = await scanModule;
  const a = picture(12, 16, [[3, 2, 8, 6]]);
  const { metrics } = measure(a, picture(12, 16, [[3, 9, 8, 11]]), { axis: 'y' });
  assert.deepEqual([metrics.minWidth, metrics.minGap, metrics.validGaps], [4, 3, 5]);
  assert.deepEqual(metrics.minWidthSegment, [3.5, 2, 3.5, 6]);
  assert.deepEqual(metrics.minGapSegment, [3.5, 6, 3.5, 9]);
});

test('計測: 隣接と重なりを隙間0として数える', async () => {
  const { measure } = await scanModule;
  const a = picture(16, 12, [[2, 3, 6, 7]]);
  for (const start of [4, 6]) {
    const result = measure(a, picture(16, 12, [[start, 3, 10, 7]]), { axis: 'x' });
    assert.equal(result.metrics.minGap, 0);
    assert.equal(result.metrics.contactCount, 4);
    assert.ok(result.warnings.some((text) => text.includes('隙間0')));
  }
});

test('計測: 対象がない場合は0ではなく欠測にする', async () => {
  const { measure } = await scanModule;
  const blank = picture(16, 12, []);
  const result = measure(blank, blank, { axis: 'x' });
  assert.equal(result.metrics.minWidth, null);
  assert.equal(result.metrics.minGap, null);
  assert.equal(result.metrics.minWidthSegment, null);
  assert.equal(result.metrics.validWidths, 0);
  for (const name of ['画像A', '画像B']) {
    assert.ok(result.warnings.some((text) => text.includes(`${name}の対象がありません`)));
  }
});

test('計測: 画像や検査範囲の端で切れた線を線幅から除外する', async () => {
  const { measure } = await scanModule;
  const edge = measure(picture(16, 12, [[0, 3, 4, 7]]), null, { axis: 'x' });
  const inner = measure(picture(16, 12, [[2, 3, 12, 7]]), null, { axis: 'x', roi: [4, 0, 4, 12] });
  for (const { metrics } of [edge, inner]) {
    assert.equal(metrics.clippedRuns, 4);
    assert.equal(metrics.validWidths, 0);
  }
});

test('計測: しきい値を適用し、不正な入力を拒否する', async () => {
  const { measure } = await scanModule;
  const gray = picture(16, 12, [[2, 3, 5, 7, 100]]);
  assert.equal(measure(gray, null, { axis: 'x' }).metrics.validWidths, 4);
  assert.equal(measure(gray, null, { axis: 'x', threshold: 50 }).metrics.validWidths, 0);
  assert.throws(() => measure(gray, picture(8, 8, [])), /サイズ/);
  const invalid = [{ threshold: 0 }, { mmPerPixel: -1 }, { axis: 'z' }, { step: 0 }, { roi: [20, 0, 4, 4] }];
  for (const options of invalid) assert.throws(() => measure(gray, null, options), JSON.stringify(options));
});

// 関数名がsilhouetteでない場合は、計測と接触以外の公開関数を使う。
async function findSilhouette() {
  const scan = await scanModule;
  const other = Object.keys(scan).find((key) => typeof scan[key] === 'function' && !['measure', 'contacts', 'contactSites'].includes(key));
  return scan.silhouette ?? scan[other];
}

const rowValue = (result, label) => result.rows.find((row) => row.label === label)?.value;

test('輪郭: 同じ外形は一致率100%で、穴の有無は影響しない', async () => {
  const silhouette = await findSilhouette();
  const solid = picture(20, 14, [[4, 2, 12, 10]]);
  const hollow = picture(20, 14, [[4, 2, 12, 10], [6, 4, 9, 7, 255]]);
  for (const other of [solid, hollow]) {
    const { metrics } = silhouette(solid, other);
    near(metrics.iou, 1, 1e-9);
    near(metrics.rmsEdgeDifference, 0, 1e-9);
    assert.equal(metrics.missingRows, 0);
  }
});

test('輪郭: 横ずれと高さの違いを数値にする', async () => {
  const silhouette = await findSilhouette();
  const a = picture(20, 14, [[4, 2, 10, 8]]);
  const shifted = silhouette(a, picture(20, 14, [[6, 2, 12, 8]]));
  near(shifted.metrics.iou, 0.5, 1e-9);
  near(shifted.metrics.rmsEdgeDifference, 2, 1e-9);
  near(shifted.metrics.meanCenterDifference, -2, 1e-9);
  const areas = ['共通（紺）', 'Aのみ（青緑）', 'Bのみ（橙）'].map((label) => rowValue(shifted, label));
  assert.deepEqual(areas, [24, 12, 12]);
  assert.equal(silhouette(a, picture(20, 14, [[4, 2, 10, 6]])).metrics.missingRows, 2);
});

const contactResult = (names, rows, extra = {}) => ({
  names, rows: rows.map(([a, b, count]) => ({ a, b, count, samples: [] })), tested: 10, ...extra,
});

test('接触: IDと順序が逆でも名前で対応付け、新規と解消を分ける', async () => {
  const { contacts } = await scanModule;
  const now = contactResult({ 1: 'A', 2: 'B', 3: 'C' }, [[1, 2, 5], [2, 3, 1]]);
  const old = contactResult({ 7: 'B', 8: 'A', 9: 'C' }, [[7, 8, 3], [9, 8, 2]]);
  const { pairs, metrics } = contacts(now, old);
  const summary = pairs.map(({ first, second, state, delta }) => [first, second, state, delta]);
  assert.deepEqual(summary, [['B', 'C', 'new', 1], ['A', 'B', 'continuing', 2], ['A', 'C', 'resolved', -2]]);
  assert.deepEqual([metrics.newPairs, metrics.continuingPairs, metrics.resolvedPairs], [1, 1, 1]);
});

test('接触: 同名の部品と打ち切られた結果は判定不能にする', async () => {
  const { contacts } = await scanModule;
  const twins = contactResult({ 1: 'A', 2: 'A', 3: 'B' }, [[1, 3, 2], [3, 2, 4]]);
  const duplicate = contacts(twins, twins);
  assert.equal(duplicate.pairs.length, 1);
  assert.deepEqual([duplicate.pairs[0].state, duplicate.pairs[0].after], ['unknown', 6]);
  assert.equal(duplicate.metrics.ambiguousPairs, 1);
  const names = { 1: 'A', 2: 'B' };
  const partial = contacts(contactResult(names, [[1, 2, 3]]), contactResult(names, [], { truncated: true }));
  assert.deepEqual([partial.pairs[0].state, partial.pairs[0].delta], ['unknown', null]);
  assert.throws(() => contacts(null), /読み取れません/);
  assert.throws(() => contacts(contactResult(names, [[1, 2, -1]])), /交差件数/);
});

const siteResult = (samples, count = samples.length, extra = {}) => ({
  names: { 1: 'A', 2: 'B' }, rows: [{ a: 1, b: 2, count, samples }], tested: 1, ...extra,
});
const siteStates = (sites) => sites.map(({ state }) => state);

test('接触位置: 同じ組の中で移動した交差を新規候補と解消候補に分ける', async () => {
  const { contacts } = await scanModule;
  const now = siteResult([[0, 0, 0], [0.1, 0, 0]]);
  const old = siteResult([[0.0005, 0, 0], [0.2, 0, 0]]);
  const [pair] = contacts(now, old).pairs;
  assert.deepEqual([pair.state, pair.before, pair.after], ['continuing', 2, 2]);
  assert.deepEqual(siteStates(pair.sites.after), ['continuing', 'new']);
  assert.deepEqual(siteStates(pair.sites.before), ['continuing', 'resolved']);
  assert.deepEqual(pair.sites.after[1].point, [0.1, 0, 0]);
  near(pair.sites.after[0].nearestMm, 0.5, 1e-9);
  near(pair.sites.after[1].nearestMm, 99.5, 1e-9);
});

test('接触位置: サンプル不足や打ち切りでは新規・解消と断定しない', async () => {
  const { contacts } = await scanModule;
  const now = [[0, 0, 0], [0.1, 0, 0]];
  const old = [[0, 0, 0], [0.2, 0, 0]];
  const sampled = contacts(siteResult(now), siteResult(old, 9)).pairs[0].sites;
  assert.deepEqual(siteStates(sampled.after), ['continuing', 'unknown']);
  assert.deepEqual(siteStates(sampled.before), ['continuing', 'resolved']);
  const truncated = contacts(siteResult(now, 2, { truncated: true }), siteResult(old)).pairs[0].sites;
  assert.deepEqual(siteStates(truncated.after), ['continuing', 'new']);
  assert.deepEqual(siteStates(truncated.before), ['continuing', 'unknown']);
});

test('接触位置: 片方の版にない部品名は判定不能にする', async () => {
  const { contacts } = await scanModule;
  const hit = siteResult([[0, 0, 0]]);
  const missing = { names: { 1: 'A' }, rows: [], tested: 0 };
  const added = contacts(hit, missing);
  assert.deepEqual([added.pairs[0].state, added.pairs[0].delta], ['unknown', null]);
  assert.deepEqual(siteStates(added.pairs[0].sites.after), ['unknown']);
  assert.deepEqual([added.metrics.newPairs, added.metrics.unknownPairs], [0, 1]);
  const removed = contacts(missing, hit).pairs[0];
  assert.equal(removed.state, 'unknown');
  assert.deepEqual(siteStates(removed.sites.before), ['unknown']);
  const known = contacts(hit, { ...missing, names: hit.names }).pairs[0];
  assert.equal(known.state, 'new');
  assert.deepEqual(siteStates(known.sites.after), ['new']);
});

async function occlude(meshes, a, b, angles = [{ yaw: 0, pitch: 0 }]) {
  const posted = [];
  const sandbox = {
    console, performance, setTimeout, clearTimeout, ArrayBuffer, DataView,
    Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
    Int32Array, Uint32Array, Float32Array, Float64Array,
    postMessage: (value) => posted.push(structuredClone(value)),
    addEventListener: (type, listener) => { if (type === 'message') sandbox.onmessage = listener; },
  };
  sandbox.self = sandbox;
  vm.runInNewContext(read('inspection-worker.js'), sandbox, { filename: 'inspection-worker.js' });
  await sandbox.onmessage({ data: { kind: 'occlusion', meshes, a, b, angles } });
  const result = posted.findLast((value) => value.rows || value.error);
  assert.ok(result, '検査結果が返されていません');
  return result;
}

// 裏面の扱いに左右されないよう、表裏両方の三角形を持つ板を使う。
function panel(id, z, { x0 = -0.05, x1 = 0.05, half = 0.05 } = {}) {
  const p = new Float32Array([x0, -half, z, x1, -half, z, x1, half, z, x0, half, z]);
  return { id, name: `板${id}`, p, index: new Uint32Array([0, 1, 2, 0, 2, 3, 2, 1, 0, 3, 2, 0]), uv: null };
}

const COVER = { x0: -0.1, x1: 0.1, half: 0.1 };

test('遮蔽: 重なった遮蔽物は最前面だけを数える', async () => {
  const meshes = [panel(1, 0), panel(2, 0.2, COVER), panel(3, 0.4, COVER)];
  for (const blockers of [[2, 3], [3, 2]]) {
    const { rows, image, error } = await occlude(meshes, [1], blockers);
    assert.equal(error, undefined);
    assert.equal(rows.length, 1);
    assert.ok(rows[0].pixels > 0);
    assert.equal(rows[0].visible, 0);
    assert.deepEqual(rows[0].blockers.map(({ id, pixels }) => [id, pixels]), [[3, rows[0].pixels]]);
    near(rows[0].blockers[0].percent, 100, 1e-6);
    assert.equal(image.data.length, image.width * image.height * 4);
  }
});

test('遮蔽: 半分だけ隠れた対象の割合を求める', async () => {
  const half = panel(2, 0.2, { x0: 0, x1: 0.1, half: 0.1 });
  const { rows: [row] } = await occlude([panel(1, 0), half], [1], [2]);
  near(row.visible / row.pixels, 0.5, 0.05);
  near(row.percent, 50, 5);
  assert.equal(row.visible + row.blockers[0].pixels, row.pixels);
});

test('遮蔽: 奥にある物は遮らず、背面から見ると前後が入れ替わる', async () => {
  const behind = await occlude([panel(1, 0), panel(2, -0.2, COVER)], [1], [2]);
  assert.equal(behind.rows[0].visible, behind.rows[0].pixels);
  const angles = [{ yaw: 0, pitch: 0 }, { yaw: 180, pitch: 0 }];
  const { rows } = await occlude([panel(1, 0), panel(2, 0.2, COVER)], [1], [2], angles);
  assert.equal(rows.length, 2);
  const back = rows.find((row) => row.yaw === 180);
  assert.equal(rows.find((row) => row.yaw === 0).visible, 0);
  assert.ok(back.pixels > 0);
  assert.equal(back.visible, back.pixels);
  assert.equal(back.blockers.length, 0);
});

test('遮蔽: 複数の対象を別々に集計する', async () => {
  const left = panel(1, 0, { x0: -0.15, x1: -0.05 });
  const right = panel(4, 0, { x0: 0.05, x1: 0.15 });
  const cover = panel(2, 0.2, { x0: 0.02, x1: 0.2, half: 0.1 });
  const { rows, image, maps } = await occlude([left, right, cover], [1, 4], [2]);
  assert.equal(rows.length, 2);
  const [open, hidden] = [1, 4].map((id) => rows.find((row) => row.id === id));
  assert.equal(open.visible, open.pixels);
  assert.equal(hidden.visible, 0);
  assert.equal(hidden.blockers[0].id, 2);

  // 画像は対象の順に並び、中央の画素がそれぞれの遮蔽状態の色になる。
  assert.deepEqual(maps.map(({ rowIndex }) => rows[rowIndex].id), [1, 4]);
  const centers = maps.map(({ image: { width, height, data } }) => {
    const offset = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
    const color = Array.from(data.slice(offset, offset + 3));
    return `#${color.map((value) => value.toString(16).padStart(2, '0')).join('')}`;
  });
  assert.deepEqual(centers, ['#14b8a6', hidden.blockers[0].color]);
  assert.notEqual(centers[0], centers[1]);
  assert.deepEqual(image, maps[0].image);
});

test('遮蔽: 投影面積がない対象の割合はnullにする', async () => {
  const flat = panel(1, 0);
  flat.p = new Float32Array([-0.05, 0, -0.05, 0.05, 0, -0.05, 0.05, 0, 0.05, -0.05, 0, 0.05]);
  const { rows: [row] } = await occlude([flat, panel(2, 0.2, COVER)], [1], [2]);
  assert.equal(row.pixels, 0);
  assert.equal(row.percent, null);
});
