'use strict';

/*
 * 3Dモデルの数値検査ワーカー(classic Web Worker、依存なし)
 *
 * 前提
 * - 座標系は Y 上。角度は度数法で、yaw 0 は +Z 側、+90 は +X 側から見る。pitch は正で上から見る。
 * - 全メッシュは同一空間に変換済みの三角形リスト。入力配列は書き換えない。
 * - 検査は選択されたメッシュだけを対象とし、上限を超える負荷は明示的に知らせる。
 */

const MAX_TRIANGLES = 3000000;
const MAX_VERTICES = 20000000;

// 面積ゼロとみなす比率(面積の2倍 / 最長辺の2乗)
const FLAT_RATIO = 1e-7;
const UV_RANGE_TOLERANCE = 1e-6;
const UV_GRID = 256;
const MAX_UV_PIXEL_TESTS = 64000000;
const STRETCH_SAMPLE_RATIO = 4;
const SAMPLES_PER_ISSUE = 2;

const BVH_LEAF_SIZE = 4;
const MAX_NODE_TESTS = 100000000;
const MAX_TRIANGLE_TESTS = 50000000;
const MAX_CROSS_SAMPLES = 8;
// 倍精度の orient3d で符号を保証できる誤差係数(約 7.8e-16)に余裕を持たせた値
const ORIENT_ERROR = 1e-15;

const SIGHT_SIZE = 512;
const MAX_SIGHT_TRIANGLES = 100000000;
const MAX_SIGHT_PIXELS = 1000000000;

// 遮蔽マップで見えている部分に使う色(青緑)。遮蔽側の色はこの色相を避ける。
const VISIBLE_COLOR = [20, 184, 166];
const OWNER_NONE = -2;
const OWNER_VISIBLE = -1;
// 遮蔽マップは1枚で最大1MiBになるため、返す枚数を制限する。
const MAX_OCCLUSION_MAPS = 8;

function inspect(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('検査データがありません。');
  }
  if (!['mesh', 'cross', 'sight', 'occlusion'].includes(data.kind)) {
    throw new Error('検査の種類が正しくありません。');
  }
  if (!Array.isArray(data.meshes)) {
    throw new Error('メッシュの一覧がありません。');
  }

  const byId = new Map();
  for (const mesh of data.meshes) {
    if (!mesh || !Number.isInteger(mesh.id)) {
      throw new Error('メッシュIDは整数で指定してください。');
    }
    if (byId.has(mesh.id)) {
      throw new Error(`メッシュIDが重複しています: ${mesh.id}`);
    }
    byId.set(mesh.id, mesh);
  }

  const a = selectMeshes(data.a, byId, '対象A');
  const selfOnly = data.kind === 'cross' && data.selfOnly === true;
  const b = data.kind === 'mesh' || selfOnly ? [] : selectMeshes(data.b, byId, '対象B');
  const aIds = new Set(a.map((mesh) => mesh.id));
  if (b.some((mesh) => aIds.has(mesh.id))) {
    throw new Error('対象Aと対象Bに同じメッシュは指定できません。');
  }

  let triangles = 0;
  for (const mesh of [...a, ...b]) {
    validateMesh(mesh);
    triangles += mesh.index.length / 3;
  }
  if (triangles > MAX_TRIANGLES) {
    throw new Error(`三角形数が上限(${MAX_TRIANGLES})を超えています: ${triangles}`);
  }

  if (data.kind === 'mesh') {
    return { kind: 'mesh', rows: a.map(inspectMesh) };
  }
  if (data.kind === 'cross') {
    return inspectCross(a, b, selfOnly);
  }
  if (data.kind === 'occlusion') {
    return inspectOcclusion(a, b, data.angles);
  }
  return inspectSight(a, b, data.angles, triangles);
}

/* ---------- 入力チェック ---------- */

function selectMeshes(ids, byId, label) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error(`${label}を1つ以上選択してください。`);
  }
  if (new Set(ids).size !== ids.length) {
    throw new Error(`${label}に同じメッシュが重複しています。`);
  }
  return ids.map((id) => {
    const mesh = byId.get(id);
    if (!mesh) {
      throw new Error(`${label}のメッシュが見つかりません: ${id}`);
    }
    return mesh;
  });
}

// 別 realm(vm など)で作られた型付き配列も受け付けるため instanceof は使わない。
function isTyped(value, type) {
  return Object.prototype.toString.call(value) === `[object ${type}]`;
}

function validateMesh(mesh) {
  const label = `メッシュ ${mesh.id}`;
  if (!isTyped(mesh.p, 'Float32Array') || mesh.p.length % 3 !== 0) {
    throw new Error(`${label}: 頂点座標の形式が正しくありません。`);
  }
  if (!isTyped(mesh.index, 'Uint32Array') || mesh.index.length % 3 !== 0) {
    throw new Error(`${label}: 三角形インデックスの形式が正しくありません。`);
  }

  const vertexCount = mesh.p.length / 3;
  if (vertexCount > MAX_VERTICES) {
    throw new Error(`${label}: 頂点数が上限(${MAX_VERTICES})を超えています。`);
  }
  if (!allFinite(mesh.p)) {
    throw new Error(`${label}: 頂点座標に有限でない値があります。`);
  }
  for (let i = 0; i < mesh.index.length; i++) {
    if (mesh.index[i] >= vertexCount) {
      throw new Error(`${label}: 存在しない頂点を参照しています。`);
    }
  }

  if (mesh.uv !== null && mesh.uv !== undefined) {
    if (!isTyped(mesh.uv, 'Float32Array') || mesh.uv.length !== vertexCount * 2) {
      throw new Error(`${label}: UVの形式または要素数が正しくありません。`);
    }
    if (!allFinite(mesh.uv)) {
      throw new Error(`${label}: UVに有限でない値があります。`);
    }
  }
}

function allFinite(values) {
  for (let i = 0; i < values.length; i++) {
    if (!Number.isFinite(values[i])) return false;
  }
  return true;
}

/* ---------- mesh: 単体メッシュの集計 ---------- */

/*
 * - bounds は面から参照される頂点だけで求める。
 * - 辺は、XYZ が完全に一致する頂点を同一点とみなして集計する。
 * - 同一点を2つ以上含む潰れた三角形は degenerate に数え、辺の集計から除く。
 *   3点が異なる面積ゼロの三角形は接続を担うため、辺の集計に残す。
 */
function inspectMesh(mesh) {
  const { p, index } = mesh;
  const vertexCount = p.length / 3;
  const triangleCount = index.length / 3;
  const rep = weldVertices(p);
  const used = new Uint8Array(vertexCount);
  const edges = new Float64Array(index.length);
  const samples = createSamples();
  const bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  let edgeCount = 0;
  let degenerate = 0;
  let shortestSquared = Infinity;

  for (let t = 0; t < index.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const vertex = index[t + k];
      if (used[vertex]) continue;
      used[vertex] = 1;
      for (let axis = 0; axis < 3; axis++) {
        const value = p[vertex * 3 + axis];
        if (value < bounds[axis]) bounds[axis] = value;
        if (value > bounds[axis + 3]) bounds[axis + 3] = value;
      }
    }

    const shape = triangleShape(p, index, t);
    if (shape.flat) {
      degenerate++;
      samples.add('degenerate', () => triangleCenter(p, index, t));
    }

    const r0 = rep[index[t]];
    const r1 = rep[index[t + 1]];
    const r2 = rep[index[t + 2]];
    if (shape.shortestSquared < shortestSquared) {
      shortestSquared = shape.shortestSquared;
    }
    if (r0 === r1 || r1 === r2 || r2 === r0) continue;
    edges[edgeCount++] = edgeKey(r0, r1, vertexCount);
    edges[edgeCount++] = edgeKey(r1, r2, vertexCount);
    edges[edgeCount++] = edgeKey(r2, r0, vertexCount);
  }

  let unused = 0;
  for (let vertex = 0; vertex < vertexCount; vertex++) {
    if (used[vertex]) continue;
    unused++;
    samples.add('unused', () => readPoint(p, vertex));
  }

  const edgeStats = countEdges(edges.subarray(0, edgeCount), vertexCount, p, samples);
  const uvStats = inspectUv(mesh, samples);

  return {
    id: mesh.id,
    name: String(mesh.name ?? ''),
    triangles: triangleCount,
    vertices: vertexCount,
    bounds: triangleCount > 0 ? bounds : null,
    ...edgeStats,
    degenerate,
    unused,
    shortestEdge: shortestSquared < Infinity ? Math.sqrt(shortestSquared) : null,
    ...uvStats,
    samples: samples.list,
  };
}

function createSamples() {
  const counts = new Map();
  const list = [];
  return {
    list,
    add(issue, getPoint) {
      const count = counts.get(issue) || 0;
      if (count >= SAMPLES_PER_ISSUE) return;
      counts.set(issue, count + 1);
      list.push({ issue, point: getPoint() });
    },
  };
}

function readPoint(p, vertex) {
  return [p[vertex * 3], p[vertex * 3 + 1], p[vertex * 3 + 2]];
}

function triangleCenter(p, index, t) {
  const a = index[t] * 3;
  const b = index[t + 1] * 3;
  const c = index[t + 2] * 3;
  return [0, 1, 2].map((axis) => (p[a + axis] + p[b + axis] + p[c + axis]) / 3);
}

// 各頂点を、XYZ が完全一致する最初の頂点の番号に対応付ける(-0 と +0 は同一)。
function weldVertices(p) {
  const count = p.length / 3;
  const values = new Float32Array(p.length);
  for (let i = 0; i < p.length; i++) values[i] = p[i] + 0;
  const bits = new Uint32Array(values.buffer);

  let size = 4;
  while (size < count * 2) size *= 2;
  const mask = size - 1;
  const table = new Int32Array(size); // 頂点番号 + 1、0 は空き
  const rep = new Uint32Array(count);

  for (let vertex = 0; vertex < count; vertex++) {
    const x = bits[vertex * 3];
    const y = bits[vertex * 3 + 1];
    const z = bits[vertex * 3 + 2];
    let hash = Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791);
    hash = Math.imul(hash ^ (hash >>> 16), 0x2c1b3c6d);
    hash = Math.imul(hash ^ (hash >>> 13), 0x297a2d39);
    let slot = (hash ^ (hash >>> 16)) & mask;

    for (;;) {
      const found = table[slot] - 1;
      if (found < 0) {
        table[slot] = vertex + 1;
        rep[vertex] = vertex;
        break;
      }
      if (bits[found * 3] === x && bits[found * 3 + 1] === y && bits[found * 3 + 2] === z) {
        rep[vertex] = found;
        break;
      }
      slot = (slot + 1) & mask;
    }
  }
  return rep;
}

function triangleShape(p, index, t) {
  const a = index[t] * 3;
  const b = index[t + 1] * 3;
  const c = index[t + 2] * 3;
  const ux = p[b] - p[a];
  const uy = p[b + 1] - p[a + 1];
  const uz = p[b + 2] - p[a + 2];
  const vx = p[c] - p[a];
  const vy = p[c + 1] - p[a + 1];
  const vz = p[c + 2] - p[a + 2];
  const ab = ux * ux + uy * uy + uz * uz;
  const ac = vx * vx + vy * vy + vz * vz;
  const bc = (vx - ux) ** 2 + (vy - uy) ** 2 + (vz - uz) ** 2;
  const doubleArea = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);

  let shortestSquared = Infinity;
  if (ab > 0) shortestSquared = ab;
  if (ac > 0 && ac < shortestSquared) shortestSquared = ac;
  if (bc > 0 && bc < shortestSquared) shortestSquared = bc;
  return {
    flat: doubleArea <= FLAT_RATIO * Math.max(ab, ac, bc),
    shortestSquared,
  };
}

// 無向辺と向きを、倍精度で正確に表せる1つの整数にまとめる。
function edgeKey(from, to, vertexCount) {
  return from < to
    ? (from * vertexCount + to) * 2
    : (to * vertexCount + from) * 2 + 1;
}

function countEdges(edges, vertexCount, p, samples) {
  edges.sort();
  let boundary = 0;
  let nonManifold = 0;
  let winding = 0;

  for (let start = 0; start < edges.length; ) {
    const edge = Math.floor(edges[start] / 2);
    let end = start + 1;
    while (end < edges.length && Math.floor(edges[end] / 2) === edge) end++;

    const faces = end - start;
    let issue = null;
    if (faces === 1) {
      boundary++;
      issue = 'boundary';
    } else if (faces > 2) {
      nonManifold++;
      issue = 'nonManifold';
    } else if (edges[start] === edges[start + 1]) {
      winding++;
      issue = 'winding';
    }

    if (issue) {
      samples.add(issue, () => {
        const low = Math.floor(edge / vertexCount);
        const from = readPoint(p, low);
        const to = readPoint(p, edge - low * vertexCount);
        return from.map((value, axis) => (value + to[axis]) / 2);
      });
    }
    start = end;
  }
  return { boundary, nonManifold, winding };
}

/*
 * - 正負は入力 UV の並びそのままの符号付き面積で判定する(V 軸の反転は補正しない)。
 * - uvStretch は UV→3D 写像の最大特異値 / 最小特異値。等方なら 1。
 *   3D または UV の面積がゼロの三角形は除く。
 * - uvOverlap は 0..1 を 256 角に区切り、画素中心が2面以上の内部に入る画素数。
 *   意図的な左右共有なども重複に含む。
 */
function inspectUv(mesh, samples) {
  const { p, index, uv } = mesh;
  if (!uv) {
    return {
      uvMissing: true,
      uvZero: null,
      uvOutside: null,
      uvPositive: null,
      uvNegative: null,
      uvStretch: null,
      uvOverlap: null,
    };
  }

  let uvZero = 0;
  let uvOutside = 0;
  let uvPositive = 0;
  let uvNegative = 0;
  let uvStretch = null;
  let stretchTriangle = -1;

  for (let t = 0; t < index.length; t += 3) {
    let outside = false;
    for (let k = 0; k < 3; k++) {
      const u = uv[index[t + k] * 2];
      const v = uv[index[t + k] * 2 + 1];
      if (
        u < -UV_RANGE_TOLERANCE || u > 1 + UV_RANGE_TOLERANCE ||
        v < -UV_RANGE_TOLERANCE || v > 1 + UV_RANGE_TOLERANCE
      ) {
        outside = true;
      }
    }
    if (outside) {
      uvOutside++;
      samples.add('uvOutside', () => triangleCenter(p, index, t));
    }

    const area = uvDoubleArea(uv, index, t);
    if (area === 0) {
      uvZero++;
      samples.add('uvZero', () => triangleCenter(p, index, t));
      continue;
    }
    if (area > 0) uvPositive++;
    else uvNegative++;

    const stretch = triangleStretch(p, uv, index, t, Math.abs(area));
    if (stretch !== null && (uvStretch === null || stretch > uvStretch)) {
      uvStretch = stretch;
      stretchTriangle = t;
    }
  }

  if (uvStretch !== null && uvStretch > STRETCH_SAMPLE_RATIO) {
    samples.add('uvStretch', () => triangleCenter(p, index, stretchTriangle));
  }
  return {
    uvMissing: false,
    uvZero,
    uvOutside,
    uvPositive,
    uvNegative,
    uvStretch,
    uvOverlap: countUvOverlap(mesh, samples),
  };
}

// 符号付き面積の2倍。最長辺に対して無視できる大きさなら 0 を返す。
function uvDoubleArea(uv, index, t) {
  const a = index[t] * 2;
  const b = index[t + 1] * 2;
  const c = index[t + 2] * 2;
  const u1 = uv[b] - uv[a];
  const v1 = uv[b + 1] - uv[a + 1];
  const u2 = uv[c] - uv[a];
  const v2 = uv[c + 1] - uv[a + 1];
  const area = u1 * v2 - v1 * u2;
  const longest = Math.max(
    u1 * u1 + v1 * v1,
    u2 * u2 + v2 * v2,
    (u2 - u1) ** 2 + (v2 - v1) ** 2,
  );
  return Math.abs(area) <= FLAT_RATIO * longest ? 0 : area;
}

function triangleStretch(p, uv, index, t, uvArea) {
  if (triangleShape(p, index, t).flat) return null;
  const ia = index[t];
  const ib = index[t + 1];
  const ic = index[t + 2];
  const u1 = uv[ib * 2] - uv[ia * 2];
  const v1 = uv[ib * 2 + 1] - uv[ia * 2 + 1];
  const u2 = uv[ic * 2] - uv[ia * 2];
  const v2 = uv[ic * 2 + 1] - uv[ia * 2 + 1];

  const x1 = p[ib * 3] - p[ia * 3];
  const y1 = p[ib * 3 + 1] - p[ia * 3 + 1];
  const z1 = p[ib * 3 + 2] - p[ia * 3 + 2];
  const x2 = p[ic * 3] - p[ia * 3];
  const y2 = p[ic * 3 + 1] - p[ia * 3 + 1];
  const z2 = p[ic * 3 + 2] - p[ia * 3 + 2];

  // U・V 方向の3D微分に UV 面積を掛けた値。比を求めるため除算は最後にまとめる。
  const ux = x1 * v2 - x2 * v1;
  const uy = y1 * v2 - y2 * v1;
  const uz = z1 * v2 - z2 * v1;
  const vx = x2 * u1 - x1 * u2;
  const vy = y2 * u1 - y1 * u2;
  const vz = z2 * u1 - z1 * u2;
  const e = ux * ux + uy * uy + uz * uz;
  const f = ux * vx + uy * vy + uz * vz;
  const g = vx * vx + vy * vy + vz * vz;
  const largestSquared = (e + g + Math.hypot(e - g, 2 * f)) / 2;

  // 最小特異値は桁落ちしやすいため、特異値の積 = 面積比 を使って求める。
  const area = Math.hypot(y1 * z2 - z1 * y2, z1 * x2 - x1 * z2, x1 * y2 - y1 * x2);
  const ratio = largestSquared / (uvArea * area);
  return Number.isFinite(ratio) ? Math.max(1, ratio) : null;
}

function countUvOverlap(mesh, samples) {
  const { p, index, uv } = mesh;
  const cover = new Uint8Array(UV_GRID * UV_GRID); // 0, 1, 2(2面以上)
  let overlap = 0;
  let tests = 0;

  for (let t = 0; t < index.length; t += 3) {
    const area = uvDoubleArea(uv, index, t);
    if (area === 0) continue;

    const a = index[t] * 2;
    const b = index[t + (area > 0 ? 1 : 2)] * 2;
    const c = index[t + (area > 0 ? 2 : 1)] * 2;
    const ax = uv[a] * UV_GRID;
    const ay = uv[a + 1] * UV_GRID;
    const bx = uv[b] * UV_GRID;
    const by = uv[b + 1] * UV_GRID;
    const cx = uv[c] * UV_GRID;
    const cy = uv[c + 1] * UV_GRID;

    const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5));
    const x1 = Math.min(UV_GRID - 1, Math.floor(Math.max(ax, bx, cx) - 0.5));
    const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5));
    const y1 = Math.min(UV_GRID - 1, Math.floor(Math.max(ay, by, cy) - 0.5));
    if (x0 > x1 || y0 > y1) continue;

    tests += (x1 - x0 + 1) * (y1 - y0 + 1);
    if (tests > MAX_UV_PIXEL_TESTS) return null;

    let overlaps = false;
    for (let y = y0; y <= y1; y++) {
      const py = y + 0.5;
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5;
        // 共有辺上の画素を両側で数えないよう、丸め誤差分だけ内側に限る。
        if (
          (bx - ax) * (py - ay) - (by - ay) * (px - ax) <= 1e-9 ||
          (cx - bx) * (py - by) - (cy - by) * (px - bx) <= 1e-9 ||
          (ax - cx) * (py - cy) - (ay - cy) * (px - cx) <= 1e-9
        ) {
          continue;
        }
        const pixel = y * UV_GRID + x;
        if (cover[pixel] === 0) {
          cover[pixel] = 1;
          continue;
        }
        overlaps = true;
        if (cover[pixel] === 1) {
          cover[pixel] = 2;
          overlap++;
        }
      }
    }
    if (overlaps) samples.add('uvOverlap', () => triangleCenter(p, index, t));
  }
  return overlap;
}

/* ---------- cross: メッシュ間の交差 ---------- */

/*
 * - count は、互いの平面を両側に横切り、交線が正の長さを持つ三角形ペアの数。
 * - 共面、頂点だけ、辺だけの接触は除く。相手の辺がちょうど面上に載る場合も接触とみなす。
 * - 計算誤差の範囲で符号が決まらない場合も接触として扱う。
 * - tested は調べたメッシュの組数。rows には交差があった組だけを入れる。
 * - truncated が true のとき、count と tested は打ち切り時点までの値。
 * - selfOnly が true のときは b を使わず、a の各メッシュ単体の自己交差を調べる。
 *   rows の a と b には同じIDが入り、tested は調べたメッシュ数になる。
 */
function inspectCross(a, b, selfOnly = false) {
  const budget = { nodes: 0, triangles: 0, truncated: false };
  const trees = new Map();
  const treeOf = (mesh) => {
    if (!trees.has(mesh.id)) trees.set(mesh.id, buildBvh(mesh));
    return trees.get(mesh.id);
  };
  const rows = [];
  let tested = 0;

  for (const meshA of a) {
    for (const meshB of selfOnly ? [meshA] : b) {
      if (budget.truncated) break;
      tested++;
      if (meshA.index.length === 0 || meshB.index.length === 0) continue;
      const result = crossMeshes(meshA, treeOf(meshA), meshB, treeOf(meshB), budget);
      if (result.count > 0) {
        rows.push({ a: meshA.id, b: meshB.id, ...result });
      }
    }
    trees.delete(meshA.id);
    if (budget.truncated) break;
  }
  return { kind: 'cross', rows, tested, truncated: budget.truncated };
}

// 三角形を中央値で二分する BVH。右の子は常に「左の子 + 1」に置く。
function buildBvh(mesh) {
  const { p, index } = mesh;
  const count = index.length / 3;
  const order = new Uint32Array(count);
  const centers = new Float32Array(count * 3);
  for (let t = 0; t < count; t++) {
    order[t] = t;
    for (let axis = 0; axis < 3; axis++) {
      centers[t * 3 + axis] =
        (p[index[t * 3] * 3 + axis] +
          p[index[t * 3 + 1] * 3 + axis] +
          p[index[t * 3 + 2] * 3 + axis]) / 3;
    }
  }

  // 葉は分割後に必ず2面以上となるため、節の数は三角形数を超えない。
  const capacity = Math.max(1, count);
  const bounds = new Float32Array(capacity * 6);
  const start = new Uint32Array(capacity);
  const size = new Uint32Array(capacity);
  const left = new Int32Array(capacity).fill(-1);
  size[0] = count;
  let nodeCount = 1;

  for (let node = 0; node < nodeCount; node++) {
    const first = start[node];
    const end = first + size[node];
    const box = node * 6;
    for (let axis = 0; axis < 3; axis++) {
      let min = Infinity;
      let max = -Infinity;
      for (let i = first; i < end; i++) {
        const t = order[i] * 3;
        for (let k = 0; k < 3; k++) {
          const value = p[index[t + k] * 3 + axis];
          if (value < min) min = value;
          if (value > max) max = value;
        }
      }
      bounds[box + axis] = min;
      bounds[box + axis + 3] = max;
    }
    if (size[node] <= BVH_LEAF_SIZE) continue;

    const dx = bounds[box + 3] - bounds[box];
    const dy = bounds[box + 4] - bounds[box + 1];
    const dz = bounds[box + 5] - bounds[box + 2];
    const axis = dx >= dy && dx >= dz ? 0 : dy >= dz ? 1 : 2;
    const half = size[node] >> 1;
    selectMedian(order, centers, axis, first, end - 1, first + half);

    left[node] = nodeCount;
    start[nodeCount] = first;
    size[nodeCount] = half;
    start[nodeCount + 1] = first + half;
    size[nodeCount + 1] = size[node] - half;
    nodeCount += 2;
  }
  return { order, bounds, start, size, left };
}

function selectMedian(order, centers, axis, low, high, target) {
  while (low < high) {
    const pivot = centers[order[(low + high) >> 1] * 3 + axis];
    let i = low;
    let j = high;
    while (i <= j) {
      while (centers[order[i] * 3 + axis] < pivot) i++;
      while (centers[order[j] * 3 + axis] > pivot) j--;
      if (i <= j) {
        const swap = order[i];
        order[i] = order[j];
        order[j] = swap;
        i++;
        j--;
      }
    }
    if (target <= j) high = j;
    else if (target >= i) low = i;
    else return;
  }
}

function crossMeshes(meshA, treeA, meshB, treeB, budget) {
  const triA = new Float64Array(9);
  const triB = new Float64Array(9);
  const self = meshA === meshB;
  const stack = [0, 0];
  let samples = [];
  let stride = 1;
  let count = 0;

  while (stack.length > 0) {
    const nodeB = stack.pop();
    const nodeA = stack.pop();
    if (++budget.nodes > MAX_NODE_TESTS) {
      budget.truncated = true;
      break;
    }
    if (!boxesTouch(treeA.bounds, nodeA * 6, treeB.bounds, nodeB * 6)) continue;

    const leftA = treeA.left[nodeA];
    const leftB = treeB.left[nodeB];
    const sameNode = self && nodeA === nodeB;
    // 自己交差では (A,A), (A,B), (B,B) だけへ進み、逆順の重複を避ける。
    if (sameNode && leftA >= 0) {
      stack.push(leftA, leftA, leftA, leftA + 1, leftA + 1, leftA + 1);
      continue;
    }
    if (leftA >= 0 && (leftB < 0 || treeA.size[nodeA] >= treeB.size[nodeB])) {
      stack.push(leftA, nodeB, leftA + 1, nodeB);
      continue;
    }
    if (leftB >= 0) {
      stack.push(nodeA, leftB, nodeA, leftB + 1);
      continue;
    }

    budget.triangles += sameNode
      ? (treeA.size[nodeA] * (treeA.size[nodeA] - 1)) / 2
      : treeA.size[nodeA] * treeB.size[nodeB];
    if (budget.triangles > MAX_TRIANGLE_TESTS) {
      budget.truncated = true;
      break;
    }
    const endA = treeA.start[nodeA] + treeA.size[nodeA];
    const endB = treeB.start[nodeB] + treeB.size[nodeB];
    for (let i = treeA.start[nodeA]; i < endA; i++) {
      loadTriangle(meshA, treeA.order[i], triA);
      for (let j = sameNode ? i + 1 : treeB.start[nodeB]; j < endB; j++) {
        loadTriangle(meshB, treeB.order[j], triB);
        const crossing = crossTriangles(triA, triB);
        if (!crossing) continue;
        if (self && sharesVertex(triA, triB)) continue;

        // 探索順の先頭に偏らないよう、満杯になるたびに間引いて採取間隔を倍にする。
        if (count % stride === 0) {
          if (samples.length === MAX_CROSS_SAMPLES) {
            samples = samples.filter((_, sample) => sample % 2 === 0);
            stride *= 2;
          }
          if (count % stride === 0) {
            samples.push(crossingPoint(triA, triB, crossing));
          }
        }
        count++;
      }
    }
  }
  return { count, samples };
}

// 頂点番号が同じ場合に加え、番号が別でも座標が完全に一致すれば共有とみなす。
function sharesVertex(triA, triB) {
  for (let i = 0; i < 9; i += 3) {
    for (let j = 0; j < 9; j += 3) {
      if (
        triA[i] === triB[j] &&
        triA[i + 1] === triB[j + 1] &&
        triA[i + 2] === triB[j + 2]
      ) {
        return true;
      }
    }
  }
  return false;
}

function boxesTouch(a, i, b, j) {
  return (
    a[i] <= b[j + 3] && b[j] <= a[i + 3] &&
    a[i + 1] <= b[j + 4] && b[j + 1] <= a[i + 4] &&
    a[i + 2] <= b[j + 5] && b[j + 2] <= a[i + 5]
  );
}

function loadTriangle(mesh, triangle, out) {
  for (let k = 0; k < 3; k++) {
    const vertex = mesh.index[triangle * 3 + k] * 3;
    out[k * 3] = mesh.p[vertex];
    out[k * 3 + 1] = mesh.p[vertex + 1];
    out[k * 3 + 2] = mesh.p[vertex + 2];
  }
}

// ((b-a) × (c-a)) · (d-a)。丸め誤差で符号を保証できない場合は 0 を返す。
function orient(ta, a, tb, b, tc, c, td, d) {
  const ax = ta[a * 3];
  const ay = ta[a * 3 + 1];
  const az = ta[a * 3 + 2];
  const bx = tb[b * 3] - ax;
  const by = tb[b * 3 + 1] - ay;
  const bz = tb[b * 3 + 2] - az;
  const cx = tc[c * 3] - ax;
  const cy = tc[c * 3 + 1] - ay;
  const cz = tc[c * 3 + 2] - az;
  const dx = td[d * 3] - ax;
  const dy = td[d * 3 + 1] - ay;
  const dz = td[d * 3 + 2] - az;

  const yz = by * cz;
  const zy = bz * cy;
  const zx = bz * cx;
  const xz = bx * cz;
  const xy = bx * cy;
  const yx = by * cx;
  const value = (yz - zy) * dx + (zx - xz) * dy + (xy - yx) * dz;
  const magnitude =
    (Math.abs(yz) + Math.abs(zy)) * Math.abs(dx) +
    (Math.abs(zx) + Math.abs(xz)) * Math.abs(dy) +
    (Math.abs(xy) + Math.abs(yx)) * Math.abs(dz);
  return Math.abs(value) <= ORIENT_ERROR * magnitude ? 0 : value;
}

// 平面の片側に単独である頂点を返す。両側に頂点がなければ -1。
function loneVertex(d0, d1, d2) {
  const min = Math.min(d0, d1, d2);
  const max = Math.max(d0, d1, d2);
  if (!(min < 0 && max > 0)) return -1;
  const positives = (d0 > 0 ? 1 : 0) + (d1 > 0 ? 1 : 0) + (d2 > 0 ? 1 : 0);
  if (positives === 1) return d0 > 0 ? 0 : d1 > 0 ? 1 : 2;
  return d0 < 0 ? 0 : d1 < 0 ? 1 : 2;
}

/*
 * Guigue-Devillers 法。互いの平面で単独側の頂点を先頭に並べ替えると、
 * 交線上の2区間が重なるかを2つの orient の符号だけで判定できる。
 * 等号を除くことで、点だけの接触を交差に含めない。
 */
function crossTriangles(p, q) {
  const p0 = orient(q, 0, q, 1, q, 2, p, 0);
  const p1 = orient(q, 0, q, 1, q, 2, p, 1);
  const p2 = orient(q, 0, q, 1, q, 2, p, 2);
  const pa = loneVertex(p0, p1, p2);
  if (pa < 0) return null;

  const q0 = orient(p, 0, p, 1, p, 2, q, 0);
  const q1 = orient(p, 0, p, 1, p, 2, q, 1);
  const q2 = orient(p, 0, p, 1, p, 2, q, 2);
  const qa = loneVertex(q0, q1, q2);
  if (qa < 0) return null;

  const dp = [p0, p1, p2];
  const dq = [q0, q1, q2];
  let pb = (pa + 1) % 3;
  let pc = (pa + 2) % 3;
  let qb = (qa + 1) % 3;
  let qc = (qa + 2) % 3;
  if (dp[pa] < 0) [qb, qc] = [qc, qb];
  if (dq[qa] < 0) [pb, pc] = [pc, pb];

  if (orient(p, pa, p, pb, q, qa, q, qb) >= 0) return null;
  if (orient(p, pa, p, pc, q, qc, q, qa) >= 0) return null;
  return { pa, pb, pc, qa, qb, qc, dp, dq };
}

// 2つの三角形が共有する交線区間の中点を返す。
function crossingPoint(p, q, crossing) {
  const { pa, pb, pc, qa, qb, qc, dp, dq } = crossing;
  const pStart = planeHit(p, pa, pb, dp);
  const pEnd = planeHit(p, pa, pc, dp);
  const qStart = planeHit(q, qa, qc, dq);
  const qEnd = planeHit(q, qa, qb, dq);
  const direction = pEnd.map((value, axis) => value - pStart[axis]);
  const along = (point) =>
    direction.reduce((sum, value, axis) => sum + value * (point[axis] - pStart[axis]), 0);

  const from = along(qStart) > 0 ? qStart : pStart;
  const to = along(qEnd) < along(pEnd) ? qEnd : pEnd;
  return from.map((value, axis) => (value + to[axis]) / 2);
}

function planeHit(triangle, from, to, distances) {
  const ratio = distances[from] / (distances[from] - distances[to]);
  return [0, 1, 2].map((axis) => {
    const start = triangle[from * 3 + axis];
    return start + (triangle[to * 3 + axis] - start) * ratio;
  });
}

/* ---------- sight: 視線方向の見え方 ---------- */

/*
 * - 正射影。対象Aの投影範囲の長辺を 512px とし、画素中心で面積を近似する。
 * - 対象A同士の重なりは最前面だけを残すため、画素は二重に数えない。
 * - 表裏は区別せず、両面とも描画・遮蔽するものとして扱う。透明度は考慮しない。
 * - 遮蔽物は対象Bだけ。奥行が誤差範囲で等しい場合は見えているとみなす。
 */
function inspectSight(a, b, angles, triangles) {
  if (!Array.isArray(angles) || angles.length === 0) {
    throw new Error('検査する角度を1つ以上指定してください。');
  }
  for (const angle of angles) {
    if (!angle || !Number.isFinite(angle.yaw) || !Number.isFinite(angle.pitch)) {
      throw new Error('角度は有限の数値で指定してください。');
    }
  }
  if (triangles * angles.length > MAX_SIGHT_TRIANGLES) {
    throw new Error('三角形数と角度数の組み合わせが多すぎます。対象か角度を減らしてください。');
  }

  const target = new Float64Array(SIGHT_SIZE * SIGHT_SIZE);
  const blocker = new Float64Array(SIGHT_SIZE * SIGHT_SIZE);
  const budget = { pixels: 0 };
  const rows = angles.map(({ yaw, pitch }) => {
    const view = createView(a, yaw, pitch);
    let pixels = 0;
    let visible = 0;

    if (view) {
      target.fill(-Infinity);
      blocker.fill(-Infinity);
      for (const mesh of a) rasterize(mesh, view, target, budget);
      for (const mesh of b) rasterize(mesh, view, blocker, budget);
      const length = view.width * view.height;
      for (let i = 0; i < length; i++) {
        if (target[i] === -Infinity) continue;
        pixels++;
        if (target[i] >= blocker[i] - view.tolerance) visible++;
      }
    }
    return {
      yaw,
      pitch,
      pixels,
      visible,
      percent: pixels > 0 ? (visible / pixels) * 100 : null,
    };
  });
  return { kind: 'sight', rows };
}

/* ---------- 遮蔽の内訳 ---------- */

function inspectOcclusion(targets, blockers, angles) {
  if (!Array.isArray(angles) || angles.length === 0) {
    throw new Error('検査する角度を1つ以上指定してください。');
  }
  for (const angle of angles) {
    if (!angle || !Number.isFinite(angle.yaw) || !Number.isFinite(angle.pitch)) {
      throw new Error('角度は有限の数値で指定してください。');
    }
  }

  // 遮蔽側は対象メッシュごとに描き直すため、その回数分を負荷に含める。
  const passes = targets.length * angles.length;
  const work =
    countTriangles(targets) * angles.length + countTriangles(blockers) * passes;
  if (work > MAX_SIGHT_TRIANGLES || passes * SIGHT_SIZE * SIGHT_SIZE > MAX_SIGHT_PIXELS) {
    throw new Error('メッシュ数と角度数の組み合わせが多すぎます。対象か角度を減らしてください。');
  }

  const size = SIGHT_SIZE * SIGHT_SIZE;
  const targetDepth = new Float64Array(size);
  const blockerDepth = new Float64Array(size);
  const owners = new Int32Array(size);
  const counts = new Uint32Array(blockers.length);
  const colors = blockers.map((_, index) => blockerColor(index));
  const budget = { pixels: 0 };
  const rows = [];
  const maps = [];
  let omittedMaps = 0;

  for (const mesh of targets) {
    for (const { yaw, pitch } of angles) {
      const view = createView([mesh], yaw, pitch);
      let pixels = 0;
      let visible = 0;
      counts.fill(0);

      if (view) {
        const length = view.width * view.height;
        targetDepth.fill(-Infinity, 0, length);
        blockerDepth.fill(-Infinity, 0, length);
        owners.fill(OWNER_NONE, 0, length);
        rasterize(mesh, view, targetDepth, budget);
        blockers.forEach((blocker, index) => {
          rasterize(blocker, view, blockerDepth, budget, owners, index);
        });

        for (let i = 0; i < length; i++) {
          if (targetDepth[i] === -Infinity) {
            owners[i] = OWNER_NONE;
            continue;
          }
          pixels++;
          if (targetDepth[i] >= blockerDepth[i] - view.tolerance) {
            visible++;
            owners[i] = OWNER_VISIBLE;
          } else {
            counts[owners[i]]++;
          }
        }
        // 画像は対象と角度の組ごとに、上限の枚数まで作る。
        if (pixels > 0) {
          if (maps.length < MAX_OCCLUSION_MAPS) {
            maps.push({ rowIndex: rows.length, image: paintOcclusion(view, owners, colors) });
          } else {
            omittedMaps++;
          }
        }
      }

      rows.push({
        id: mesh.id,
        name: meshName(mesh),
        yaw,
        pitch,
        pixels,
        visible,
        percent: pixels > 0 ? (visible / pixels) * 100 : null,
        blockers: blockers
          .map((blocker, index) => ({
            id: blocker.id,
            name: meshName(blocker),
            pixels: counts[index],
            percent: pixels > 0 ? (counts[index] / pixels) * 100 : null,
            color: toHex(colors[index]),
          }))
          .filter((blocker) => blocker.pixels > 0)
          .sort((left, right) => right.pixels - left.pixels),
      });
    }
  }

  const warnings = [
    `結果は最大${SIGHT_SIZE}×${SIGHT_SIZE}画素の平行投影による近似値です。`,
    '遮蔽として数えるのは、同じモデル内で「相手」に指定した部品だけです。検査対象同士の重なりや、選択していない部品は含みません。',
    '遮蔽の画像は、部品と角度ごとに切り出した別々の投影です。カメラ表示の縮尺とは異なり、画像同士で大きさや位置を比べることはできません。',
    '材質やテクスチャの透明度は考慮せず、すべて不透明として扱います。',
  ];
  if (rows.some((row) => row.pixels === 0)) {
    warnings.push('画素を取得できなかった対象と角度があり、その割合は算出していません。');
  }
  if (omittedMaps > 0) {
    warnings.push(
      `遮蔽の画像は${MAX_OCCLUSION_MAPS}枚までです。残り${omittedMaps}枚は省略しましたが、数値はすべて集計しています。`,
    );
  }
  // image は互換性のために残した、最初の画像への参照。
  const image = maps.length > 0 ? maps[0].image : null;
  return { kind: 'occlusion', rows, image, maps, warnings };
}

function countTriangles(meshes) {
  return meshes.reduce((total, mesh) => total + mesh.index.length / 3, 0);
}

function meshName(mesh) {
  return typeof mesh.name === 'string' && mesh.name ? mesh.name : `メッシュ ${mesh.id}`;
}

function paintOcclusion(view, owners, colors) {
  const { width, height } = view;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let row = 0; row < height; row++) {
    // 検査用バッファは下から上、画像は上から下に並ぶ。
    const imageRow = height - 1 - row;
    for (let column = 0; column < width; column++) {
      const owner = owners[row * width + column];
      if (owner === OWNER_NONE) continue;
      const color = owner === OWNER_VISIBLE ? VISIBLE_COLOR : colors[owner];
      data.set(color, (imageRow * width + column) * 4);
    }
  }
  return { width, height, data };
}

function blockerColor(index) {
  // 黄金比で色相を散らし、青緑付近(140〜210度)を避ける。
  const hue = (210 + ((index * 0.618033988749895) % 1) * 290) % 360;
  const lightness = [0.5, 0.4, 0.6][index % 3];
  const chroma = 0.8 * Math.min(lightness, 1 - lightness);
  return [0, 8, 4].map((offset) => {
    const k = (offset + hue / 30) % 12;
    const value = lightness - chroma * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(value * 255);
  });
}

function toHex(color) {
  return `#${color.map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

function createView(meshes, yaw, pitch) {
  const yawRadians = (yaw * Math.PI) / 180;
  const pitchRadians = (pitch * Math.PI) / 180;
  const sinYaw = Math.sin(yawRadians);
  const cosYaw = Math.cos(yawRadians);
  const sinPitch = Math.sin(pitchRadians);
  const cosPitch = Math.cos(pitchRadians);
  // 画面右、画面上、視点側(値が大きいほど手前)の順
  const axes = [
    [cosYaw, 0, -sinYaw],
    [-sinYaw * sinPitch, cosPitch, -cosYaw * sinPitch],
    [sinYaw * cosPitch, sinPitch, cosYaw * cosPitch],
  ];

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const { p, index } of meshes) {
    for (let i = 0; i < index.length; i++) {
      const vertex = index[i] * 3;
      for (let k = 0; k < 3; k++) {
        const axis = axes[k];
        const value = p[vertex] * axis[0] + p[vertex + 1] * axis[1] + p[vertex + 2] * axis[2];
        if (value < min[k]) min[k] = value;
        if (value > max[k]) max[k] = value;
      }
    }
  }

  const spanX = max[0] - min[0];
  const spanY = max[1] - min[1];
  const span = Math.max(spanX, spanY);
  if (!(span > 0)) return null;

  const scale = SIGHT_SIZE / span;
  const width = Math.min(SIGHT_SIZE, Math.max(1, Math.ceil(spanX * scale)));
  const height = Math.min(SIGHT_SIZE, Math.max(1, Math.ceil(spanY * scale)));
  return {
    axes,
    scale,
    width,
    height,
    offsetX: (width - spanX * scale) / 2 - min[0] * scale,
    offsetY: (height - spanY * scale) / 2 - min[1] * scale,
    minDepth: min[2],
    tolerance:
      1e-6 * Math.max(span, max[2] - min[2]) +
      1e-7 * Math.max(Math.abs(min[2]), Math.abs(max[2])),
  };
}

// owners を渡すと、最も手前の面を持つメッシュの番号(owner)も画素ごとに記録する。
function rasterize(mesh, view, buffer, budget, owners = null, owner = 0) {
  const { p, index } = mesh;
  const { axes, scale, width, height, offsetX, offsetY, minDepth, tolerance } = view;
  const [right, up, toward] = axes;
  const x = [0, 0, 0];
  const y = [0, 0, 0];
  const z = [0, 0, 0];

  for (let t = 0; t < index.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const vertex = index[t + k] * 3;
      const px = p[vertex];
      const py = p[vertex + 1];
      const pz = p[vertex + 2];
      x[k] = (px * right[0] + py * right[1] + pz * right[2]) * scale + offsetX;
      y[k] = (px * up[0] + py * up[1] + pz * up[2]) * scale + offsetY;
      z[k] = px * toward[0] + py * toward[1] + pz * toward[2];
    }

    const maxZ = Math.max(z[0], z[1], z[2]);
    if (maxZ < minDepth - tolerance) continue; // 対象より奥なので結果に影響しない
    if (Math.max(x[0], x[1], x[2]) < 0 || Math.min(x[0], x[1], x[2]) > width) continue;
    const firstRow = Math.max(0, Math.ceil(Math.min(y[0], y[1], y[2]) - 0.5));
    const lastRow = Math.min(height - 1, Math.floor(Math.max(y[0], y[1], y[2]) - 0.5));
    if (firstRow > lastRow) continue;

    const x1 = x[1] - x[0];
    const y1 = y[1] - y[0];
    const x2 = x[2] - x[0];
    const y2 = y[2] - y[0];
    const area = x1 * y2 - y1 * x2;
    if (Math.abs(area) < 1e-12) continue; // 真横を向いた面は投影面積を持たない

    const z1 = z[1] - z[0];
    const z2 = z[2] - z[0];
    const slopeX = (z1 * y2 - z2 * y1) / area;
    const slopeY = (z2 * x1 - z1 * x2) / area;
    const minZ = Math.min(z[0], z[1], z[2]);

    for (let row = firstRow; row <= lastRow; row++) {
      const centerY = row + 0.5;
      let from = Infinity;
      let to = -Infinity;
      for (let k = 0; k < 3; k++) {
        const next = (k + 1) % 3;
        if (y[k] === y[next]) continue;
        if (centerY < Math.min(y[k], y[next]) || centerY > Math.max(y[k], y[next])) continue;
        const hit = x[k] + ((centerY - y[k]) * (x[next] - x[k])) / (y[next] - y[k]);
        if (hit < from) from = hit;
        if (hit > to) to = hit;
      }

      // 隣り合う面の間に隙間ができないよう、丸め誤差分だけ広げる。
      const first = Math.max(0, Math.ceil(from - 0.5 - 1e-9));
      const last = Math.min(width - 1, Math.floor(to - 0.5 + 1e-9));
      budget.pixels += 1 + Math.max(0, last - first + 1);
      if (budget.pixels > MAX_SIGHT_PIXELS) {
        throw new Error('見え方の検査の負荷が上限を超えました。対象か角度を減らしてください。');
      }

      const rowDepth = z[0] + slopeY * (centerY - y[0]);
      for (let column = first; column <= last; column++) {
        let depth = rowDepth + slopeX * (column + 0.5 - x[0]);
        // 真横に近い面は傾きが極端になるため、面の奥行範囲に収める。
        if (depth < minZ) depth = minZ;
        else if (depth > maxZ) depth = maxZ;
        const pixel = row * width + column;
        if (depth > buffer[pixel]) {
          buffer[pixel] = depth;
          if (owners !== null) owners[pixel] = owner;
        }
      }
    }
  }
}

self.onmessage = (e) => {
  try {
    self.postMessage(inspect(e.data));
  } catch (error) {
    self.postMessage({
      error: error && error.message ? error.message : '検査中に不明なエラーが発生しました。',
    });
  }
};
