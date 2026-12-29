// VRMの突き抜けを数える計算。骨の行列を受け取り、点を動かして、部品どうしの重なりと見え方を数だけ返す。
// 座標はモデルの元の寸法(m)。どの数も、立ち姿ですでに重なっている・見えている点は除く。

const MIN_FACING = 0.6;
const LEAF = 6;

/** 三角形の箱の木。骨が動いたら refit() で箱だけを直す。 */
export class Tree {
  constructor(triangles, points) {
    this.t = triangles;
    this.p = points;
    const count = triangles.length / 3;
    this.order = Uint32Array.from({ length: count }, (_, i) => i);
    const centers = new Float32Array(count * 3);
    for (let i = 0; i < count; i += 1) {
      for (let axis = 0; axis < 3; axis += 1) {
        centers[i * 3 + axis] = points[triangles[i * 3] * 3 + axis] + points[triangles[i * 3 + 1] * 3 + axis] + points[triangles[i * 3 + 2] * 3 + axis];
      }
    }
    const nodes = [];
    const make = (start, end) => {
      const node = nodes.push([start, end, -1]) - 1;
      if (end - start <= LEAF) return node;
      const low = [Infinity, Infinity, Infinity];
      const high = [-Infinity, -Infinity, -Infinity];
      for (let i = start; i < end; i += 1) {
        for (let axis = 0; axis < 3; axis += 1) {
          const value = centers[this.order[i] * 3 + axis];
          if (value < low[axis]) low[axis] = value;
          if (value > high[axis]) high[axis] = value;
        }
      }
      const size = high.map((value, axis) => value - low[axis]);
      const axis = size.indexOf(Math.max(...size));
      const middle = (start + end) >> 1;
      this.select(centers, axis, start, end - 1, middle);
      make(start, middle);
      nodes[node][2] = make(middle, end);
      return node;
    };
    if (count) make(0, count);
    this.start = Uint32Array.from(nodes, (node) => node[0]);
    this.end = Uint32Array.from(nodes, (node) => node[1]);
    this.right = Int32Array.from(nodes, (node) => node[2]);
    this.box = new Float32Array(nodes.length * 6);
    this.stack = new Int32Array(128);
    this.found = 0;
    this.stale = true;
  }

  select(centers, axis, left, right, target) {
    const { order } = this;
    while (right > left) {
      const pivot = centers[order[(left + right) >> 1] * 3 + axis];
      let i = left;
      let j = right;
      while (i <= j) {
        while (centers[order[i] * 3 + axis] < pivot) i += 1;
        while (centers[order[j] * 3 + axis] > pivot) j -= 1;
        if (i <= j) {
          [order[i], order[j]] = [order[j], order[i]];
          i += 1;
          j -= 1;
        }
      }
      if (target <= j) right = j;
      else if (target >= i) left = i;
      else return;
    }
  }

  /** 点が動いたことを知らせる。箱は、次に木をたどるときに直す。 */
  moved() {
    this.stale = true;
  }

  refit() {
    if (!this.stale) return;
    this.stale = false;
    const { box, t, p, order, start, end, right } = this;
    for (let node = start.length - 1; node >= 0; node -= 1) {
      const at = node * 6;
      if (right[node] < 0) {
        let [ax, ay, az, bx, by, bz] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
        for (let i = start[node]; i < end[node]; i += 1) {
          for (let c = order[i] * 3, last = c + 3; c < last; c += 1) {
            const v = t[c] * 3;
            if (p[v] < ax) ax = p[v];
            if (p[v] > bx) bx = p[v];
            if (p[v + 1] < ay) ay = p[v + 1];
            if (p[v + 1] > by) by = p[v + 1];
            if (p[v + 2] < az) az = p[v + 2];
            if (p[v + 2] > bz) bz = p[v + 2];
          }
        }
        box[at] = ax; box[at + 1] = ay; box[at + 2] = az; box[at + 3] = bx; box[at + 4] = by; box[at + 5] = bz;
      } else {
        const l = (node + 1) * 6;
        const r = right[node] * 6;
        for (let k = 0; k < 3; k += 1) {
          box[at + k] = Math.min(box[l + k], box[r + k]);
          box[at + k + 3] = Math.max(box[l + k + 3], box[r + k + 3]);
        }
      }
    }
  }

  // 点から向き d へ伸ばした線が、near より先で三角形に当たるか。far までの線分にも使う。
  hits(x, y, z, dx, dy, dz, near, far = Infinity) {
    this.refit();
    const { box, t, p, order, start, end, right, stack } = this;
    if (!start.length) return false;
    const ix = 1 / (Math.abs(dx) < 1e-12 ? 1e-12 : dx);
    const iy = 1 / (Math.abs(dy) < 1e-12 ? 1e-12 : dy);
    const iz = 1 / (Math.abs(dz) < 1e-12 ? 1e-12 : dz);
    let top = 1;
    stack[0] = 0;
    while (top) {
      const node = stack[--top];
      const at = node * 6;
      const x1 = (box[at] - x) * ix; const x2 = (box[at + 3] - x) * ix;
      const y1 = (box[at + 1] - y) * iy; const y2 = (box[at + 4] - y) * iy;
      const z1 = (box[at + 2] - z) * iz; const z2 = (box[at + 5] - z) * iz;
      const enter = Math.max(near, Math.min(x1, x2), Math.min(y1, y2), Math.min(z1, z2));
      const leave = Math.min(far, Math.max(x1, x2), Math.max(y1, y2), Math.max(z1, z2));
      if (enter > leave) continue;
      if (right[node] >= 0) {
        stack[top++] = right[node];
        stack[top++] = node + 1;
        continue;
      }
      for (let i = start[node]; i < end[node]; i += 1) {
        const c = order[i] * 3;
        const a = t[c] * 3; const b = t[c + 1] * 3; const e = t[c + 2] * 3;
        const ux = p[b] - p[a]; const uy = p[b + 1] - p[a + 1]; const uz = p[b + 2] - p[a + 2];
        const vx = p[e] - p[a]; const vy = p[e + 1] - p[a + 1]; const vz = p[e + 2] - p[a + 2];
        const px = dy * vz - dz * vy; const py = dz * vx - dx * vz; const pz = dx * vy - dy * vx;
        const det = ux * px + uy * py + uz * pz;
        if (Math.abs(det) < 1e-16) continue;
        const sx = x - p[a]; const sy = y - p[a + 1]; const sz = z - p[a + 2];
        const u = (sx * px + sy * py + sz * pz) / det;
        if (u < 0 || u > 1) continue;
        const qx = sy * uz - sz * uy; const qy = sz * ux - sx * uz; const qz = sx * uy - sy * ux;
        const v = (dx * qx + dy * qy + dz * qz) / det;
        if (v < 0 || u + v > 1) continue;
        const distance = (vx * qx + vy * qy + vz * qz) / det;
        if (distance > near && distance < far) {
          this.found = c;
          return true;
        }
      }
    }
    return false;
  }

  // 1つの三角形だけを、hits と同じ式で確かめる。
  hitsOne(c, x, y, z, dx, dy, dz, near) {
    const { t, p } = this;
    const a = t[c] * 3; const b = t[c + 1] * 3; const e = t[c + 2] * 3;
    const ux = p[b] - p[a]; const uy = p[b + 1] - p[a + 1]; const uz = p[b + 2] - p[a + 2];
    const vx = p[e] - p[a]; const vy = p[e + 1] - p[a + 1]; const vz = p[e + 2] - p[a + 2];
    const px = dy * vz - dz * vy; const py = dz * vx - dx * vz; const pz = dx * vy - dy * vx;
    const det = ux * px + uy * py + uz * pz;
    if (Math.abs(det) < 1e-16) return false;
    const sx = x - p[a]; const sy = y - p[a + 1]; const sz = z - p[a + 2];
    const u = (sx * px + sy * py + sz * pz) / det;
    if (u < 0 || u > 1) return false;
    const qx = sy * uz - sz * uy; const qy = sz * ux - sx * uz; const qz = sx * uy - sy * ux;
    const v = (dx * qx + dy * qy + dz * qz) / det;
    return v >= 0 && u + v <= 1 && (vx * qx + vy * qy + vz * qz) / det > near;
  }

  /** いちばん近い面までの、向き付きの距離。[距離, 面の表側へ出た長さ] を返す。range より遠ければ null。 */
  nearest(x, y, z, range) {
    this.refit();
    const { box, t, p, order, start, end, right, stack } = this;
    if (!start.length) return null;
    let best = range * range;
    let side = 0;
    let found = false;
    const gap = (at) => {
      const ax = Math.max(box[at] - x, 0, x - box[at + 3]);
      const ay = Math.max(box[at + 1] - y, 0, y - box[at + 4]);
      const az = Math.max(box[at + 2] - z, 0, z - box[at + 5]);
      return ax * ax + ay * ay + az * az;
    };
    let top = 1;
    stack[0] = 0;
    while (top) {
      const node = stack[--top];
      if (gap(node * 6) >= best) continue;
      if (right[node] >= 0) {
        const l = node + 1;
        const r = right[node];
        const leftFirst = gap(l * 6) < gap(r * 6);
        stack[top++] = leftFirst ? r : l;
        stack[top++] = leftFirst ? l : r;
        continue;
      }
      for (let i = start[node]; i < end[node]; i += 1) {
        const c = order[i] * 3;
        const a = t[c] * 3; const b = t[c + 1] * 3; const e = t[c + 2] * 3;
        const ux = p[b] - p[a]; const uy = p[b + 1] - p[a + 1]; const uz = p[b + 2] - p[a + 2];
        const vx = p[e] - p[a]; const vy = p[e + 1] - p[a + 1]; const vz = p[e + 2] - p[a + 2];
        const wx = x - p[a]; const wy = y - p[a + 1]; const wz = z - p[a + 2];
        const [s, r] = closest(ux, uy, uz, vx, vy, vz, wx, wy, wz);
        const ox = wx - ux * s - vx * r; const oy = wy - uy * s - vy * r; const oz = wz - uz * s - vz * r;
        const distance = ox * ox + oy * oy + oz * oz;
        if (distance >= best) continue;
        const nx = uy * vz - uz * vy; const ny = uz * vx - ux * vz; const nz = ux * vy - uy * vx;
        const size = Math.hypot(nx, ny, nz);
        if (!size) continue;
        best = distance;
        side = (ox * nx + oy * ny + oz * nz) / size;
        found = true;
      }
    }
    return found ? [Math.sqrt(best), side] : null;
  }
}

const RESULT = [0, 0];
// 三角形の上でいちばん近い点を、2辺の割合で返す。u・v は2辺、w は角から点への向き。
function closest(ux, uy, uz, vx, vy, vz, wx, wy, wz) {
  const put = (a, b) => { RESULT[0] = a; RESULT[1] = b; return RESULT; };
  const d1 = ux * wx + uy * wy + uz * wz;
  const d2 = vx * wx + vy * wy + vz * wz;
  if (d1 <= 0 && d2 <= 0) return put(0, 0);
  const uu = ux * ux + uy * uy + uz * uz;
  const uv = ux * vx + uy * vy + uz * vz;
  const vv = vx * vx + vy * vy + vz * vz;
  const d3 = d1 - uu; const d4 = d2 - uv;
  if (d3 >= 0 && d4 <= d3) return put(1, 0);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return put(d1 / (d1 - d3 || 1), 0);
  const d5 = d1 - uv; const d6 = d2 - vv;
  if (d6 >= 0 && d5 <= d6) return put(0, 1);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return put(0, d2 / (d2 - d6 || 1));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + d5 - d6 || 1);
    return put(1 - w, w);
  }
  const sum = va + vb + vc || 1;
  return put(vb / sum, vc / sum);
}

/** 骨の行列(3行4列を縦に並べた12個ずつ)で点を動かす。 */
export function skin(model, palette, out) {
  const { p, joints, weights, used } = model;
  let sum = 0;
  for (let n = 0; n < used.length; n += 1) {
    const i = used[n];
    const x = p[i * 3]; const y = p[i * 3 + 1]; const z = p[i * 3 + 2];
    let [ox, oy, oz] = [0, 0, 0];
    for (let c = i * 4, last = c + 4; c < last; c += 1) {
      const w = weights[c];
      if (!w) continue;
      const m = joints[c] * 12;
      ox += w * (palette[m] * x + palette[m + 3] * y + palette[m + 6] * z + palette[m + 9]);
      oy += w * (palette[m + 1] * x + palette[m + 4] * y + palette[m + 7] * z + palette[m + 10]);
      oz += w * (palette[m + 2] * x + palette[m + 5] * y + palette[m + 8] * z + palette[m + 11]);
    }
    out[i * 3] = ox; out[i * 3 + 1] = oy; out[i * 3 + 2] = oz;
    sum += ox + oy + oz;
  }
  // 数でない値は、どの面とも重ならないことになり、合格に見えてしまう。
  if (!Number.isFinite(sum)) throw new Error('点の位置が数でない値になりました。骨の割り当てか、揺れの設定を確かめてください。');
}

// 立ち姿で、体の軸から見て外を向いている面だけを残す。布の裏側の面を相手にしないため。
export function outerFaces(triangles, p, axis) {
  const kept = [];
  for (let i = 0; i < triangles.length; i += 3) {
    const [a, b, c] = [triangles[i] * 3, triangles[i + 1] * 3, triangles[i + 2] * 3];
    const [uy, uz, ux] = [p[b + 1] - p[a + 1], p[b + 2] - p[a + 2], p[b] - p[a]];
    const [vy, vz, vx] = [p[c + 1] - p[a + 1], p[c + 2] - p[a + 2], p[c] - p[a]];
    const mx = (p[a] + p[b] + p[c]) / 3 - axis[0];
    const mz = (p[a + 2] + p[b + 2] + p[c + 2]) / 3 - axis[1];
    if ((uy * vz - uz * vy) * mx + (ux * vy - uy * vx) * mz > 0) kept.push(triangles[i], triangles[i + 1], triangles[i + 2]);
  }
  return Uint32Array.from(kept);
}

export function edgesOf(triangles) {
  const seen = new Set();
  for (let i = 0; i < triangles.length; i += 3) {
    for (let k = 0; k < 3; k += 1) {
      const a = triangles[i + k];
      const b = triangles[i + ((k + 1) % 3)];
      seen.add(a < b ? a * 0x4000000 + b : b * 0x4000000 + a);
    }
  }
  const edges = new Uint32Array(seen.size * 2);
  let at = 0;
  for (const key of seen) {
    edges[at++] = Math.floor(key / 0x4000000);
    edges[at++] = key % 0x4000000;
  }
  return edges;
}

/** model: {p, joints, weights}、checks: 部品の点と面を番号で持つ調べ方、rest: 立ち姿の骨の行列。 */
export class Clipping {
  constructor({ model, checks, rest, axis }) {
    const count = model.p.length / 3;
    const mask = new Uint8Array(count);
    for (const check of checks) {
      for (const key of ['points', 'triangles', 'otherTriangles']) check[key]?.forEach((index) => { mask[index] = 1; });
    }
    this.model = { ...model, used: Uint32Array.from(mask.keys()).filter((i) => mask[i]) };
    this.points = new Float32Array(count * 3);
    skin(this.model, rest, this.points);
    const trees = new Map();
    const tree = (triangles) => {
      if (!trees.has(triangles)) trees.set(triangles, new Tree(triangles, this.points));
      return trees.get(triangles);
    };
    this.checks = checks.map((check) => {
      let { otherTriangles: surface } = check;
      if (check.type !== 'hidden' && check.outer) {
        surface = outerFaces(surface, this.points, axis);
        if (!surface.length) throw new Error(`「${check.name}」：相手の布に、外を向いた面がありません。裏地のように内側を向いた布なら、"type": "inside", "outer": false にしてください。`);
      }
      const own = { ...check, tree: tree(surface) };
      if (check.type === 'cross') {
        own.ownTree = tree(check.triangles);
        own.edges = edgesOf(check.triangles);
        own.otherEdges = edgesOf(surface);
      }
      if (check.type === 'hidden') {
        const pitch = (check.pitch * Math.PI) / 180;
        own.directions = check.eyes.map((yaw) => {
          const angle = (yaw * Math.PI) / 180;
          // 0.x は正面が -Z なので、目の位置も反対側へ置く。
          return [Math.sin(angle) * Math.cos(pitch) * check.front, Math.sin(pitch), Math.cos(angle) * Math.cos(pitch) * check.front];
        });
      }
      own.rest = this.flags(own, null);
      const marks = check.type === 'cross' ? [own.rest.edges, own.rest.otherEdges] : [own.rest];
      own.total = marks.reduce((sum, item) => sum + item.length, 0);
      own.excluded = marks.reduce((sum, item) => sum + item.reduce((count, value) => count + value, 0), 0);
      if (own.excluded === own.total) throw new Error(`「${check.name}」：立ち姿ですべて突き抜けているか、見えているため、調べる点が残っていません。`);
      // 各コマと同じ数え方(除いた点を飛ばす)で、立ち姿の近さを測る。
      own.near = check.type === 'outside' || check.type === 'inside' ? this.flags(own, own.rest).near : null;
      return own;
    });
    this.trees = [...trees.values()];
  }

  /** 調べ方ごとの、調べる数・立ち姿で除いた数・立ち姿で布の近くにある点の数。 */
  get info() {
    return this.checks.map(({ total, excluded, near }) => ({ total, excluded, near }));
  }

  frame(palette) {
    skin(this.model, palette, this.points);
    this.trees.forEach((tree) => tree.moved());
    return this.checks.map((check) => this.flags(check, check.rest));
  }

  // rest が null なら、立ち姿で当てはまる点の印を返す。あれば、それを除いて数える。
  flags(check, rest) {
    if (check.type === 'hidden') return this.visible(check, rest);
    if (check.type === 'cross') return this.crossing(check, rest);
    return this.beyond(check, rest, check.type === 'outside' ? 1 : -1);
  }

  beyond(check, rest, sign) {
    const { points: ids, tree } = check;
    const p = this.points;
    const range = check.rangeMm / 1000;
    const least = Math.max(1e-7, check.minMm / 1000);
    const marks = rest ? null : new Uint8Array(ids.length);
    const out = { points: 0, mm: 0, at: null, near: 0 };
    for (let n = 0; n < ids.length; n += 1) {
      if (rest?.[n]) continue;
      const i = ids[n] * 3;
      const near = tree.nearest(p[i], p[i + 1], p[i + 2], range);
      if (!near) continue;
      out.near += 1;
      const depth = near[1] * sign;
      if (depth < least || depth < MIN_FACING * near[0]) continue;
      if (marks) marks[n] = 1;
      out.points += 1;
      if (depth * 1000 > out.mm) {
        out.mm = depth * 1000;
        out.at = [p[i], p[i + 1], p[i + 2]];
      }
    }
    return marks ?? out;
  }

  crossing(check, rest) {
    const p = this.points;
    const count = (edges, tree, marks, mine) => {
      let total = 0;
      for (let n = 0; n < edges.length / 2; n += 1) {
        if (marks?.[n]) continue;
        const a = edges[n * 2] * 3;
        const b = edges[n * 2 + 1] * 3;
        if (!tree.hits(p[a], p[a + 1], p[a + 2], p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2], 1e-6, 1 - 1e-6)) continue;
        if (mine) mine[n] = 1;
        total += 1;
      }
      return total;
    };
    if (!rest) {
      const marks = {
        edges: new Uint8Array(check.edges.length / 2), otherEdges: new Uint8Array(check.otherEdges.length / 2),
      };
      count(check.edges, check.tree, null, marks.edges);
      count(check.otherEdges, check.ownTree, null, marks.otherEdges);
      marks.behind = this.beyond(check, null, -1);
      return marks;
    }
    const total = count(check.edges, check.tree, rest.edges) + count(check.otherEdges, check.ownTree, rest.otherEdges);
    const depth = total ? this.beyond(check, rest.behind, -1) : { mm: 0, at: null };
    return { points: total, mm: depth.mm, at: depth.at };
  }

  visible(check, rest) {
    const { points: ids, tree, directions } = check;
    // 前のコマで隠していた三角形を、先に試す。たいていは同じ三角形が隠し続ける。
    check.cover ??= new Int32Array(ids.length * directions.length).fill(-1);
    const { cover } = check;
    const p = this.points;
    const marks = rest ? null : new Uint8Array(ids.length * directions.length);
    const out = { points: 0, mm: 0, at: null, byEye: directions.map(() => 0) };
    directions.forEach(([dx, dy, dz], eye) => {
      for (let n = 0; n < ids.length; n += 1) {
        const mark = eye * ids.length + n;
        if (rest?.[mark]) continue;
        const i = ids[n] * 3;
        if (cover[mark] >= 0 && tree.hitsOne(cover[mark], p[i], p[i + 1], p[i + 2], dx, dy, dz, 0.0012)) continue;
        if (tree.hits(p[i], p[i + 1], p[i + 2], dx, dy, dz, 0.0012)) {
          cover[mark] = tree.found;
          continue;
        }
        if (marks) marks[mark] = 1;
        out.points += 1;
        out.byEye[eye] += 1;
        out.at ??= [p[i], p[i + 1], p[i + 2]];
      }
    });
    return marks ?? out;
  }
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  let clipping = null;
  self.onmessage = ({ data }) => {
    try {
      if (data.setup) {
        clipping = new Clipping(data.setup);
        self.postMessage({ id: data.id, ready: true, checks: clipping.info });
      } else self.postMessage({ id: data.id, checks: clipping.frame(data.palette) });
    } catch (error) {
      self.postMessage({ id: data.id, error: error.message });
    }
  };
}
