'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const workerPath = path.join(__dirname, '..', 'web', 'inspection-worker.js');
const messages = [];
const scope = createWorkerScope();

vm.runInContext(fs.readFileSync(workerPath, 'utf8'), scope, {
  filename: workerPath,
});

// ---- ワーカーの実行 ----

// 型付き配列とErrorはテスト側と共有し、vm境界でもinstanceofが成立するようにする。
function createWorkerScope() {
  const sandbox = {
    ArrayBuffer,
    DataView,
    Float32Array,
    Float64Array,
    Int8Array,
    Int16Array,
    Int32Array,
    Uint8Array,
    Uint8ClampedArray,
    Uint16Array,
    Uint32Array,
    Error,
    RangeError,
    TypeError,
    console,
    performance,
    postMessage: (message) => messages.push(message),
  };
  sandbox.self = sandbox;
  return vm.createContext(sandbox);
}

// 本物のpostMessageと同じく複製し、結果をテスト側のオブジェクトに揃える。
function send(data) {
  messages.length = 0;
  scope.self.onmessage({ data });
  assert.equal(messages.length, 1, '1回の依頼に返答は1件');
  return structuredClone(messages[0]);
}

function run(data) {
  const result = send(data);
  assert.equal(result.error, undefined, `予期しないエラー: ${result.error}`);
  assert.equal(result.kind, data.kind);
  assert.ok(Array.isArray(result.rows));
  return result;
}

function inspectMesh(mesh) {
  const { rows } = run(request('mesh', [mesh], [mesh.id]));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, mesh.id);
  assert.equal(rows[0].name, mesh.name);
  return rows[0];
}

function inspectCross(first, second) {
  const result = run(request('cross', [first, second], [first.id], [second.id]));
  assert.equal(result.truncated, false);
  assert.ok(Number.isInteger(result.tested) && result.tested >= 0);
  return result;
}

function inspectSight(target, blocker, angles) {
  const data = request('sight', [target, blocker], [target.id], [blocker.id], angles);
  const { rows } = run(data);
  assert.equal(rows.length, angles.length);

  rows.forEach((row, i) => {
    assert.equal(row.yaw, angles[i].yaw);
    assert.equal(row.pitch, angles[i].pitch);
    assert.ok(row.pixels > 0);
    assert.ok(row.visible >= 0 && row.visible <= row.pixels);
    assertNear(row.percent, (row.visible / row.pixels) * 100, 0.1);
  });
  return rows;
}

// ---- 合成データ ----

function request(kind, meshes, a, b = [], angles = []) {
  return { kind, meshes, a, b, angles };
}

function makeMesh(id, points, index, uv = null) {
  return {
    id,
    name: `mesh-${id}`,
    p: new Float32Array(points.flat()),
    index: new Uint32Array(index.flat()),
    uv: uv && new Float32Array(uv.flat()),
  };
}

function makeTriangle(id, ...points) {
  return makeMesh(id, points, [[0, 1, 2]]);
}

// ---- 自己交差 ----

const SELF_BASE = [[0, 0, 0], [4, 0, 0], [0, 4, 0]];
const SELF_CROSSING = [[1, 1, -1], [1, 1, 1], [2, 1, 1]];

function moveTriangle(triangle, dx, dy = 0) {
  return triangle.map(([x, y, z]) => [x + dx, y + dy, z]);
}

// 三角形ごとに独立した頂点を持つ1つのメッシュにまとめる。
function makeSoup(id, triangles) {
  const index = triangles.map((_, i) => [i * 3, i * 3 + 1, i * 3 + 2]);
  return makeMesh(id, triangles.flat(), index);
}

function inspectSelf(...meshes) {
  const ids = meshes.map(mesh => mesh.id);
  const result = run({ ...request('cross', meshes, ids), selfOnly: true });
  assert.equal(result.tested, meshes.length);
  assert.equal(result.truncated, false);
  return result.rows;
}

function assertSelfRow(row, id, count) {
  assert.equal(row.a, id);
  assert.equal(row.b, id);
  assert.equal(row.count, count);
  assert.ok(row.samples.length > 0, '交点の見本がありません。');
}

function testSelfIntersections() {
  const crossing = makeSoup(901, [SELF_BASE, SELF_CROSSING]);
  const crossingRows = inspectSelf(crossing);
  assert.equal(crossingRows.length, 1);
  assertSelfRow(crossingRows[0], crossing.id, 1);

  const excluded = [
    ['離れた2枚', moveTriangle(SELF_CROSSING, 10)],
    ['頂点座標を共有して交差する2枚', [[0, 0, 0], [2, 1, -1], [1, 2, 1]]],
    ['共面で重なる2枚', [[1, 1, 0], [2, 1, 0], [1, 2, 0]]],
    ['頂点が面に接触する2枚', [[1, 1, 0], [1, 1, 2], [2, 1, 2]]],
  ];
  for (const [label, triangle] of excluded) {
    const rows = inspectSelf(makeSoup(902, [SELF_BASE, triangle]));
    assert.equal(rows.length, 0, `${label}を自己交差として検出しました。`);
  }

  // 互いに交差する別メッシュは対象外で、単体で交差するメッシュだけを報告する。
  const first = makeSoup(903, [SELF_BASE]);
  const second = makeSoup(904, [SELF_CROSSING]);
  assert.equal(inspectSelf(first, second).length, 0);
  const mixedRows = inspectSelf(first, crossing, second);
  assert.equal(mixedRows.length, 1);
  assertSelfRow(mixedRows[0], crossing.id, 1);

  // 空間分割が必要な数でも、各組を重複なく1回ずつ数える。
  const pairCount = 64;
  const triangles = [];
  for (let i = 0; i < pairCount; i += 1) {
    const dx = (i % 8) * 10;
    const dy = Math.floor(i / 8) * 10;
    triangles.push(moveTriangle(SELF_BASE, dx, dy));
    triangles.push(moveTriangle(SELF_CROSSING, dx, dy));
  }
  const many = makeSoup(905, triangles);
  const manyRows = inspectSelf(many);
  assert.equal(manyRows.length, 1);
  assertSelfRow(manyRows[0], many.id, pairCount);
}

test('自己交差を検出し、隣接面を誤検出しない', testSelfIntersections);

// 頂点番号のビット0、1、2がX、Y、Zの最小側・最大側に対応する。全面外向き。
const BOX_FACES = [
  [0, 2, 3], [0, 3, 1],
  [4, 5, 7], [4, 7, 6],
  [0, 1, 5], [0, 5, 4],
  [2, 6, 7], [2, 7, 3],
  [0, 4, 6], [0, 6, 2],
  [1, 3, 7], [1, 7, 5],
];

function boxPoints(min, max) {
  return Array.from({ length: 8 }, (_, corner) =>
    [0, 1, 2].map((axis) => ((corner >> axis) & 1 ? max[axis] : min[axis])));
}

function makeBox(id, min = [0, 0, 0], max = [1, 1, 1], faces = BOX_FACES) {
  return makeMesh(id, boxPoints(min, max), faces);
}

// 全三角形の頂点を切り離し、UVを4×3の升目に1面ずつ置く。
function makeSeamedBox(id) {
  const corners = boxPoints([0, 0, 0], [1, 1, 1]);
  const points = BOX_FACES.flat().map((corner) => corners[corner]);
  const index = BOX_FACES.map((_, face) => [face * 3, face * 3 + 1, face * 3 + 2]);
  const uv = BOX_FACES.flatMap((_, face) => {
    const u = (face % 4) * 0.25 + 0.02;
    const v = Math.floor(face / 4) * 0.33 + 0.02;
    return [[u, v], [u + 0.2, v], [u, v + 0.2]];
  });
  return makeMesh(id, points, index, uv);
}

// 同じ形の直角三角形をX方向に離して並べ、UVだけを個別に指定する。
function makeUvTriangles(id, triangles) {
  const points = triangles.flatMap((_, i) => [
    [i * 2, 0, 0],
    [i * 2 + 1, 0, 0],
    [i * 2, 1, 0],
  ]);
  const index = triangles.map((_, i) => [i * 3, i * 3 + 1, i * 3 + 2]);
  return makeMesh(id, points, index, triangles.flat());
}

// ---- 共通の判定 ----

function assertNear(actual, expected, tolerance = 1e-5) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${actual} は ${expected} ± ${tolerance} の範囲外`,
  );
}

function assertPoint(point) {
  assert.equal(point.length, 3);
  assert.ok(point.every(Number.isFinite));
}

function assertIssueSamples(row) {
  assert.ok(row.samples.length > 0, '問題箇所の代表点が必要');
  for (const sample of row.samples) {
    assert.ok(sample.issue);
    assertPoint(sample.point);
  }
}

// ---- メッシュ検査 ----

test('mesh: 閉じた立方体には問題がない', () => {
  const row = inspectMesh(makeBox(1));

  assert.equal(row.triangles, 12);
  assert.equal(row.vertices, 8);
  assert.deepEqual(row.bounds, [0, 0, 0, 1, 1, 1]);
  assert.equal(row.boundary, 0);
  assert.equal(row.nonManifold, 0);
  assert.equal(row.winding, 0);
  assert.equal(row.degenerate, 0);
  assert.equal(row.unused, 0);
  assertNear(row.shortestEdge, 1);
});

test('mesh: UVがなければUVの数値はnullになる', () => {
  const row = inspectMesh(makeBox(1));
  const uvFields = [
    'uvZero', 'uvOutside', 'uvPositive', 'uvNegative', 'uvStretch', 'uvOverlap',
  ];

  assert.ok(row.uvMissing);
  for (const field of uvFields) {
    assert.equal(row[field], null, field);
  }
});

test('mesh: UVシームで分かれた同座標の頂点を開放辺にしない', () => {
  const row = inspectMesh(makeSeamedBox(1));

  assert.equal(row.triangles, 12);
  assert.equal(row.boundary, 0);
  assert.equal(row.nonManifold, 0);
  assert.equal(row.winding, 0);
  assert.ok(!row.uvMissing);
  assert.equal(row.uvPositive, 12);
  assert.equal(row.uvNegative, 0);
  assert.equal(row.uvZero, 0);
  assert.equal(row.uvOutside, 0);
  assert.equal(row.uvOverlap, 0);
});

test('mesh: 1面を取り除くと開放辺が3本になる', () => {
  const row = inspectMesh(makeBox(1, [0, 0, 0], [1, 1, 1], BOX_FACES.slice(1)));

  assert.equal(row.boundary, 3);
  assert.equal(row.nonManifold, 0);
  assertIssueSamples(row);
});

test('mesh: 1面だけ反転すると向きの不一致が3辺になる', () => {
  const [[a, b, c], ...others] = BOX_FACES;
  const row = inspectMesh(makeBox(1, [0, 0, 0], [1, 1, 1], [[a, c, b], ...others]));

  assert.equal(row.winding, 3);
  assert.equal(row.boundary, 0);
  assert.equal(row.nonManifold, 0);
  assertIssueSamples(row);
});

test('mesh: 3面が共有する辺を非多様体として数える', () => {
  const points = [[0, 0, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1]];
  const row = inspectMesh(makeMesh(1, points, [[0, 1, 2], [0, 1, 3], [0, 1, 4]]));

  assert.equal(row.nonManifold, 1);
  assert.equal(row.boundary, 6);
  assertIssueSamples(row);
});

test('mesh: 退化三角形と未使用頂点を数える', () => {
  const points = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [2, 0, 0], [9, 9, 9]];
  const repeatedVertex = [0, 0, 1];
  const collinear = [0, 1, 3];
  const row = inspectMesh(makeMesh(1, points, [[0, 1, 2], repeatedVertex, collinear]));

  assert.equal(row.triangles, 3);
  assert.equal(row.degenerate, 2);
  assert.equal(row.unused, 1);
  assertNear(row.shortestEdge, 1);
});

test('mesh: UVの範囲外・折り返し・面積ゼロを区別する', () => {
  const normal = [[0.1, 0.1], [0.4, 0.1], [0.1, 0.4]];
  const mirrored = [[0.6, 0.1], [0.6, 0.4], [0.9, 0.1]];
  const outside = [[1.2, 0.1], [1.5, 0.1], [1.2, 0.4]];
  const collapsed = [[0.5, 0.5], [0.5, 0.5], [0.5, 0.5]];
  const row = inspectMesh(makeUvTriangles(1, [normal, mirrored, outside, collapsed]));

  assert.equal(row.uvPositive, 2);
  assert.equal(row.uvNegative, 1);
  assert.equal(row.uvOutside, 1);
  assert.equal(row.uvZero, 1);
});

test('mesh: UVから立体への異方性の伸びを求める', () => {
  const points = [[0, 0, 0], [2, 0, 0], [0, 1, 0]];
  const uv = [[0, 0], [1, 0], [0, 1]];
  const row = inspectMesh(makeMesh(1, points, [[0, 1, 2]], uv));

  assertNear(row.uvStretch, 2, 1e-4);
});

test('mesh: UVの重複だけを数え、辺の共有は数えない', () => {
  const large = [[0.1, 0.1], [0.9, 0.1], [0.1, 0.9]];
  const overlapping = inspectMesh(makeUvTriangles(1, [large, large]));
  const expectedPixels = 0.5 * 0.8 * 0.8 * 256 * 256;
  assertNear(overlapping.uvOverlap, expectedPixels, expectedPixels * 0.05);

  const lower = [[0, 0], [1, 0], [0, 1]];
  const upper = [[1, 0], [1, 1], [0, 1]];
  const adjacent = inspectMesh(makeUvTriangles(1, [lower, upper]));
  assert.equal(adjacent.uvOverlap, 0);
  assert.equal(adjacent.uvOutside, 0);
});

// ---- 交差検査 ----

const flatTriangle = makeTriangle(1, [-1, -1, 0], [1, -1, 0], [0, 1, 0]);

test('cross: 貫通する三角形を数え、交線上の点を返す', () => {
  const piercing = makeTriangle(2, [0.1, -0.4, -1], [0.1, -0.4, 1], [0.1, 0.3, 0.7]);
  const result = inspectCross(flatTriangle, piercing);

  assert.ok(result.tested >= 1);
  assert.equal(result.rows.length, 1);

  const [row] = result.rows;
  assert.equal(row.a, 1);
  assert.equal(row.b, 2);
  assert.equal(row.count, 1);
  assert.ok(row.samples.length >= 1);

  for (const point of row.samples) {
    assertPoint(point);
    assertNear(point[0], 0.1);
    assert.ok(point[1] >= -0.40001 && point[1] <= 0.0118);
    assertNear(point[2], 0);
  }
});

const nonCrossingCases = [
  {
    name: '共面の重なり',
    other: makeTriangle(2, [-0.5, -0.5, 0], [0.5, -0.5, 0], [0, 0.5, 0]),
  },
  {
    name: '辺だけの接触',
    other: makeTriangle(2, [-1, -1, 0], [1, -1, 0], [0, -1, 1]),
  },
  {
    name: '頂点だけの接触',
    other: makeTriangle(2, [0, 1, 0], [1, 2, 1], [-1, 2, 1]),
  },
  {
    name: 'AABBだけの重なり',
    other: makeTriangle(2, [0.9, 0.9, -0.5], [0.9, 0.9, 0.5], [0.8, 0.95, 0.3]),
  },
  {
    name: '離れた配置',
    other: makeTriangle(2, [10, 10, 10], [11, 10, 10], [10, 11, 11]),
  },
];

for (const { name, other } of nonCrossingCases) {
  test(`cross: ${name}は交差に含めない`, () => {
    assert.deepEqual(inspectCross(flatTriangle, other).rows, []);
  });
}

test('cross: 複数の対象から交差する組だけを返す', () => {
  const meshes = [
    makeBox(1),
    makeBox(2, [0.3, 0.4, 0.55], [1.3, 1.4, 1.55]),
    makeBox(3, [5, 5, 5], [6, 6, 6]),
  ];
  const result = run(request('cross', meshes, [1], [2, 3]));

  assert.equal(result.truncated, false);
  assert.equal(result.rows.length, 1);

  const [row] = result.rows;
  assert.equal(row.a, 1);
  assert.equal(row.b, 2);
  assert.ok(row.count > 0);
  assert.ok(row.samples.length >= 1 && row.samples.length <= 8);
  row.samples.forEach(assertPoint);
});

// ---- 視認率検査 ----

test('sight: 手前の遮蔽物は全体を隠し、逆側からは隠さない', () => {
  const blocker = makeBox(2, [-1, -1, 2], [2, 2, 2.1]);
  const [front, back] = inspectSight(makeBox(1), blocker, [
    { yaw: 0, pitch: 0 },
    { yaw: 180, pitch: 0 },
  ]);

  assert.equal(front.percent, 0);
  assert.equal(back.percent, 100);
});

test('sight: 半分を覆う遮蔽物では約50%になる', () => {
  const blocker = makeBox(2, [0.5, -1, 2], [3, 2, 2.1]);
  const [front] = inspectSight(makeBox(1), blocker, [{ yaw: 0, pitch: 0 }]);

  assertNear(front.percent, 50, 1);
});

test('sight: yawの+90度は+X側から見る', () => {
  const blocker = makeBox(2, [2, -1, -1], [2.1, 2, 2]);
  const [front, right, left] = inspectSight(makeBox(1), blocker, [
    { yaw: 0, pitch: 0 },
    { yaw: 90, pitch: 0 },
    { yaw: -90, pitch: 0 },
  ]);

  assert.equal(front.percent, 100);
  assert.equal(right.percent, 0);
  assert.equal(left.percent, 100);
});

test('sight: 正のpitchは上側から見る', () => {
  const blocker = makeBox(2, [-1, 2, -1], [2, 2.1, 2]);
  const [front, above, below] = inspectSight(makeBox(1), blocker, [
    { yaw: 0, pitch: 0 },
    { yaw: 0, pitch: 90 },
    { yaw: 0, pitch: -90 },
  ]);

  assert.equal(front.percent, 100);
  assert.equal(above.percent, 0);
  assert.equal(below.percent, 100);
});

// ---- 入力の検証 ----

function brokenMesh(changes) {
  return request('mesh', [{ ...makeBox(1), ...changes }], [1]);
}

const frontAngle = [{ yaw: 0, pitch: 0 }];
const twoBoxes = [makeBox(1), makeBox(2)];

const invalidInputs = [
  ['データなし', null],
  ['未知の検査種別', request('unknown', [makeBox(1)], [1])],
  ['存在しないメッシュID', request('mesh', [makeBox(1)], [99])],
  ['座標配列なし', brokenMesh({ p: null })],
  ['3の倍数でない座標数', brokenMesh({ p: new Float32Array(23) })],
  ['有限値でない座標', brokenMesh({ p: new Float32Array(24).fill(NaN) })],
  ['3の倍数でない索引数', brokenMesh({ index: new Uint32Array([0, 1]) })],
  ['範囲外の頂点番号', brokenMesh({ index: new Uint32Array([0, 1, 8]) })],
  ['頂点数と合わないUV', brokenMesh({ uv: new Float32Array(2) })],
  ['有限値でないUV', brokenMesh({ uv: new Float32Array(16).fill(Infinity) })],
  ['crossの対象重複', request('cross', twoBoxes, [1], [1, 2])],
  ['sightの対象重複', request('sight', twoBoxes, [1], [1, 2], frontAngle)],
  ['有限値でない角度', request('sight', twoBoxes, [1], [2], [{ yaw: NaN, pitch: 0 }])],
];

for (const [name, data] of invalidInputs) {
  test(`入力: ${name}はエラーを返す`, () => {
    const result = send(data);
    assert.equal(typeof result.error, 'string');
    assert.ok(result.error.trim().length > 0);
  });
}

test('入力: エラーの後も次の検査を実行できる', () => {
  assert.ok(send(request('unknown', [], [])).error);
  assert.equal(inspectMesh(makeBox(1)).triangles, 12);
});

test('crossTriangles: 平面との交差区間から求めた期待値と一致する', () => {
  const PER_KIND = 700;
  const AMBIGUOUS = 1e-6;
  const TOLERANCE = 1e-6;

  // 固定シードの乱数（mulberry32）
  let seed = 0x5eed1234;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const integer = (min, max) => min + Math.floor(random() * (max - min + 1));

  const add = (a, b) => a.map((value, i) => value + b[i]);
  const sub = (a, b) => a.map((value, i) => value - b[i]);
  const scale = (a, factor) => a.map((value) => value * factor);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const normalOf = ([a, b, c]) => cross(sub(b, a), sub(c, a));
  const flat = (triangle) => Float64Array.from(triangle.flat());

  // 座標は3の倍数の整数。符号付き距離を誤差なしで計算でき、重心なども整数になる
  const randomPoint = () => [0, 1, 2].map(() => 3 * integer(-10, 10));
  const randomTriangle = () => [randomPoint(), randomPoint(), randomPoint()];

  // 三角形が平面を横切る区間の両端。片側だけ、または接触だけなら null
  const planeInterval = (triangle, normal, origin, axis) => {
    const distance = triangle.map((vertex) => dot(normal, sub(vertex, origin)));
    if (!distance.some((d) => d > 0) || !distance.some((d) => d < 0)) return null;

    const points = triangle.filter((_, i) => distance[i] === 0);
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3;
      if (distance[i] * distance[j] < 0) {
        const ratio = distance[i] / (distance[i] - distance[j]);
        points.push(add(triangle[i], scale(sub(triangle[j], triangle[i]), ratio)));
      }
    }
    return points
      .map((point) => ({ point, t: dot(axis, point) }))
      .sort((a, b) => a.t - b.t);
  };

  // 期待値。退化、平行、判定が際どい組は null を返して引き直す
  const expectedCrossing = (p, q) => {
    const normalP = normalOf(p);
    const normalQ = normalOf(q);
    const direction = cross(normalP, normalQ);
    const length = Math.hypot(...direction);
    if (length === 0) return null;

    const axis = scale(direction, 1 / length);
    const onP = planeInterval(p, normalQ, q[0], axis);
    const onQ = planeInterval(q, normalP, p[0], axis);
    if (!onP || !onQ) return { hit: false };

    const start = onP[0].t > onQ[0].t ? onP[0] : onQ[0];
    const end = onP[1].t < onQ[1].t ? onP[1] : onQ[1];
    const overlap = end.t - start.t;
    if (Math.abs(overlap) <= AMBIGUOUS) return null;
    return overlap > 0
      ? { hit: true, midpoint: scale(add(start.point, end.point), 0.5) }
      : { hit: false };
  };

  const verify = (p, q, expected, label) => {
    const orders = [
      ['p,q', p, q],
      ['q,p', q, p],
      ['頂点逆順', [...p].reverse(), [...q].reverse()],
    ];
    for (const [order, first, second] of orders) {
      const a = flat(first);
      const b = flat(second);
      const message = `${label} (${order}) ${JSON.stringify([first, second])}`;
      const result = scope.crossTriangles(a, b);
      assert.equal(Boolean(result), expected.hit, message);
      if (!expected.hit) continue;

      const actual = scope.crossingPoint(a, b, result);
      assert.equal(actual.length, 3, message);
      expected.midpoint.forEach((value, i) => {
        assert.ok(
          Math.abs(actual[i] - value) <= TOLERANCE,
          `${message} 中点: ${Array.from(actual)} / 期待値: ${expected.midpoint}`,
        );
      });
    }
  };

  const generators = {
    ランダム: () => [randomTriangle(), randomTriangle()],
    分離: () => {
      const offset = [0, 0, 0];
      offset[integer(0, 2)] = random() < 0.5 ? -90 : 90;
      return [randomTriangle().map((vertex) => add(vertex, offset)), randomTriangle()];
    },
    // p の一辺が q の重心を通る
    貫通: () => {
      let q;
      let half;
      // 辺が q の平面内にあると接触だけになるため、平面を横切る向きになるまで引き直す
      do {
        q = randomTriangle();
        half = randomPoint();
      } while (dot(normalOf(q), half) === 0);
      const center = scale(add(add(q[0], q[1]), q[2]), 1 / 3).map(Math.round);
      return [[add(center, half), sub(center, half), randomPoint()], q];
    },
    // p の頂点ひとつが q の平面に正確に載る
    平面上の頂点: () => {
      const q = randomTriangle();
      const u = scale(sub(q[1], q[0]), 1 / 3).map(Math.round);
      const v = scale(sub(q[2], q[0]), 1 / 3).map(Math.round);
      const onPlane = add(q[0], add(scale(u, integer(-1, 3)), scale(v, integer(-1, 3))));
      return [[onPlane, randomPoint(), randomPoint()], q];
    },
  };

  const hits = {};
  for (const [kind, generate] of Object.entries(generators)) {
    hits[kind] = 0;
    let accepted = 0;
    for (let attempt = 0; accepted < PER_KIND && attempt < PER_KIND * 10; attempt++) {
      const [p, q] = generate();
      const expected = expectedCrossing(p, q);
      if (!expected) continue;
      verify(p, q, expected, `${kind} #${accepted}`);
      accepted++;
      if (expected.hit) hits[kind]++;
    }
    assert.equal(accepted, PER_KIND, `${kind}: 検査数が不足`);
  }

  // 生成条件から決まる結果と、両方の判定が含まれることを確認
  assert.equal(hits.分離, 0);
  assert.equal(hits.貫通, PER_KIND);
  for (const kind of ['ランダム', '平面上の頂点']) {
    assert.ok(hits[kind] > 0 && hits[kind] < PER_KIND, `${kind}: 判定が片方に偏っている`);
  }

  // 共面と、頂点や辺だけの接触は交差に含めない
  const base = [[0, 0, 0], [6, 0, 0], [0, 6, 0]];
  const contacts = {
    共面: [[1, 1, 0], [5, 1, 0], [1, 5, 0]],
    頂点が面に接触: [[1, 1, 0], [1, 1, 5], [3, 1, 5]],
    辺が面に接触: [[1, 1, 0], [2, 1, 0], [1, 1, 5]],
    頂点を共有: [[0, 0, 0], [-3, 0, 3], [-3, 0, -3]],
    辺を共有: [[0, 0, 0], [6, 0, 0], [0, -3, 4]],
    辺同士が一点で接触: [[3, 0, 3], [3, 0, -3], [3, -5, 0]],
  };
  for (const [label, triangle] of Object.entries(contacts)) {
    verify(triangle, base, { hit: false }, label);
  }
});
