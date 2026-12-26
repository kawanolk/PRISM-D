'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const WORKER_PATH = path.join(__dirname, '..', 'web', 'inspection-metrics.js');
const workerScript = new vm.Script(fs.readFileSync(WORKER_PATH, 'utf8'), {
  filename: WORKER_PATH
});

/* 実際の Worker と同様に転送を行い、結果をテスト側の通常オブジェクトへ変換する。 */
function run(message) {
  const replies = [];
  const self = {
    postMessage(value, transfer) {
      replies.push(structuredClone(value, { transfer: Array.from(transfer || []) }));
    }
  };
  const sandbox = {
    self,
    Uint8Array,
    Uint8ClampedArray,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array
  };
  workerScript.runInNewContext(sandbox);
  assert.equal(typeof self.onmessage, 'function');
  self.onmessage({ data: message });
  assert.equal(replies.length, 1, '応答は1回だけ返す');
  return replies[0];
}

function runOk(message) {
  const result = run(message);
  assert.equal(result.error, undefined, `予期しないエラー: ${result.error}`);
  assert.equal(typeof result.warning, 'string');
  return result;
}

function assertFails(message, label) {
  const result = run(message);
  assert.deepEqual(Object.keys(result), ['error'], `${label}: エラーだけを返す`);
  assert.equal(typeof result.error, 'string', label);
  assert.ok(result.error.length > 0, label);
}

function assertNear(actual, expected, epsilon, label) {
  assert.equal(typeof actual, 'number', label);
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `${label}: 実際 ${actual}、期待 ${expected}、許容 ${epsilon}`
  );
}

/* ---------- 線画の補助関数 ---------- */

function createImage(width = 100, height = 100) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) };
}

function fillRect(image, x, y, width, height, gray = 0) {
  for (let py = y; py < y + height; py++) {
    for (let px = x; px < x + width; px++) {
      const index = (py * image.width + px) * 4;
      image.data[index] = gray;
      image.data[index + 1] = gray;
      image.data[index + 2] = gray;
    }
  }
  return image;
}

function transpose(image) {
  const result = createImage(image.height, image.width);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const from = (y * image.width + x) * 4;
      const to = (x * result.width + y) * 4;
      result.data.set(image.data.subarray(from, from + 4), to);
    }
  }
  return result;
}

function lineMessage(a, overrides = {}) {
  return {
    kind: 'lines',
    a,
    roi: [0, 0, a.width, a.height],
    threshold: 128,
    gap: 8,
    spacing: 12,
    radius: 6,
    ...overrides
  };
}

function straightLine(x = 40) {
  return fillRect(createImage(), x, 10, 3, 80);
}

/* y=48〜51 の4pxが途切れた縦線。 */
function brokenLine(x = 40) {
  return fillRect(straightLine(x), x, 48, 3, 4, 255);
}

/* x=32〜37 の6pxを挟む2本の縦線。 */
function doubleLine() {
  const image = createImage();
  fillRect(image, 30, 10, 2, 80);
  return fillRect(image, 38, 10, 2, 80);
}

/* 頂点が (20, 50) にある直角の折れ線。 */
function cornerLine() {
  const image = createImage();
  for (let y = 20; y <= 80; y++) {
    fillRect(image, 20 + Math.abs(y - 50), y, 3, 1);
  }
  return image;
}

/* ---------- 線画の検査 ---------- */

test('直線は縦横とも異常なしで、標本数が輪郭の画素数と一致する', () => {
  for (const image of [straightLine(), transpose(straightLine())]) {
    const result = runOk(lineMessage(image));
    assert.deepEqual(result.metrics, {
      turns: 0,
      maxTurn: 0,
      roughness: 0,
      gaps: 0,
      doubles: 0,
      samples: 80 + 80 + 3 + 3,
      meanDistance: null,
      maxDistance: null
    });
    assert.deepEqual(result.hits, []);
    assert.ok(result.pixels instanceof Uint8ClampedArray);
    assert.deepEqual(result.pixels, image.data);
  }
});

test('傾いた直線の画素の段差を折れや途切れと誤認しない', () => {
  const image = createImage();
  for (let x = 10; x < 90; x++) {
    fillRect(image, x, 20 + Math.floor(x / 4), 1, 3);
  }
  for (const target of [image, transpose(image)]) {
    const { metrics } = runOk(lineMessage(target));
    assert.equal(metrics.turns, 0);
    assert.equal(metrics.gaps, 0);
    assert.equal(metrics.doubles, 0);
    assert.ok(metrics.maxTurn < 30);
    assert.ok(metrics.roughness > 0 && metrics.roughness < 1);
  }
});

test('既知の位置にある4pxの途切れを縦横とも検出する', () => {
  const cases = [
    { image: brokenLine(), x: 41, y: 49.5 },
    { image: transpose(brokenLine()), x: 49.5, y: 41 }
  ];
  for (const { image, x, y } of cases) {
    const result = runOk(lineMessage(image));
    assert.equal(result.metrics.gaps, 1);
    assert.equal(result.metrics.doubles, 0);
    assert.equal(result.metrics.turns, 0);
    assert.equal(result.hits.length, 1);
    const [hit] = result.hits;
    assert.equal(hit.type, 'gap');
    assert.equal(hit.value, 4);
    assertNear(hit.x, x, 2, '途切れのX');
    assertNear(hit.y, y, 2, '途切れのY');
    assert.notDeepEqual(result.pixels, image.data, '検出箇所を描画する');
  }
});

test('指定した最大幅を超える途切れは数えない', () => {
  assert.equal(runOk(lineMessage(brokenLine(), { gap: 3 })).metrics.gaps, 0);
  assert.equal(runOk(lineMessage(brokenLine(), { gap: 4 })).metrics.gaps, 1);
});

test('検出位置は範囲内ではなく画像全体の座標で返す', () => {
  const { hits } = runOk(lineMessage(brokenLine(), { roi: [20, 5, 60, 90] }));
  assert.equal(hits.length, 1);
  assertNear(hits[0].x, 41, 2, '途切れのX');
  assertNear(hits[0].y, 49.5, 2, '途切れのY');
});

test('平行な二重線の間隔を縦横とも測定する', () => {
  const cases = [
    { image: doubleLine(), x: 34.5, y: 49.5 },
    { image: transpose(doubleLine()), x: 49.5, y: 34.5 }
  ];
  for (const { image, x, y } of cases) {
    const result = runOk(lineMessage(image, { gap: 4 }));
    assert.equal(result.metrics.doubles, 1);
    assert.equal(result.metrics.gaps, 0);
    const hits = result.hits.filter((hit) => hit.type === 'double');
    assert.equal(hits.length, 1);
    assertNear(hits[0].value, 6, 1e-6, '二重線の間隔');
    assertNear(hits[0].x, x, 1, '二重線のX');
    assertNear(hits[0].y, y, 1, '二重線のY');
  }
});

test('二重線の間隔の上限は境界値を含む', () => {
  const count = (spacing) =>
    runOk(lineMessage(doubleLine(), { gap: 4, spacing })).metrics.doubles;
  assert.equal(count(5), 0);
  assert.equal(count(6), 1);
});

test('傾いた二重線は線に垂直な間隔で測定する', () => {
  const image = createImage();
  for (let y = 10; y < 90; y++) {
    const x = 20 + Math.floor(y / 2);
    fillRect(image, x, y, 3, 1);
    fillRect(image, x + 11, y, 3, 1);
  }
  const result = runOk(lineMessage(image, { gap: 4 }));
  assert.equal(result.metrics.doubles, 1);
  const hit = result.hits.find((item) => item.type === 'double');
  assertNear(hit.value, 8 / Math.hypot(1, 0.5), 0.1, '垂直方向の間隔');
});

test('直角の折れを縦横とも1件として検出する', () => {
  const cases = [
    { image: cornerLine(), x: 21, y: 50 },
    { image: transpose(cornerLine()), x: 50, y: 21 }
  ];
  for (const { image, x, y } of cases) {
    const result = runOk(lineMessage(image));
    assert.equal(result.metrics.turns, 1);
    assert.ok(result.metrics.maxTurn > 75 && result.metrics.maxTurn <= 90);
    assert.ok(result.metrics.roughness > 0);
    const hits = result.hits.filter((hit) => hit.type === 'turn');
    assert.equal(hits.length, 1);
    assertNear(hits[0].x, x, 1, '折れのX');
    assertNear(hits[0].y, y, 1, '折れのY');
    assert.equal(hits[0].value, result.metrics.maxTurn);
  }
});

test('AとBの輪郭のずれを画素単位で測定する', () => {
  const a = straightLine(40);
  const cases = [
    [a, straightLine(44)],
    [transpose(a), transpose(straightLine(44))]
  ];
  for (const [first, second] of cases) {
    const result = runOk(lineMessage(first, { b: second }));
    assertNear(result.metrics.meanDistance, 4, 1e-9, '平均距離');
    assertNear(result.metrics.maxDistance, 4, 1e-9, '最大距離');
    assert.equal(result.pixels.length, first.data.length);
    assert.notDeepEqual(result.pixels, first.data, '輪郭差を描画する');
  }

  const same = runOk(lineMessage(a, { b: straightLine(40) }));
  assert.equal(same.metrics.meanDistance, 0);
  assert.equal(same.metrics.maxDistance, 0);
  assert.deepEqual(same.pixels, a.data);
});

test('Bの寸法違いや輪郭不足では距離をnullにして警告する', () => {
  for (const b of [createImage(90, 100), createImage()]) {
    const result = runOk(lineMessage(straightLine(), { b }));
    assert.equal(result.metrics.meanDistance, null);
    assert.equal(result.metrics.maxDistance, null);
    assert.equal(result.metrics.samples, 166);
    assert.match(result.warning, /寸法が異なる|対応する輪郭が不足/);
  }
});

test('線のない範囲では値を0にして警告する', () => {
  const image = straightLine(80);
  const result = runOk(lineMessage(image, { roi: [0, 0, 50, 100] }));
  assert.deepEqual(result.metrics, {
    turns: 0,
    maxTurn: 0,
    roughness: 0,
    gaps: 0,
    doubles: 0,
    samples: 0,
    meanDistance: null,
    maxDistance: null
  });
  assert.deepEqual(result.hits, []);
  assert.deepEqual(result.pixels, image.data);
  assert.match(result.warning, /輪郭線が見つかりません/);
});

test('範囲外の途切れを数えず、画素も変更しない', () => {
  const image = straightLine(20);
  fillRect(image, 80, 10, 3, 80);
  fillRect(image, 80, 48, 3, 4, 255);

  const full = runOk(lineMessage(image));
  assert.equal(full.metrics.gaps, 1, '全体では途切れがある');

  const limited = runOk(lineMessage(image, { roi: [0, 0, 60, 100] }));
  assert.equal(limited.metrics.gaps, 0);
  assert.equal(limited.metrics.samples, 166);
  assert.deepEqual(limited.hits, []);
  assert.deepEqual(limited.pixels, image.data);
});

test('しきい値は 255-threshold 以下の明るさを線とみなす', () => {
  const samples = (gray) => {
    const image = fillRect(createImage(), 40, 10, 3, 80, gray);
    return runOk(lineMessage(image, { threshold: 128 })).metrics.samples;
  };
  assert.equal(samples(127), 166);
  assert.equal(samples(128), 0);
});

test('一覧は100件までに制限し、件数の集計は省略しない', () => {
  const image = createImage(320, 600);
  for (let column = 0; column < 15; column++) {
    for (let piece = 0; piece < 14; piece++) {
      fillRect(image, 10 + column * 20, 10 + piece * 40, 3, 36);
    }
  }
  const result = runOk(lineMessage(image, { spacing: 5 }));
  assert.equal(result.metrics.gaps, 15 * 13);
  assert.equal(result.hits.length, 100);
  assert.match(result.warning, /100件/);
});

test('線画の入力を変更せず、画素バッファも切り離さない', () => {
  const a = brokenLine();
  const b = straightLine(44);
  const message = lineMessage(a, { b });
  const before = structuredClone(message);
  const result = runOk(message);
  assert.equal(result.metrics.gaps, 1);
  assert.deepEqual(message, before);
});

test('線画の不正な設定値を拒否する', () => {
  const invalid = {
    threshold: [0, 256, NaN, '128', undefined],
    gap: [0, 25, Infinity, null],
    spacing: [0, 41, NaN],
    radius: [1, 25, '6'],
    roi: [
      null,
      [0, 0, 100],
      [0.5, 0, 50, 50],
      [0, 0, 0, 0],
      [0, 0, 3, 3],
      [200, 200, 10, 10],
      [10, 10, -5, 20]
    ]
  };
  for (const [key, values] of Object.entries(invalid)) {
    for (const value of values) {
      assertFails(lineMessage(straightLine(), { [key]: value }), `${key}=${String(value)}`);
    }
  }
});

test('不正な画像と検査種別を拒否する', () => {
  const images = [
    null,
    { width: 10, height: 10, data: new Uint8ClampedArray(12) },
    { width: 10, height: 10, data: new Uint8Array(400) },
    { width: 1.5, height: 10, data: new Uint8ClampedArray(60) },
    { width: 0, height: 10, data: new Uint8ClampedArray(0) },
    createImage(1025, 4)
  ];
  images.forEach((image, i) => {
    assertFails(lineMessage(straightLine(), { a: image }), `画像A ${i}`);
    if (image) assertFails(lineMessage(straightLine(), { b: image }), `画像B ${i}`);
  });
  assertFails(null, '入力なし');
  assertFails({}, '種別なし');
  assertFails({ kind: 'unknown' }, '未知の種別');
});

/* ---------- 頂点の補助関数 ---------- */

function createMesh(id, name, points, index = [0, 1, 2]) {
  return {
    id,
    name,
    p: new Float32Array(points.flat()),
    index: new Uint32Array(index),
    uv: null
  };
}

function vertexMessage(a, overrides = {}) {
  return { kind: 'vertices', a, plane: 0, tolerance: 0.01, ...overrides };
}

const TRIANGLE = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 3, 0]
];

const QUAD = [
  [0, 0, 0],
  [1, 0, 0],
  [1, 1, 0],
  [0, 1, 0]
];

const QUAD_INDEX = [0, 1, 2, 0, 2, 3];

function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function reflectedDistance(point, other, plane) {
  const dx = other[0] - (2 * plane - point[0]);
  const dy = other[1] - point[1];
  const dz = other[2] - point[2];
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/* 全組み合わせを調べる、Worker とは独立した基準値。 */
function bruteSymmetry(meshes, plane, tolerance) {
  const points = [];
  for (const { p } of meshes) {
    for (let i = 0; i < p.length; i += 3) points.push([p[i], p[i + 1], p[i + 2]]);
  }
  const distances = points.map((point) => {
    let best = Infinity;
    for (const other of points) {
      best = Math.min(best, reflectedDistance(point, other, plane));
    }
    return best;
  });
  const count = distances.length;
  return {
    points,
    distances,
    count,
    mean: distances.reduce((sum, d) => sum + d, 0) / count,
    rms: Math.sqrt(distances.reduce((sum, d) => sum + d * d, 0) / count),
    max: Math.max(...distances),
    over: distances.filter((d) => d > tolerance).length
  };
}

function assertMatchesBrute(meshes, plane, tolerance, label) {
  const { symmetry } = runOk(vertexMessage(meshes, { plane, tolerance }));
  const expected = bruteSymmetry(meshes, plane, tolerance);
  assert.equal(symmetry.count, expected.count, label);
  assert.equal(symmetry.over, expected.over, label);
  for (const key of ['mean', 'rms', 'max']) {
    assertNear(symmetry[key], expected[key], 1e-9, `${label} ${key}`);
  }
  const { point, other, index } = symmetry.sample;
  assert.deepEqual(point, expected.points[index], label);
  assertNear(expected.distances[index], expected.max, 1e-9, `${label} 最大の頂点`);
  assertNear(
    reflectedDistance(point, other, plane),
    expected.max,
    1e-9,
    `${label} 代表点の距離`
  );
}

/* ---------- 頂点の検査 ---------- */

test('対称な形状は差が0で、Bがなければ比較行を返さない', () => {
  for (const b of [undefined, null]) {
    const result = runOk(vertexMessage([createMesh(1, '本体', TRIANGLE)], { b }));
    assert.equal(result.symmetry.count, 3);
    assert.equal(result.symmetry.mean, 0);
    assert.equal(result.symmetry.rms, 0);
    assert.equal(result.symmetry.max, 0);
    assert.equal(result.symmetry.over, 0);
    assert.deepEqual(result.rows, []);
  }
});

test('既知の非対称量を集計し、許容値ちょうどは超過に含めない', () => {
  const points = [
    [1, 0, 0],
    [-1, 0.5, 0],
    [0, 3, 0]
  ];
  const measure = (tolerance) =>
    runOk(vertexMessage([createMesh(1, '本体', points)], { tolerance })).symmetry;

  const stats = measure(0.25);
  assert.equal(stats.count, 3);
  assertNear(stats.mean, 1 / 3, 1e-12, '平均');
  assertNear(stats.rms, Math.sqrt(0.5 / 3), 1e-12, '二乗平均平方根');
  assert.equal(stats.max, 0.5);
  assert.equal(stats.over, 2);
  assert.deepEqual(stats.sample, { point: [1, 0, 0], other: [-1, 0.5, 0], index: 0 });
  assert.equal(measure(0.5).over, 0);
});

test('左右に分かれたメッシュを選択範囲全体で照合する', () => {
  const right = [
    [1, 0, 0],
    [2, 0, 0],
    [2, 1, 0]
  ];
  const left = right.map(([x, y, z]) => [-x, y, z]);
  const both = [createMesh(1, '右', right), createMesh(2, '左', left)];
  const paired = runOk(vertexMessage(both)).symmetry;
  assert.equal(paired.count, 6);
  assert.equal(paired.max, 0);

  const single = runOk(vertexMessage([both[0]])).symmetry;
  assert.equal(single.count, 3);
  // [2,1,0] の鏡像 [-2,1,0] に最も近い頂点は [1,0,0] で、距離は √(3² + 1²) = √10。
  assert.ok(Math.abs(single.max - Math.sqrt(10)) < 1e-6);
  assert.equal(single.over, 3);
});

test('原点以外の対称面を使用する', () => {
  const points = TRIANGLE.map(([x, y, z]) => [x + 2.5, y, z]);
  const mesh = createMesh(1, '本体', points);
  assert.equal(runOk(vertexMessage([mesh], { plane: 2.5 })).symmetry.max, 0);

  const wrong = runOk(vertexMessage([mesh], { plane: 0 })).symmetry;
  assert.equal(wrong.max, 5);
  assert.equal(wrong.over, 3);
});

test('乱数点群の対称差が総当たりの結果と一致する', () => {
  const random = createRandom(20240517);
  for (let round = 0; round < 24; round++) {
    const meshes = [];
    for (let id = 0; id <= round % 3; id++) {
      const count = 3 + Math.floor(random() * 120);
      const points = Array.from({ length: count }, () => [
        random() * 8 - 4,
        random() * 6 - 3,
        random() * 2 - 1
      ]);
      meshes.push(createMesh(id, `点群${id}`, points));
    }
    const plane = round % 2 ? random() * 3 - 1.5 : 0;
    assertMatchesBrute(meshes, plane, random() * 0.6, `点群 ${round}`);
  }
});

test('重複の多い点群でも総当たりの結果と一致する', () => {
  const random = createRandom(97);
  for (let round = 0; round < 8; round++) {
    const points = Array.from({ length: 180 }, () => [
      Math.floor(random() * 4),
      Math.floor(random() * 3),
      Math.floor(random() * 2)
    ]);
    assertMatchesBrute([createMesh(1, '格子', points)], round * 0.5, 0.75, `重複 ${round}`);
  }
});

test('全頂点が同じ位置にあっても正しく測定する', () => {
  const points = Array.from({ length: 500 }, () => [2, 1, -1]);
  const mesh = createMesh(1, '重複', points);
  assert.equal(runOk(vertexMessage([mesh], { plane: 2 })).symmetry.max, 0);

  const { symmetry } = runOk(vertexMessage([mesh], { plane: 0 }));
  assert.equal(symmetry.count, 500);
  assert.equal(symmetry.mean, 4);
  assert.equal(symmetry.rms, 4);
  assert.equal(symmetry.max, 4);
  assert.equal(symmetry.over, 500);
});

test('平行移動したBとの差を頂点番号ごとに測定する', () => {
  const moved = QUAD.map(([x, y, z]) => [x + 3, y + 4, z]);
  const a = [createMesh(7, '板', QUAD, QUAD_INDEX)];
  const b = [createMesh(99, '板', moved, QUAD_INDEX)];
  const { rows } = runOk(vertexMessage(a, { b, tolerance: 4.9 }));
  assert.deepEqual(rows, [
    {
      id: 7,
      name: '板',
      reason: '',
      delta: {
        count: 4,
        mean: 5,
        rms: 5,
        max: 5,
        over: 4,
        sample: { point: [0, 0, 0], other: [3, 4, 0], index: 0 }
      }
    }
  ]);
  assert.equal(runOk(vertexMessage(a, { b, tolerance: 5 })).rows[0].delta.over, 0);
});

test('1頂点だけの変更箇所を特定する', () => {
  const changed = QUAD.map((point) => [...point]);
  changed[2][2] = 2;
  const { rows } = runOk(
    vertexMessage([createMesh(1, '板', QUAD, QUAD_INDEX)], {
      b: [createMesh(1, '板', changed, QUAD_INDEX)]
    })
  );
  assert.deepEqual(rows[0].delta, {
    count: 4,
    mean: 0.5,
    rms: 1,
    max: 2,
    over: 1,
    sample: { point: [1, 1, 0], other: [1, 1, 2], index: 2 }
  });
});

test('名前の順序に依存せず、完全一致する名前だけを対応させる', () => {
  const shifted = TRIANGLE.map(([x, y, z]) => [x, y, z + 1]);
  const a = [createMesh(1, 'Part', TRIANGLE), createMesh(2, 'Other', TRIANGLE)];
  const b = [
    createMesh(3, 'Other', TRIANGLE),
    createMesh(4, 'part', TRIANGLE),
    createMesh(5, 'Part', shifted)
  ];
  const { rows } = runOk(vertexMessage(a, { b }));
  assert.deepEqual(rows.map((row) => row.name), ['Part', 'Other']);
  assert.equal(rows[0].delta.max, 1);
  assert.equal(rows[1].delta.max, 0);
});

test('対応を確認できないメッシュは理由を示して比較しない', () => {
  const base = createMesh(1, '板', QUAD, QUAD_INDEX);
  const copy = (id) => createMesh(id, '板', QUAD, QUAD_INDEX);
  const cases = [
    { label: '名前なし', a: [base], b: [createMesh(2, '別名', QUAD, QUAD_INDEX)], reason: /同じ名前/ },
    { label: 'Bが空', a: [base], b: [], reason: /同じ名前/ },
    { label: 'Bの重複', a: [base], b: [copy(2), copy(3)], reason: /複数/ },
    { label: 'Aの重複', a: [base, copy(2)], b: [copy(3)], reason: /複数/ },
    {
      label: '頂点数',
      a: [base],
      b: [createMesh(2, '板', [...QUAD, [2, 2, 2]], QUAD_INDEX)],
      reason: /頂点数/
    },
    {
      label: '面の構成',
      a: [base],
      b: [createMesh(2, '板', QUAD, [0, 1, 3, 1, 2, 3])],
      reason: /三角形/
    },
    {
      label: '面の順序',
      a: [base],
      b: [createMesh(2, '板', QUAD, [0, 2, 3, 0, 1, 2])],
      reason: /三角形/
    },
    {
      label: '面の数',
      a: [base],
      b: [createMesh(2, '板', QUAD, [0, 1, 2])],
      reason: /三角形/
    }
  ];
  for (const { label, a, b, reason } of cases) {
    const { rows, symmetry } = runOk(vertexMessage(a, { b }));
    assert.equal(rows.length, a.length, label);
    assert.equal(symmetry.count, a.length * 4, label);
    for (const row of rows) {
      assert.equal(row.delta, null, label);
      assert.match(row.reason, reason, label);
    }
  }
});

function createInvalidMeshes() {
  const mesh = (overrides) => ({ ...createMesh(8, '不正', TRIANGLE), ...overrides });
  return [
    mesh({ p: new Float32Array(0) }),
    mesh({ p: new Float32Array(4) }),
    mesh({ p: [0, 0, 0] }),
    mesh({ p: new Float32Array([0, 0, 0, 1, NaN, 0, 0, 1, 0]) }),
    mesh({ p: new Float32Array([0, 0, 0, Infinity, 0, 0, 0, 1, 0]) }),
    mesh({ index: new Uint32Array([0, 1]) }),
    mesh({ index: new Uint32Array([0, 1, 3]) }),
    mesh({ index: new Uint16Array([0, 1, 2]) })
  ];
}

test('不正なメッシュを除外し、有効なものだけを検査する', () => {
  const valid = createMesh(1, '本体', TRIANGLE);
  createInvalidMeshes().forEach((broken, i) => {
    const label = `不正なメッシュ ${i}`;
    assertFails(vertexMessage([broken]), label);

    const partial = runOk(vertexMessage([broken, valid], { b: [valid] }));
    assert.equal(partial.symmetry.count, 3, label);
    assert.equal(partial.symmetry.max, 0, label);
    assert.equal(partial.rows[0].delta, null, label);
    assert.match(partial.rows[0].reason, /^A: /, label);
    assert.equal(partial.rows[1].delta.max, 0, label);

    const other = runOk(vertexMessage([valid], { b: [{ ...broken, name: '本体' }] }));
    assert.equal(other.rows[0].delta, null, label);
    assert.match(other.rows[0].reason, /^B: /, label);
  });
});

test('頂点検査の不正な一覧と設定値を拒否する', () => {
  const mesh = createMesh(1, '本体', TRIANGLE);
  for (const a of [undefined, null, [], {}, [null]]) {
    assertFails(vertexMessage(a), 'モデルAの一覧');
  }
  assertFails(vertexMessage([mesh], { b: 'invalid' }), 'モデルBの一覧');
  for (const plane of [NaN, Infinity, '0', undefined]) {
    assertFails(vertexMessage([mesh], { plane }), `対称面 ${String(plane)}`);
  }
  for (const tolerance of [-0.001, NaN, Infinity, '0', undefined]) {
    assertFails(vertexMessage([mesh], { tolerance }), `許容値 ${String(tolerance)}`);
  }
  assert.equal(runOk(vertexMessage([mesh], { tolerance: 0 })).symmetry.over, 0);
});

test('頂点検査の入力を変更しない', () => {
  const moved = QUAD.map(([x, y, z]) => [x, y, z + 1]);
  const message = vertexMessage([createMesh(1, '板', QUAD, QUAD_INDEX)], {
    b: [createMesh(2, '板', moved, QUAD_INDEX)],
    plane: 0.25
  });
  const before = structuredClone(message);
  runOk(message);
  assert.deepEqual(message, before);
});
