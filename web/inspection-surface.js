/**
 * 形状比較モジュール（依存なし・DOM不使用）
 *
 * トポロジーの異なる試作Aと基準Bを、それぞれ一つの面の集合として比較する。
 * 標本点から相手の三角形上の最近点を求めるため、分割や統合があっても使える。
 * 結果は標本に基づく近似であり、厳密なハウスドルフ距離ではない。
 */

const MAX_VERTICES = 3_000_000;
const MAX_TRIANGLES = 2_000_000;
const MAX_SAMPLES = 100_000;
const MIN_SAMPLES = 16;
const MAX_HEAT = 2000;
const MAX_STEPS = 300_000_000;
const MAX_COORDINATE = 1e6;
const LEAF_SIZE = 8;
const MAX_HITS = 32;

const nameOf = (mesh) => String(mesh?.name ?? mesh?.id ?? '名称なし');
const round = (value) => (value === null ? null : Math.round(value * 1e4) / 1e4 + 0);
const percent = (value) => (Math.floor(value * 1000) / 10).toFixed(1);

function tableSize(minimum) {
  let size = 16;
  while (size < minimum) size *= 2;
  return size;
}

function mix(h) {
  h ^= h >>> 16;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 13;
  h = Math.imul(h, 0x297a2d39);
  return (h ^ (h >>> 15)) >>> 0;
}

function numberOption(value, fallback, valid, message) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || !valid(value)) throw new Error(message);
  return value;
}

/** 入力の構造を検査する。続行できない不正は例外にする。 */
function validateMesh(mesh, label) {
  const fail = (reason) => {
    throw new Error(`${label}「${nameOf(mesh)}」の${reason}`);
  };
  if (!mesh || !ArrayBuffer.isView(mesh.p) || mesh.p.length % 3) fail('頂点座標が不正です。');
  if (!ArrayBuffer.isView(mesh.index) || mesh.index.length % 3) fail('三角形の番号が不正です。');
  const count = mesh.p.length / 3;
  if (mesh.uv && mesh.uv.length !== count * 2) fail('UVの数が頂点数と一致しません。');
  if (mesh.skin) {
    const { names, joints, weights } = mesh.skin;
    if (!Array.isArray(names)) fail('ボーン名がありません。');
    if (joints?.length !== count * 4 || weights?.length !== count * 4) {
      fail('ウェイトの数が頂点数と一致しません。');
    }
  }
}

/** ボーンを名前で共通番号に変換し、頂点ごとのウェイトを正規化する。 */
function copySkin(group, mesh, offset, bones, warnings, label) {
  const { names, joints, weights } = mesh.skin;
  if (new Set(names).size !== names.length) {
    warnings.add(`${label}「${nameOf(mesh)}」に同名のボーンがあり、ウェイトを合算しました。`);
  }
  const ids = names.map((name) => {
    if (!bones.has(name)) bones.set(name, bones.size);
    return bones.get(name);
  });
  let bad = 0;
  for (let v = 0; v < mesh.p.length / 3; v++) {
    let sum = 0;
    let valid = true;
    for (let k = v * 4; k < v * 4 + 4; k++) {
      const weight = weights[k];
      if (weight === 0) continue;
      if (!(weight > 0 && weight < 1e6) || joints[k] >= ids.length) valid = false;
      else sum += weight;
    }
    if (!valid) bad++;
    if (!valid || !(sum > 1e-12)) continue;
    group.weighted[offset + v] = 1;
    for (let k = 0; k < 4; k++) {
      const weight = weights[v * 4 + k];
      if (!weight) continue;
      group.joints[(offset + v) * 4 + k] = ids[joints[v * 4 + k]];
      group.weights[(offset + v) * 4 + k] = weight / sum;
    }
  }
  if (bad) warnings.add(`${label}「${nameOf(mesh)}」の不正なウェイト ${bad} 頂点を除外しました。`);
}

/** 複数メッシュを一つの配列にまとめ、面積・範囲・有効な三角形を求める。 */
function collect(meshes, label, bones, warnings) {
  if (!Array.isArray(meshes) || !meshes.length) throw new Error(`${label}の比較対象がありません。`);
  let vertexCount = 0;
  let triangleCount = 0;
  for (const mesh of meshes) {
    validateMesh(mesh, label);
    vertexCount += mesh.p.length / 3;
    triangleCount += mesh.index.length / 3;
  }
  if (vertexCount > MAX_VERTICES || triangleCount > MAX_TRIANGLES) {
    throw new Error(`${label}が大きすぎます。頂点300万、三角形200万以下に絞ってください。`);
  }

  const skinned = meshes.some((mesh) => mesh.skin);
  const group = {
    label,
    p: new Float32Array(vertexCount * 3),
    uv: new Float32Array(vertexCount * 2).fill(NaN),
    weighted: new Uint8Array(vertexCount),
    joints: new Uint32Array(skinned ? vertexCount * 4 : 0),
    weights: new Float32Array(skinned ? vertexCount * 4 : 0),
    invalid: 0,
  };
  const { p } = group;
  const tri = new Uint32Array(triangleCount * 3);
  let offset = 0;
  let kept = 0;
  for (const mesh of meshes) {
    const count = mesh.p.length / 3;
    // 0を足して負のゼロを正のゼロにそろえる（同一座標の結合用）
    for (let i = 0; i < mesh.p.length; i++) p[offset * 3 + i] = mesh.p[i] + 0;
    if (mesh.uv) group.uv.set(mesh.uv, offset * 2);
    if (mesh.skin) copySkin(group, mesh, offset, bones, warnings, label);
    for (let i = 0; i < mesh.index.length; i += 3) {
      let valid = true;
      for (let c = 0; c < 3; c++) {
        const v = mesh.index[i + c];
        if (!(v >= 0 && v < count)) {
          valid = false;
          break;
        }
        const at = (offset + v) * 3;
        for (let axis = 0; axis < 3; axis++) {
          if (!(Math.abs(p[at + axis]) <= MAX_COORDINATE)) valid = false;
        }
        tri[kept * 3 + c] = offset + v;
      }
      if (valid) kept++;
      else group.invalid++;
    }
    offset += count;
  }
  group.tri = tri.subarray(0, kept * 3);
  measure(group, kept, vertexCount);
  if (group.invalid) {
    warnings.add(`${label}の不正な番号・座標を含む三角形 ${group.invalid} 件を除外しました。`);
  }
  if (!group.live.length) throw new Error(`${label}に面積のある三角形がありません。`);
  const collapsed = kept - group.live.length;
  if (collapsed) warnings.add(`${label}のつぶれた三角形 ${collapsed} 件を距離計算から除外しました。`);
  return group;
}

function measure(group, triangleCount, vertexCount) {
  const { p, tri } = group;
  const live = new Uint32Array(triangleCount);
  const areas = new Float64Array(triangleCount);
  const used = new Uint8Array(vertexCount);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let count = 0;
  let area = 0;
  for (let t = 0; t < triangleCount; t++) {
    const a = tri[t * 3] * 3;
    const b = tri[t * 3 + 1] * 3;
    const c = tri[t * 3 + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    const cross = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    const longest = Math.max(
      ux * ux + uy * uy + uz * uz,
      vx * vx + vy * vy + vz * vz,
      (ux - vx) ** 2 + (uy - vy) ** 2 + (uz - vz) ** 2,
    );
    if (!(cross > longest * 1e-12)) continue;
    areas[count] = cross / 2;
    area += cross / 2;
    live[count++] = t;
    for (const at of [a, b, c]) {
      if (used[at / 3]) continue;
      used[at / 3] = 1;
      for (let axis = 0; axis < 3; axis++) {
        const value = p[at + axis];
        if (value < min[axis]) min[axis] = value;
        if (value > max[axis]) max[axis] = value;
      }
    }
  }
  const vertices = new Uint32Array(vertexCount);
  let usedCount = 0;
  for (let v = 0; v < vertexCount; v++) if (used[v]) vertices[usedCount++] = v;
  Object.assign(group, {
    live: live.subarray(0, count),
    areas: areas.subarray(0, count),
    vertices: vertices.subarray(0, usedCount),
    area,
    min,
    max,
  });
}

/** 完全に同じ座標の頂点を結合する。 */
function weld(p) {
  const bits = new Uint32Array(p.buffer, p.byteOffset, p.length);
  const count = p.length / 3;
  const mask = tableSize(count * 2) - 1;
  const table = new Int32Array(mask + 1).fill(-1);
  const result = new Uint32Array(count);
  for (let v = 0; v < count; v++) {
    const x = bits[v * 3], y = bits[v * 3 + 1], z = bits[v * 3 + 2];
    let slot = mix(Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca6b) ^ Math.imul(z, 0xc2b2ae35)) & mask;
    for (;;) {
      const other = table[slot];
      if (other < 0) {
        table[slot] = v;
        result[v] = v;
        break;
      }
      if (bits[other * 3] === x && bits[other * 3 + 1] === y && bits[other * 3 + 2] === z) {
        result[v] = other;
        break;
      }
      slot = (slot + 1) & mask;
    }
  }
  return result;
}

/**
 * 体積（立方メートル）を求める。全ての辺が逆向きに一度ずつ共有される場合だけ値を返す。
 * 自己交差や部品同士の重なりは検査しない。
 */
function closedVolume(group, warnings) {
  const { p, tri, label } = group;
  const reject = (reason) => {
    warnings.add(`${label}の体積は算出できません（${reason}）。`);
    return null;
  };
  if (group.invalid) return reject('不正な三角形があります');
  const ids = weld(p);
  const total = tri.length / 3;
  const mask = tableSize(total * 3) - 1;
  const low = new Uint32Array(mask + 1);
  const high = new Uint32Array(mask + 1);
  const flags = new Uint8Array(mask + 1);
  const parent = Uint32Array.from(ids);
  const find = (v) => {
    while (parent[v] !== v) {
      parent[v] = parent[parent[v]];
      v = parent[v];
    }
    return v;
  };
  let edges = 0;
  let paired = 0;
  for (let t = 0; t < tri.length; t += 3) {
    const corner = [ids[tri[t]], ids[tri[t + 1]], ids[tri[t + 2]]];
    if (corner[0] === corner[1] || corner[1] === corner[2] || corner[2] === corner[0]) continue;
    for (let c = 0; c < 3; c++) {
      const from = corner[c];
      const to = corner[(c + 1) % 3];
      const lo = Math.min(from, to);
      const hi = Math.max(from, to);
      const bit = from < to ? 1 : 2;
      let slot = mix(Math.imul(lo, 0x9e3779b1) ^ Math.imul(hi, 0x85ebca6b)) & mask;
      while (flags[slot] && (low[slot] !== lo || high[slot] !== hi)) slot = (slot + 1) & mask;
      if (flags[slot] & bit) return reject('面の向きの不一致、または3面以上で共有する辺があります');
      if (flags[slot]) {
        paired++;
      } else {
        low[slot] = lo;
        high[slot] = hi;
        // 閉じた面の辺数は三角形数の1.5倍を超えない
        if (++edges > total * 1.5) return reject('開いた縁があります');
      }
      flags[slot] |= bit;
      parent[find(from)] = find(to);
    }
  }
  if (!edges || edges !== paired) return reject('開いた縁があります');

  const [ox, oy, oz] = group.min.map((value, axis) => (value + group.max[axis]) / 2);
  const parts = new Map();
  for (let t = 0; t < tri.length; t += 3) {
    const a = tri[t] * 3, b = tri[t + 1] * 3, c = tri[t + 2] * 3;
    const ax = p[a] - ox, ay = p[a + 1] - oy, az = p[a + 2] - oz;
    const bx = p[b] - ox, by = p[b + 1] - oy, bz = p[b + 2] - oz;
    const cx = p[c] - ox, cy = p[c + 1] - oy, cz = p[c + 2] - oz;
    const volume = (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
    const root = find(ids[tri[t]]);
    parts.set(root, (parts.get(root) ?? 0) + volume);
  }
  let sum = 0;
  let positive = false;
  let negative = false;
  for (const volume of parts.values()) {
    sum += volume;
    if (volume > 1e-15) positive = true;
    if (volume < -1e-15) negative = true;
  }
  if (positive && negative) return reject('空洞または裏返った部品が混在しています');
  if (negative) warnings.add(`${label}は全体の面が内向きのため、体積を絶対値で扱いました。`);
  if (parts.size > 1) warnings.add(`${label}の体積は閉じた ${parts.size} 部品の合計で、重なりを差し引いていません。`);
  return Math.abs(sum);
}

/** 中央付近で二分する。反復を制限しても、箱は実際の内容から作るため探索は正しい。 */
function partition(order, centers, axis, lo, hi, middle) {
  for (let guard = 64; lo < hi && guard > 0; guard--) {
    const x = centers[order[lo] * 3 + axis];
    const y = centers[order[(lo + hi) >> 1] * 3 + axis];
    const z = centers[order[hi] * 3 + axis];
    const pivot = Math.max(Math.min(x, y), Math.min(Math.max(x, y), z));
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (centers[order[i] * 3 + axis] < pivot) i++;
      while (centers[order[j] * 3 + axis] > pivot) j--;
      if (i <= j) {
        const swap = order[i];
        order[i++] = order[j];
        order[j--] = swap;
      }
    }
    if (middle <= j) hi = j;
    else if (middle >= i) lo = i;
    else return;
  }
}

/** 三角形数を等分する平衡AABB木を作る。左の子は常に自身の次の番号になる。 */
function buildTree(group) {
  const { p, tri, live } = group;
  const total = live.length;
  const centers = new Float32Array(total * 3);
  const order = new Uint32Array(total);
  for (let i = 0; i < total; i++) {
    order[i] = i;
    const t = live[i] * 3;
    for (let axis = 0; axis < 3; axis++) {
      centers[i * 3 + axis] =
        (p[tri[t] * 3 + axis] + p[tri[t + 1] * 3 + axis] + p[tri[t + 2] * 3 + axis]) / 3;
    }
  }
  const capacity = (total >> 1) + 2;
  const box = new Float32Array(capacity * 6);
  const right = new Uint32Array(capacity);
  const start = new Uint32Array(capacity);
  const count = new Uint8Array(capacity);
  let nodes = 0;

  const build = (lo, hi) => {
    const node = nodes++;
    const at = node * 6;
    if (hi - lo <= LEAF_SIZE) {
      start[node] = lo;
      count[node] = hi - lo;
      box.fill(Infinity, at, at + 3);
      box.fill(-Infinity, at + 3, at + 6);
      for (let i = lo; i < hi; i++) {
        const t = live[order[i]] * 3;
        for (let c = 0; c < 3; c++) {
          for (let axis = 0; axis < 3; axis++) {
            const value = p[tri[t + c] * 3 + axis];
            if (value < box[at + axis]) box[at + axis] = value;
            if (value > box[at + 3 + axis]) box[at + 3 + axis] = value;
          }
        }
      }
      return node;
    }
    let axis = 0;
    let widest = -1;
    for (let k = 0; k < 3; k++) {
      let min = Infinity;
      let max = -Infinity;
      for (let i = lo; i < hi; i++) {
        const value = centers[order[i] * 3 + k];
        if (value < min) min = value;
        if (value > max) max = value;
      }
      if (max - min > widest) {
        widest = max - min;
        axis = k;
      }
    }
    const middle = (lo + hi) >> 1;
    if (widest > 0) partition(order, centers, axis, lo, hi - 1, middle);
    const l = build(lo, middle) * 6;
    right[node] = build(middle, hi);
    const r = right[node] * 6;
    for (let k = 0; k < 3; k++) {
      box[at + k] = Math.min(box[l + k], box[r + k]);
      box[at + 3 + k] = Math.max(box[l + 3 + k], box[r + 3 + k]);
    }
    return node;
  };
  build(0, total);
  for (let i = 0; i < total; i++) order[i] = live[order[i]];
  return { box, right, start, count, order };
}

function boxDistance(box, node, x, y, z) {
  const i = node * 6;
  const dx = Math.max(box[i] - x, 0, x - box[i + 3]);
  const dy = Math.max(box[i + 1] - y, 0, y - box[i + 4]);
  const dz = Math.max(box[i + 2] - z, 0, z - box[i + 5]);
  return dx * dx + dy * dy + dz * dz;
}

const ratio = (value, divisor) => (divisor > 0 ? Math.min(1, Math.max(0, value / divisor)) : 0);

/** 三角形上の最近点。outに頂点B・Cの重みと距離の二乗を書き込む。 */
function closestPoint(p, a, b, c, x, y, z, out) {
  const abx = p[b] - p[a], aby = p[b + 1] - p[a + 1], abz = p[b + 2] - p[a + 2];
  const acx = p[c] - p[a], acy = p[c + 1] - p[a + 1], acz = p[c + 2] - p[a + 2];
  const apx = x - p[a], apy = y - p[a + 1], apz = z - p[a + 2];
  const bpx = x - p[b], bpy = y - p[b + 1], bpz = z - p[b + 2];
  const cpx = x - p[c], cpy = y - p[c + 1], cpz = z - p[c + 2];
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  const va = d3 * d6 - d5 * d4;
  const vb = d5 * d2 - d1 * d6;
  const vc = d1 * d4 - d3 * d2;
  let v = 0;
  let w = 0;
  if (d1 <= 0 && d2 <= 0) {
    // 頂点A
  } else if (d3 >= 0 && d4 <= d3) {
    v = 1;
  } else if (d6 >= 0 && d5 <= d6) {
    w = 1;
  } else if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    v = ratio(d1, d1 - d3);
  } else if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    w = ratio(d2, d2 - d6);
  } else if (va <= 0 && d4 >= d3 && d5 >= d6) {
    w = ratio(d4 - d3, d4 - d3 + (d5 - d6));
    v = 1 - w;
  } else {
    v = ratio(vb, va + vb + vc);
    w = Math.min(1 - v, ratio(vc, va + vb + vc));
  }
  // 頂点上の一致が正確に0になるよう、最も近い頂点を基準に差を取る
  let dx, dy, dz;
  if (v === 1) {
    dx = bpx; dy = bpy; dz = bpz;
  } else if (w === 1) {
    dx = cpx; dy = cpy; dz = cpz;
  } else {
    dx = apx - abx * v - acx * w;
    dy = apy - aby * v - acy * w;
    dz = apz - abz * v - acz * w;
  }
  out[0] = v;
  out[1] = w;
  out[2] = dx * dx + dy * dy + dz * dz;
}

/** 最近点と、ほぼ同距離の候補（継ぎ目・重なり）を集める。 */
function createSearch(group, budget) {
  const tree = buildTree(group);
  const { box, right, start, count, order } = tree;
  const { p, tri } = group;
  const extent = Math.max(...group.min.map(Math.abs), ...group.max.map(Math.abs));
  const epsilon = Math.max(1e-7, extent * 2.4e-7);
  const stack = new Uint32Array(64);
  const stackDistance = new Float64Array(64);
  const out = new Float64Array(3);
  const hits = {
    size: 0,
    best: Infinity,
    overflow: false,
    tri: new Uint32Array(MAX_HITS),
    v: new Float64Array(MAX_HITS),
    w: new Float64Array(MAX_HITS),
    d: new Float64Array(MAX_HITS),
  };
  const put = (slot, t, v, w, d) => {
    hits.tri[slot] = t;
    hits.v[slot] = v;
    hits.w[slot] = w;
    hits.d[slot] = d;
  };
  const add = (t, distance) => {
    if (distance < hits.best) {
      hits.best = distance;
      let size = 0;
      for (let i = 0; i < hits.size; i++) {
        if (hits.d[i] <= distance + epsilon) put(size++, hits.tri[i], hits.v[i], hits.w[i], hits.d[i]);
      }
      hits.size = size;
    }
    if (hits.size < MAX_HITS) {
      put(hits.size++, t, out[0], out[1], distance);
      return;
    }
    hits.overflow = true;
    let worst = 0;
    for (let i = 1; i < MAX_HITS; i++) if (hits.d[i] > hits.d[worst]) worst = i;
    if (distance < hits.d[worst]) put(worst, t, out[0], out[1], distance);
  };

  return (x, y, z) => {
    hits.size = 0;
    hits.best = Infinity;
    hits.overflow = false;
    let limit = Infinity;
    let depth = 0;
    let node = 0;
    for (;;) {
      budget.left -= 1 + count[node];
      if (budget.left < 0) {
        throw new Error('面の重なりが多く、計算量の上限に達しました。対象を絞るか標本数を減らしてください。');
      }
      let descend = false;
      if (count[node]) {
        const end = start[node] + count[node];
        for (let i = start[node]; i < end; i++) {
          const t = order[i];
          closestPoint(p, tri[t * 3] * 3, tri[t * 3 + 1] * 3, tri[t * 3 + 2] * 3, x, y, z, out);
          if (out[2] > limit) continue;
          add(t, Math.sqrt(out[2]));
          limit = (hits.best + epsilon) ** 2;
        }
      } else {
        let near = node + 1;
        let far = right[node];
        let nearDistance = boxDistance(box, near, x, y, z);
        let farDistance = boxDistance(box, far, x, y, z);
        if (farDistance < nearDistance) {
          [near, far] = [far, near];
          [nearDistance, farDistance] = [farDistance, nearDistance];
        }
        if (farDistance <= limit) {
          stack[depth] = far;
          stackDistance[depth++] = farDistance;
        }
        if (nearDistance <= limit) {
          node = near;
          descend = true;
        }
      }
      if (descend) continue;
      do {
        if (!depth) return hits;
        depth--;
      } while (stackDistance[depth] > limit);
      node = stack[depth];
    }
  };
}

/** 頂点、三角形の重心、面積に比例した内部点を決定的に選ぶ。 */
function createSamples(group, limit) {
  const { vertices, live, areas, tri } = group;
  const vertexSamples = Math.min(vertices.length, limit >> 1);
  const centerSamples = Math.min(live.length, (limit - vertexSamples) >> 1);
  const areaSamples = limit - vertexSamples - centerSamples;
  const ids = new Uint32Array(limit * 3);
  const bary = new Float64Array(limit * 3);
  const seen = new Uint8Array(live.length);
  let size = 0;
  let covered = 0;
  const push = (i0, i1, i2, b0, b1, b2) => {
    ids.set([i0, i1, i2], size * 3);
    bary.set([b0, b1, b2], size * 3);
    size++;
  };
  const pushTriangle = (slot, b0, b1, b2) => {
    if (!seen[slot]) {
      seen[slot] = 1;
      covered++;
    }
    const t = live[slot] * 3;
    push(tri[t], tri[t + 1], tri[t + 2], b0, b1, b2);
  };
  for (let i = 0; i < vertexSamples; i++) {
    const v = vertices[Math.floor(((i + 0.5) * vertices.length) / vertexSamples)];
    push(v, v, v, 1, 0, 0);
  }
  for (let i = 0; i < centerSamples; i++) {
    pushTriangle(Math.floor(((i + 0.5) * live.length) / centerSamples), 1 / 3, 1 / 3, 1 / 3);
  }
  let slot = 0;
  let reached = areas[0];
  for (let i = 0; i < areaSamples; i++) {
    const target = ((i + 0.5) / areaSamples) * group.area;
    while (reached < target && slot < live.length - 1) reached += areas[++slot];
    const root = Math.sqrt((0.5 + (i + 1) * 0.7548776662466927) % 1);
    const side = (0.5 + (i + 1) * 0.5698402909980532) % 1;
    pushTriangle(slot, 1 - root, root * (1 - side), root * side);
  }
  return {
    size,
    ids,
    bary,
    vertexCoverage: vertexSamples / vertices.length,
    triangleCoverage: covered / live.length,
  };
}

/** 標本側と最近点側のUV差・ボーン別ウェイト差を求める関数を作る。 */
function createAttributeComparer(source, target, boneCount, textureSize) {
  const values = new Float64Array(boneCount);
  const touched = new Uint32Array(24);
  const ids = new Uint32Array(3);
  const bary = new Float64Array(3);
  let touchedCount = 0;
  const addWeights = (group, vertexIds, amounts, sign) => {
    for (let c = 0; c < 3; c++) {
      if (!(amounts[c] > 0)) continue;
      const v = vertexIds[c];
      if (!group.weighted[v]) return false;
      for (let k = v * 4; k < v * 4 + 4; k++) {
        if (!group.weights[k]) continue;
        values[group.joints[k]] += sign * group.weights[k] * amounts[c];
        touched[touchedCount++] = group.joints[k];
      }
    }
    return true;
  };
  const uvAt = (group, vertexIds, amounts, axis) =>
    group.uv[vertexIds[0] * 2 + axis] * amounts[0] +
    group.uv[vertexIds[1] * 2 + axis] * amounts[1] +
    group.uv[vertexIds[2] * 2 + axis] * amounts[2];

  return (sampleIds, sampleBary, hits) => {
    const u = uvAt(source, sampleIds, sampleBary, 0);
    const v = uvAt(source, sampleIds, sampleBary, 1);
    let bestUv = Infinity, bestWeight = Infinity;
    let maxUv = -Infinity, maxWeight = -Infinity;
    let minWeight = Infinity;
    for (let i = 0; i < hits.size; i++) {
      for (let c = 0; c < 3; c++) ids[c] = target.tri[hits.tri[i] * 3 + c];
      bary[0] = Math.max(0, 1 - hits.v[i] - hits.w[i]);
      bary[1] = hits.v[i];
      bary[2] = hits.w[i];
      let uv = Math.hypot(uvAt(target, ids, bary, 0) - u, uvAt(target, ids, bary, 1) - v) * textureSize;
      if (!Number.isFinite(uv)) uv = Infinity;

      touchedCount = 0;
      const available =
        addWeights(source, sampleIds, sampleBary, 1) && addWeights(target, ids, bary, -1);
      let weight = available ? 0 : Infinity;
      for (let k = 0; available && k < touchedCount; k++) {
        weight = Math.max(weight, Math.abs(values[touched[k]]));
      }
      for (let k = 0; k < touchedCount; k++) values[touched[k]] = 0;

      if (uv < Infinity) maxUv = Math.max(maxUv, uv);
      if (weight < Infinity) maxWeight = Math.max(maxWeight, weight);
      minWeight = Math.min(minWeight, weight);
      // 継ぎ目では同距離の候補が複数あるため、UV、ウェイトの順に最も近いものを採る
      if (uv < bestUv - 1e-6 || (!(uv > bestUv + 1e-6) && weight < bestWeight)) {
        bestUv = uv;
        bestWeight = weight;
      }
    }
    return {
      uv: bestUv < Infinity ? bestUv : null,
      weight: bestWeight < Infinity ? bestWeight : null,
      ambiguous: maxUv - bestUv > 1 || maxWeight - minWeight > 0.01,
    };
  };
}

const percentile95 = (sorted) => sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)];

function createHeat(points, distances) {
  const total = distances.length;
  const order = Uint32Array.from(distances, (_, i) => i);
  order.sort((x, y) => distances[y] - distances[x] || x - y);
  const top = total <= MAX_HEAT ? total : MAX_HEAT / 2;
  const rest = Math.min(total, MAX_HEAT) - top;
  const entry = (i) => [points[i * 3], points[i * 3 + 1], points[i * 3 + 2], distances[i]];
  const heat = [];
  for (let i = 0; i < top; i++) heat.push(entry(order[i]));
  for (let i = 0; i < rest; i++) {
    heat.push(entry(order[top + Math.floor(((i + 0.5) * (total - top)) / rest)]));
  }
  return heat;
}

/** sourceの標本からtargetの面への片方向比較。 */
function compareDirection(source, target, boneCount, settings, budget) {
  const samples = createSamples(source, settings.samples);
  const search = createSearch(target, budget);
  const compare = createAttributeComparer(source, target, boneCount, settings.textureSize);
  const points = new Float64Array(samples.size * 3);
  const distances = new Float64Array(samples.size);
  const uvValues = [];
  let sum = 0, squares = 0, over = 0;
  let ambiguous = 0, truncated = 0;
  let weightSamples = 0;
  let weightMax = null;
  for (let i = 0; i < samples.size; i++) {
    const ids = samples.ids.subarray(i * 3, i * 3 + 3);
    const bary = samples.bary.subarray(i * 3, i * 3 + 3);
    for (let axis = 0; axis < 3; axis++) {
      points[i * 3 + axis] =
        source.p[ids[0] * 3 + axis] * bary[0] +
        source.p[ids[1] * 3 + axis] * bary[1] +
        source.p[ids[2] * 3 + axis] * bary[2];
    }
    const hits = search(points[i * 3], points[i * 3 + 1], points[i * 3 + 2]);
    const distance = hits.best * 1000;
    distances[i] = distance;
    sum += distance;
    squares += distance * distance;
    if (distance > settings.toleranceMm) over++;
    if (hits.overflow) truncated++;
    const attributes = compare(ids, bary, hits);
    if (attributes.ambiguous) ambiguous++;
    if (attributes.uv !== null) uvValues.push(attributes.uv);
    if (attributes.weight !== null) {
      weightSamples++;
      weightMax = Math.max(weightMax ?? 0, attributes.weight);
    }
  }
  const heat = createHeat(points, distances);
  const sorted = distances.slice().sort();
  const uvSorted = Float64Array.from(uvValues).sort();
  return {
    samples: samples.size,
    maxMm: heat[0][3],
    p95Mm: percentile95(sorted),
    meanMm: sum / samples.size,
    rmsMm: Math.sqrt(squares / samples.size),
    over,
    overRatio: over / samples.size,
    worst: heat[0].slice(),
    heat,
    uvP95Px: uvSorted.length ? percentile95(uvSorted) : null,
    uvMaxPx: uvSorted.length ? uvSorted[uvSorted.length - 1] : null,
    uvSamples: uvSorted.length,
    weightMax,
    weightSamples,
    ambiguousSamples: ambiguous,
    truncatedSamples: truncated,
    vertexCoverage: samples.vertexCoverage,
    triangleCoverage: samples.triangleCoverage,
  };
}

function directionWarnings(name, result, warnings) {
  if (result.vertexCoverage < 1 || result.triangleCoverage < 1) {
    warnings.add(
      `${name}：標本が触れた割合は頂点 ${percent(result.vertexCoverage)}%、` +
        `三角形 ${percent(result.triangleCoverage)}% です。小さな差を見落とす可能性があります。`,
    );
  }
  const availability = (count, label) => {
    if (!count) warnings.add(`${name}：${label}を比較できる標本がありません。`);
    else if (count < result.samples) {
      warnings.add(`${name}：${label}を比較できた標本は ${percent(count / result.samples)}% です。`);
    }
  };
  availability(result.uvSamples, 'UV');
  availability(result.weightSamples, 'ウェイト');
  if (result.ambiguousSamples) {
    warnings.add(
      `${name}：継ぎ目または重なりで対応先が複数ある標本が ${result.ambiguousSamples} 件あり、` +
        '差が最小の候補を採用しました。',
    );
  }
  if (result.truncatedSamples) {
    warnings.add(`${name}：同距離の面が多い標本 ${result.truncatedSamples} 件で、候補を一部省略しました。`);
  }
}

function directionRows(name, result) {
  return [
    ['最大距離', result.maxMm, 'mm'],
    ['95%点の距離', result.p95Mm, 'mm'],
    ['平均距離', result.meanMm, 'mm'],
    ['二乗平均距離', result.rmsMm, 'mm'],
    ['許容差を超えた標本', result.overRatio * 100, '%'],
    ['UV差の95%点', result.uvP95Px, 'px'],
    ['UV差の最大', result.uvMaxPx, 'px'],
    ['ウェイト差の最大', result.weightMax === null ? null : result.weightMax * 100, '%'],
  ].map(([label, value, unit]) => ({ label: `${name} ${label}`, value: round(value), unit }));
}

/**
 * 試作Aと基準Bの面を双方向に比較する。差分は全て「A − B」。
 *
 * @typedef {object} SurfaceMesh
 * @property {number} id
 * @property {string} name
 * @property {Float32Array} p 頂点座標XYZ（メートル）
 * @property {Uint32Array} index 三角形の頂点番号
 * @property {Float32Array|null} uv 頂点ごとのUV
 * @property {{names:string[], joints:Uint32Array, weights:Float32Array}} [skin] 1頂点4本のウェイト
 *
 * @typedef {object} DirectionResult
 * @property {number} samples 標本数
 * @property {number} maxMm 標本内の最大距離
 * @property {number} p95Mm
 * @property {number} meanMm 標本の単純平均（面積平均ではない）
 * @property {number} rmsMm
 * @property {number} over 許容差を超えた標本数
 * @property {number} overRatio 同じ割合（0〜1）
 * @property {number[]} worst 最大距離の標本 [x, y, z, 距離mm]
 * @property {number[][]} heat 最大2000件の [x, y, z, 距離mm]。先頭はworstと同じ
 * @property {number|null} uvP95Px
 * @property {number|null} uvMaxPx
 * @property {number} uvSamples UVを比較できた標本数
 * @property {number|null} weightMax ボーン別ウェイト差の最大（0〜1）
 * @property {number} weightSamples ウェイトを比較できた標本数
 * @property {number} ambiguousSamples 継ぎ目・重なりで属性の対応が曖昧な標本数
 * @property {number} truncatedSamples 同距離の候補を省略した標本数
 * @property {number} vertexCoverage 標本にした頂点の割合（0〜1）
 * @property {number} triangleCoverage 内部を標本にした三角形の割合（0〜1）
 *
 * @param {SurfaceMesh[]} a 試作
 * @param {SurfaceMesh[]} b 基準
 * @param {{samples?:number, toleranceMm?:number, textureSize?:number}} [options]
 * @returns {{before:DirectionResult, after:DirectionResult, volumeDeltaMl:number|null,
 *   areaDeltaMm2:number, boundsDeltaMm:number[], rows:{label:string,value:number|null,unit:string}[],
 *   warnings:string[]}} beforeはB→A、afterはA→B。boundsDeltaMmはXYZ寸法の差
 * @throws {Error} 入力が不正、または処理量の上限を超えた場合
 */
export function surface(a, b, options = {}) {
  const requested = numberOption(options?.samples, 24000, (n) => n > 0, '標本数は正の数で指定してください。');
  const settings = {
    samples: Math.min(MAX_SAMPLES, Math.max(MIN_SAMPLES, Math.floor(requested))),
    toleranceMm: numberOption(options?.toleranceMm, 0.2, (n) => n >= 0, '許容差は0以上で指定してください。'),
    textureSize: numberOption(
      options?.textureSize,
      4096,
      (n) => n > 0 && n <= 65536,
      'テクスチャの大きさは65536以下の正の数で指定してください。',
    ),
  };
  const warnings = new Set(['距離は標本による近似で、厳密なハウスドルフ距離ではありません。']);
  if (requested > MAX_SAMPLES) warnings.add(`標本数を片方向 ${MAX_SAMPLES} 件に制限しました。`);

  const bones = new Map();
  const trial = collect(a, '試作', bones, warnings);
  const baseline = collect(b, '基準', bones, warnings);
  const trialVolume = closedVolume(trial, warnings);
  const baselineVolume = closedVolume(baseline, warnings);
  const comparable = trialVolume !== null && baselineVolume !== null;
  const volumeDeltaMl = comparable ? (trialVolume - baselineVolume) * 1e6 : null;
  if (comparable) warnings.add('体積の算出では面の自己交差を検査していません。');
  const areaDeltaMm2 = (trial.area - baseline.area) * 1e6;
  const boundsDeltaMm = [0, 1, 2].map(
    (i) => (trial.max[i] - trial.min[i] - (baseline.max[i] - baseline.min[i])) * 1000,
  );

  const budget = { left: MAX_STEPS };
  const before = compareDirection(baseline, trial, bones.size, settings, budget);
  const after = compareDirection(trial, baseline, bones.size, settings, budget);
  directionWarnings('基準→試作', before, warnings);
  directionWarnings('試作→基準', after, warnings);

  const rows = [
    ...directionRows('基準→試作', before),
    ...directionRows('試作→基準', after),
    { label: '体積の差', value: round(volumeDeltaMl), unit: 'mL' },
    { label: '表面積の差', value: round(areaDeltaMm2), unit: 'mm²' },
    ...['X', 'Y', 'Z'].map((axis, i) => ({
      label: `${axis}寸法の差`,
      value: round(boundsDeltaMm[i]),
      unit: 'mm',
    })),
  ];
  return { before, after, volumeDeltaMl, areaDeltaMm2, boundsDeltaMm, rows, warnings: [...warnings] };
}
