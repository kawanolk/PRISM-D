'use strict';

/*
 * 線画と頂点の検査用 Worker。
 * 入力は kind:'lines' または kind:'vertices'。失敗時は {error} を返す。
 * 検出結果はすべて目視確認のための候補であり、合否判定ではない。
 */

const MAX_IMAGE_SIDE = 1024;
const MAX_HITS = 100;
const MIN_SPECK = 5;
const MAX_JUMP = 3;
const MAX_STROKE = 12;
const MAX_SUPPORT = 24;
const MIN_SUPPORT = 6;
const MIN_COMPARE_SAMPLES = 8;
const GAP_WORK_LIMIT = 80e6;
const MAX_VERTICES = 3000000;
const MAX_INDICES = 30000000;
const SEARCH_TIME_LIMIT_MS = 60000;
const LEAF_SIZE = 16;

const COLORS = {
  gap: [255, 0, 0],
  double: [0, 210, 255],
  turn: [255, 140, 0],
  deviation: [230, 0, 230]
};

self.onmessage = (event) => {
  try {
    const message = event.data;
    if (!message || typeof message !== 'object') {
      throw new Error('入力がありません。');
    }
    if (message.kind === 'lines') {
      const result = inspectLines(message);
      self.postMessage(result, [result.pixels.buffer]);
    } else if (message.kind === 'vertices') {
      self.postMessage(inspectVertices(message));
    } else {
      throw new Error('検査の種類が正しくありません。');
    }
  } catch (error) {
    const text = error && error.message ? error.message : String(error);
    self.postMessage({ error: text });
  }
};

function readNumber(value, min, max, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${label}は${min}〜${max}の数値で指定してください。`);
  }
  return value;
}

/* ---------- 線の検査 ---------- */

function inspectLines(message) {
  const { a, b } = message;
  checkImage(a, '画像A');
  const threshold = readNumber(message.threshold, 1, 255, 'しきい値');
  const gap = Math.round(readNumber(message.gap, 1, 24, '途切れの最大幅'));
  const spacing = Math.round(readNumber(message.spacing, 1, 40, '二重線の間隔'));
  const radius = Math.round(readNumber(message.radius, 2, 24, '曲率の測定幅'));
  const roi = clipRoi(message.roi, a.width, a.height);
  const notes = ['検出結果は候補です。必ず目視で確認してください。'];

  const mask = buildMask(a, roi, threshold);
  const profiles = buildProfiles(mask, roi.w, roi.h);
  const contour = analyzeContours(profiles, radius);
  const gapResult = findGaps(mask, roi.w, roi.h, gap);
  const doubleResult = findDoubles(mask, roi.w, roi.h, spacing);

  if (contour.samples === 0) {
    notes.push('範囲内に輪郭線が見つかりません。しきい値と範囲を確認してください。');
  } else if (contour.measured === 0) {
    notes.push('連続した輪郭が短く、角度と凹凸を測定できません。値の0は未測定です。');
  }
  if (gapResult.truncated) {
    notes.push('暗い画素が多いため、途切れの検査を途中で打ち切りました。');
  }

  let comparison = null;
  if (b) {
    checkImage(b, '画像B');
    if (b.width !== a.width || b.height !== a.height) {
      notes.push('画像AとBの寸法が異なるため、輪郭の距離は比較していません。');
    } else {
      const other = buildProfiles(buildMask(b, roi, threshold), roi.w, roi.h);
      comparison = compareProfiles(profiles, other);
      if (comparison.mean === null) {
        notes.push('対応する輪郭が不足しているため、AとBの距離を算出できません。');
      }
    }
  }

  const pixels = new Uint8ClampedArray(a.data);
  const paint = createPainter(pixels, a.width, a.height, roi);
  if (comparison && comparison.mean !== null) {
    for (const [x0, y0, x1, y1] of comparison.links) {
      drawLine(paint, x0, y0, x1, y1, COLORS.deviation, 0.5);
    }
  }
  drawMap(paint, doubleResult.map, roi.w, roi.h, COLORS.double, 0);
  drawMap(paint, gapResult.map, roi.w, roi.h, COLORS.gap, 1);
  for (const hit of contour.turns) {
    drawRing(paint, hit.x, hit.y, 5, COLORS.turn);
  }

  const groups = [gapResult.hits, contour.turns, doubleResult.hits];
  const total = groups.reduce((sum, group) => sum + group.length, 0);
  if (total > MAX_HITS) {
    notes.push(`候補${total}件のうち${MAX_HITS}件を一覧に表示します。`);
  }
  notes.push('赤=途切れ、水色=二重線、橙=急な折れ、紫=AとBの輪郭差。');

  return {
    pixels,
    metrics: {
      turns: contour.turns.length,
      maxTurn: contour.maxTurn,
      roughness: contour.roughness,
      gaps: gapResult.hits.length,
      doubles: doubleResult.hits.length,
      samples: contour.samples,
      meanDistance: comparison ? comparison.mean : null,
      maxDistance: comparison ? comparison.max : null
    },
    hits: interleaveHits(groups, roi),
    warning: notes.join(' ')
  };
}

function checkImage(image, label) {
  if (!image || !Number.isInteger(image.width) || !Number.isInteger(image.height)) {
    throw new Error(`${label}が正しくありません。`);
  }
  const { width, height, data } = image;
  if (width < 1 || height < 1 || width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE) {
    throw new Error(`${label}は縦横${MAX_IMAGE_SIDE}px以内にしてください。`);
  }
  if (!(data instanceof Uint8ClampedArray) || data.length !== width * height * 4) {
    throw new Error(`${label}の画素データが正しくありません。`);
  }
}

function clipRoi(roi, width, height) {
  if (!Array.isArray(roi) || roi.length !== 4 || !roi.every(Number.isInteger)) {
    throw new Error('検査範囲は4つの整数で指定してください。');
  }
  const x = Math.max(0, roi[0]);
  const y = Math.max(0, roi[1]);
  const w = Math.min(width, roi[0] + roi[2]) - x;
  const h = Math.min(height, roi[1] + roi[3]) - y;
  if (w < 4 || h < 4) {
    throw new Error('検査範囲が小さすぎるか、画像の外にあります。');
  }
  return { x, y, w, h };
}

/* 線を1、背景を0にし、孤立した小さな点を除く。 */
function buildMask(image, roi, threshold) {
  const { data, width } = image;
  const { w, h } = roi;
  const mask = new Uint8Array(w * h);
  const limit = 255 - threshold;
  for (let y = 0; y < h; y++) {
    let source = ((y + roi.y) * width + roi.x) * 4;
    for (let x = 0; x < w; x++, source += 4) {
      const luma =
        0.2126 * data[source] + 0.7152 * data[source + 1] + 0.0722 * data[source + 2];
      const alpha = data[source + 3] / 255;
      if (luma * alpha + 255 * (1 - alpha) <= limit + 1e-6) {
        mask[y * w + x] = 1;
      }
    }
  }
  forEachComponent(mask, w, h, (queue, count) => {
    if (count < MIN_SPECK) {
      for (let i = 0; i < count; i++) mask[queue[i]] = 0;
    }
  });
  return mask;
}

/* 8近傍の連結成分を順に渡す。queue は次の呼び出しで再利用される。 */
function forEachComponent(map, w, h, callback) {
  const seen = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  for (let start = 0; start < map.length; start++) {
    if (!map[start] || seen[start]) continue;
    let count = 1;
    queue[0] = start;
    seen[start] = 1;
    for (let head = 0; head < count; head++) {
      const x = queue[head] % w;
      const y = (queue[head] - x) / w;
      for (let ny = Math.max(0, y - 1); ny <= Math.min(h - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(w - 1, x + 1); nx++) {
          const next = ny * w + nx;
          if (map[next] && !seen[next]) {
            seen[next] = 1;
            queue[count++] = next;
          }
        }
      }
    }
    callback(queue, count);
  }
}

/* 左右上下それぞれの最も外側の線。範囲の端に接する点は切断とみなして除く。 */
function buildProfiles(mask, w, h) {
  const left = new Float64Array(h).fill(NaN);
  const right = new Float64Array(h).fill(NaN);
  const top = new Float64Array(w).fill(NaN);
  const bottom = new Float64Array(w).fill(NaN);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      if (Number.isNaN(left[y])) left[y] = x;
      right[y] = x;
      if (Number.isNaN(top[x])) top[x] = y;
      bottom[x] = y;
    }
  }
  const make = (values, horizontal, edge) => {
    for (let i = 0; i < values.length; i++) {
      if (values[i] === edge) values[i] = NaN;
    }
    return { values, horizontal, segments: splitSegments(values) };
  };
  return [
    make(left, false, 0),
    make(right, false, w - 1),
    make(top, true, 0),
    make(bottom, true, h - 1)
  ];
}

/* 欠落や段差で輪郭を区切り、別の線への飛び移りを折れと誤認しないようにする。 */
function splitSegments(values) {
  const segments = [];
  let start = -1;
  for (let i = 0; i <= values.length; i++) {
    const valid = i < values.length && !Number.isNaN(values[i]);
    const joined = valid && start >= 0 && Math.abs(values[i] - values[i - 1]) <= MAX_JUMP;
    if (start >= 0 && !joined) {
      segments.push([start, i - 1]);
      start = -1;
    }
    if (valid && start < 0) start = i;
  }
  return segments;
}

function profilePoint(profile, i) {
  return profile.horizontal ? [i, profile.values[i]] : [profile.values[i], i];
}

function analyzeContours(profiles, radius) {
  const limit = 30 + Math.max(0, 4 - radius) * 5;
  const candidates = [];
  let samples = 0;
  let measured = 0;
  let deviation = 0;
  let maxTurn = 0;

  for (const profile of profiles) {
    const { values, segments } = profile;
    for (const value of values) {
      if (!Number.isNaN(value)) samples++;
    }
    for (const [start, end] of segments) {
      if (end - start < radius * 2) continue;
      const smooth = smoothSegment(values, start, end);
      for (let i = start + radius; i <= end - radius; i++) {
        const k = i - start;
        const before = Math.atan2(smooth[k] - smooth[k - radius], radius);
        const after = Math.atan2(smooth[k + radius] - smooth[k], radius);
        const angle = (Math.abs(after - before) * 180) / Math.PI;
        const slope = (values[i + radius] - values[i - radius]) / (radius * 2);
        const chord = (values[i + radius] + values[i - radius]) / 2;
        deviation += Math.abs(values[i] - chord) / Math.hypot(1, slope);
        measured++;
        maxTurn = Math.max(maxTurn, angle);
        if (angle >= limit) {
          const [x, y] = profilePoint(profile, i);
          candidates.push({ type: 'turn', x, y, value: angle });
        }
      }
    }
  }
  candidates.sort((p, q) => q.value - p.value);
  return {
    turns: clusterHits(candidates, Math.max(6, radius * 1.5)),
    maxTurn,
    roughness: measured ? deviation / measured : 0,
    samples,
    measured
  };
}

function smoothSegment(values, start, end) {
  const result = new Float64Array(end - start + 1);
  for (let i = start; i <= end; i++) {
    const inner = i > start && i < end;
    result[i - start] = inner ? (values[i - 1] + values[i] + values[i + 1]) / 3 : values[i];
  }
  return result;
}

/* 優先順に並んだ候補から、近接する重複を格子で除く。 */
function clusterHits(candidates, distance) {
  const cells = new Map();
  const accepted = [];
  for (const hit of candidates) {
    const cx = Math.floor(hit.x / distance);
    const cy = Math.floor(hit.y / distance);
    let duplicate = false;
    for (let y = cy - 1; y <= cy + 1 && !duplicate; y++) {
      for (let x = cx - 1; x <= cx + 1 && !duplicate; x++) {
        const cell = cells.get(y * 4096 + x);
        duplicate =
          !!cell && cell.some((p) => Math.hypot(p.x - hit.x, p.y - hit.y) <= distance);
      }
    }
    if (duplicate) continue;
    const key = cy * 4096 + cx;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(hit);
    accepted.push(hit);
  }
  return accepted;
}

/*
 * 線の端から24方向へ進み、短い空白の先に同じ向きの線があるかを調べる。
 * 両側の線が太さより十分長く、近くで互いにつながっていない場合だけ採用する。
 */
function findGaps(mask, w, h, maxGap) {
  const map = new Float32Array(w * h);
  const stamps = new Int32Array(w * h);
  const directions = [];
  for (let i = 0; i < 24; i++) {
    const angle = (i * Math.PI) / 24;
    directions.push([Math.cos(angle), Math.sin(angle)]);
  }
  let stamp = 0;
  let work = 0;

  const darkIndex = (fx, fy) => {
    const x = Math.round(fx);
    const y = Math.round(fy);
    return x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x] ? y * w + x : -1;
  };
  /* 中心と左右1pxのうち、線に当たる画素を返す。 */
  const nearDark = (x, y, dx, dy) => {
    work++;
    let found = darkIndex(x, y);
    if (found < 0) found = darkIndex(x - dy, y + dx);
    if (found < 0) found = darkIndex(x + dy, y - dx);
    return found;
  };
  const isSupported = (x, y, dx, dy) => {
    let length = 0;
    while (length < MAX_SUPPORT && nearDark(x + dx * length, y + dy * length, dx, dy) >= 0) {
      length++;
    }
    if (length < MIN_SUPPORT) return false;
    const base = nearDark(x + dx * 3, y + dy * 3, dx, dy);
    const bx = base % w;
    const by = (base - bx) / w;
    let width = 1;
    for (const sign of [1, -1]) {
      for (let t = 1; t <= MAX_SUPPORT; t++) {
        work++;
        if (darkIndex(bx - dy * t * sign, by + dx * t * sign) < 0) break;
        width++;
      }
    }
    return length >= width * 1.5;
  };
  const isConnected = (from, to, reach) => {
    const mx = ((from % w) + (to % w)) >> 1;
    const my = (Math.floor(from / w) + Math.floor(to / w)) >> 1;
    const x0 = Math.max(0, mx - reach);
    const x1 = Math.min(w - 1, mx + reach);
    const y0 = Math.max(0, my - reach);
    const y1 = Math.min(h - 1, my + reach);
    const stack = [from];
    stamps[from] = ++stamp;
    while (stack.length) {
      const current = stack.pop();
      if (current === to) return true;
      const x = current % w;
      const y = (current - x) / w;
      work += 9;
      for (let ny = Math.max(y0, y - 1); ny <= Math.min(y1, y + 1); ny++) {
        for (let nx = Math.max(x0, x - 1); nx <= Math.min(x1, x + 1); nx++) {
          const next = ny * w + nx;
          if (mask[next] && stamps[next] !== stamp) {
            stamps[next] = stamp;
            stack.push(next);
          }
        }
      }
    }
    return false;
  };

  let truncated = false;
  for (let y = 1; y < h - 1 && !truncated; y++) {
    for (let x = 1; x < w - 1; x++) {
      const from = y * w + x;
      if (!mask[from]) continue;
      if (work > GAP_WORK_LIMIT) {
        truncated = true;
        break;
      }
      for (const [dx, dy] of directions) {
        if (nearDark(x + dx, y + dy, dx, dy) >= 0) continue;
        let length = 1;
        let to = -1;
        while (length <= maxGap) {
          to = nearDark(x + dx * (length + 1), y + dy * (length + 1), dx, dy);
          if (to >= 0) break;
          length++;
        }
        if (to < 0) continue;
        const tx = to % w;
        const ty = (to - tx) / w;
        if (tx < 1 || ty < 1 || tx >= w - 1 || ty >= h - 1) continue;
        if (!isSupported(x, y, -dx, -dy) || !isSupported(tx, ty, dx, dy)) continue;
        if (isConnected(from, to, length + 10)) continue;
        for (let t = 1; t <= length; t++) {
          const index = Math.round(y + dy * t) * w + Math.round(x + dx * t);
          map[index] = map[index] ? Math.min(map[index], length) : length;
        }
      }
    }
  }
  const hits = clusterHits(mapToHits(map, w, h, 'gap'), 5);
  return { map, hits, truncated };
}

/* 横走査と縦走査の両方で、平行な2本の線に挟まれた空白を追跡する。 */
function findDoubles(mask, w, h, spacing) {
  const map = new Float32Array(w * h);
  scanDoubles(mask, w, h, spacing, false, map);
  scanDoubles(mask, w, h, spacing, true, map);
  return { map, hits: mapToHits(map, w, h, 'double') };
}

function scanDoubles(mask, w, h, spacing, vertical, map) {
  const lines = vertical ? w : h;
  const length = vertical ? h : w;
  const toIndex = (s, t) => (vertical ? t * w + s : s * w + t);
  let active = [];

  const finish = (chain) => {
    const { items } = chain;
    const mean = chain.sum / items.length;
    if (items.length < Math.max(8, mean * 1.5)) return;
    const first = items[0];
    const last = items[items.length - 1];
    const shift = (last.l + last.r - first.l - first.r) / 2;
    const value = mean / Math.hypot(1, shift / (last.s - first.s));
    for (let i = 0; i < items.length; i++) {
      const { s, l, r } = items[i];
      const stop = i + 1 < items.length ? items[i + 1].s : s + 1;
      for (let line = s; line < stop; line++) {
        for (let t = l; t <= r; t++) {
          const index = toIndex(line, t);
          if (mask[index]) continue;
          map[index] = map[index] ? Math.min(map[index], value) : value;
        }
      }
    }
  };

  for (let s = 0; s < lines; s++) {
    const intervals = [];
    let previous = null;
    for (let t = 0; t < length; t++) {
      if (!mask[toIndex(s, t)]) continue;
      const start = t;
      while (t + 1 < length && mask[toIndex(s, t + 1)]) t++;
      const run = { start, end: t };
      if (
        previous &&
        previous.start > 0 &&
        run.end < length - 1 &&
        run.start - previous.end - 1 <= spacing &&
        previous.end - previous.start < MAX_STROKE &&
        run.end - run.start < MAX_STROKE
      ) {
        intervals.push({ s, l: previous.end + 1, r: run.start - 1 });
      }
      previous = run;
    }

    const used = new Set();
    const created = [];
    let cursor = 0;
    for (const item of intervals) {
      while (cursor < active.length && active[cursor].last.l < item.l - MAX_JUMP) cursor++;
      const width = item.r - item.l + 1;
      let match = null;
      for (let j = cursor; j < active.length; j++) {
        const chain = active[j];
        if (chain.last.l > item.l + MAX_JUMP) break;
        const mean = chain.sum / chain.items.length;
        if (
          !used.has(chain) &&
          Math.abs(chain.last.r - item.r) <= MAX_JUMP &&
          Math.abs(width - mean) <= Math.max(2, mean * 0.35)
        ) {
          match = chain;
          break;
        }
      }
      if (!match) {
        match = { items: [], sum: 0, last: item };
        created.push(match);
      }
      match.items.push(item);
      match.sum += width;
      match.last = item;
      used.add(match);
    }

    const remaining = created;
    for (const chain of active) {
      if (chain.last.s >= s - 1) remaining.push(chain);
      else finish(chain);
    }
    active = remaining.sort((p, q) => p.last.l - q.last.l);
  }
  active.forEach(finish);
}

/* 連結した検出領域を1件にまとめ、重心に最も近い検出画素を代表点にする。 */
function mapToHits(map, w, h, type) {
  const hits = [];
  forEachComponent(map, w, h, (queue, count) => {
    let sumX = 0;
    let sumY = 0;
    let value = Infinity;
    for (let i = 0; i < count; i++) {
      sumX += queue[i] % w;
      sumY += Math.floor(queue[i] / w);
      value = Math.min(value, map[queue[i]]);
    }
    let best = Infinity;
    let x = 0;
    let y = 0;
    for (let i = 0; i < count; i++) {
      const px = queue[i] % w;
      const py = Math.floor(queue[i] / w);
      const distance = (px - sumX / count) ** 2 + (py - sumY / count) ** 2;
      if (distance < best) {
        best = distance;
        x = px;
        y = py;
      }
    }
    hits.push({ type, x, y, value, size: count });
  });
  return hits.sort((p, q) => q.size - p.size);
}

/* 同じ側の輪郭どうしを双方向に比べる。 */
function compareProfiles(profilesA, profilesB) {
  const links = [];
  let count = 0;
  let sum = 0;
  let max = 0;

  const measure = (from, to, keepLinks) => {
    const size = to.values.length;
    for (const [start, end] of from.segments) {
      if (end - start < 2) continue;
      for (let i = start; i <= end; i++) {
        let best = Infinity;
        let nearest = -1;
        for (let k = 0; k < best && k < size; k++) {
          for (const j of k ? [i - k, i + k] : [i]) {
            if (j < 0 || j >= size || Number.isNaN(to.values[j])) continue;
            const distance = Math.hypot(k, to.values[j] - from.values[i]);
            if (distance < best) {
              best = distance;
              nearest = j;
            }
          }
        }
        if (nearest < 0) continue;
        count++;
        sum += best;
        max = Math.max(max, best);
        if (keepLinks && best >= 1.5) {
          links.push([...profilePoint(from, i), ...profilePoint(to, nearest)]);
        }
      }
    }
  };
  const usable = (profile) =>
    profile.segments.reduce((n, [s, e]) => n + (e - s >= 2 ? e - s + 1 : 0), 0) >=
    MIN_COMPARE_SAMPLES;

  for (let side = 0; side < profilesA.length; side++) {
    const pa = profilesA[side];
    const pb = profilesB[side];
    if (!usable(pa) || !usable(pb)) continue;
    measure(pa, pb, true);
    measure(pb, pa, false);
  }
  return count ? { mean: sum / count, max, links } : { mean: null, max: null, links };
}

function interleaveHits(groups, roi) {
  const hits = [];
  const longest = Math.max(...groups.map((group) => group.length));
  for (let i = 0; i < longest; i++) {
    for (const group of groups) {
      if (i >= group.length || hits.length >= MAX_HITS) continue;
      const { type, x, y, value } = group[i];
      hits.push({ type, x: x + roi.x, y: y + roi.y, value });
    }
  }
  return hits;
}

/* ---------- 描画 ---------- */

function createPainter(pixels, width, height, roi) {
  return (x, y, color, alpha) => {
    const px = Math.round(x) + roi.x;
    const py = Math.round(y) + roi.y;
    if (px < 0 || py < 0 || px >= width || py >= height) return;
    const index = (py * width + px) * 4;
    for (let c = 0; c < 3; c++) {
      pixels[index + c] = pixels[index + c] * (1 - alpha) + color[c] * alpha;
    }
    pixels[index + 3] = 255;
  };
}

function drawMap(paint, map, w, h, color, grow) {
  for (let i = 0; i < w * h; i++) {
    if (!map[i]) continue;
    const x = i % w;
    const y = (i - x) / w;
    for (let dy = -grow; dy <= grow; dy++) {
      for (let dx = -grow; dx <= grow; dx++) paint(x + dx, y + dy, color, 1);
    }
  }
}

function drawLine(paint, x0, y0, x1, y1, color, alpha) {
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    paint(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, color, alpha);
  }
}

function drawRing(paint, x, y, radius, color) {
  for (let i = 0; i < 48; i++) {
    const angle = (i * Math.PI) / 24;
    paint(x + Math.cos(angle) * radius, y + Math.sin(angle) * radius, color, 1);
  }
  paint(x, y, color, 1);
}

/* ---------- 頂点の検査 ---------- */

function inspectVertices(message) {
  const { a, b } = message;
  if (!Array.isArray(a) || a.length === 0) {
    throw new Error('モデルAのメッシュが選択されていません。');
  }
  if (b !== undefined && b !== null && !Array.isArray(b)) {
    throw new Error('モデルBのメッシュ一覧が正しくありません。');
  }
  const plane = readNumber(message.plane, -1e9, 1e9, '対称面のX座標');
  const tolerance = readNumber(message.tolerance, 0, 1e9, '許容値');
  checkTotals(a, 'モデルA');
  if (b) checkTotals(b, 'モデルB');

  const notes = ['数値は確認用の候補です。意図した非対称や変更も差として表れます。'];
  const problemsA = a.map(findMeshProblem);
  const valid = a.filter((mesh, i) => !problemsA[i]);
  if (valid.length === 0) {
    throw new Error(`モデルAに検査できるメッシュがありません。${problemsA[0]}`);
  }
  if (valid.length < a.length) {
    notes.push(`モデルAの${a.length - valid.length}件は不正なデータのため除外しました。`);
  }

  const symmetry = measureSymmetry(valid, plane, tolerance);
  notes.push('対称差は、反転した各頂点から選択範囲全体の最も近い頂点までの距離です。');

  const rows = b ? compareMeshes(a, problemsA, b, tolerance, notes) : [];
  return { symmetry, rows, warning: notes.join(' ') };
}

function checkTotals(meshes, label) {
  let vertices = 0;
  let indices = 0;
  for (const mesh of meshes) {
    if (mesh && mesh.p instanceof Float32Array) vertices += mesh.p.length / 3;
    if (mesh && mesh.index instanceof Uint32Array) indices += mesh.index.length;
  }
  if (vertices > MAX_VERTICES || indices > MAX_INDICES) {
    throw new Error(`${label}のデータが大きすぎます。対象のメッシュを減らしてください。`);
  }
}

/* 問題がなければ空文字を返す。 */
function findMeshProblem(mesh) {
  if (!mesh || typeof mesh.name !== 'string') return 'メッシュ情報が正しくありません。';
  const { p, index } = mesh;
  if (!(p instanceof Float32Array) || p.length === 0 || p.length % 3 !== 0) {
    return '頂点座標がないか、形式が正しくありません。';
  }
  if (!(index instanceof Uint32Array) || index.length % 3 !== 0) {
    return '三角形の番号の形式が正しくありません。';
  }
  for (let i = 0; i < p.length; i++) {
    if (!Number.isFinite(p[i])) return '頂点座標に有限でない値があります。';
  }
  const count = p.length / 3;
  for (let i = 0; i < index.length; i++) {
    if (index[i] >= count) return '三角形の番号が頂点数を超えています。';
  }
  return '';
}

function compareMeshes(a, problemsA, b, tolerance, notes) {
  const countNames = (meshes) => {
    const counts = new Map();
    for (const mesh of meshes) {
      if (mesh) counts.set(mesh.name, (counts.get(mesh.name) || 0) + 1);
    }
    return counts;
  };
  const namesA = countNames(a);
  const namesB = countNames(b);
  const byName = new Map(b.filter(Boolean).map((mesh) => [mesh.name, mesh]));

  const rows = a.map((mesh, i) => {
    const row = { id: mesh ? mesh.id : -1, name: mesh ? String(mesh.name) : '', reason: '', delta: null };
    if (problemsA[i]) {
      row.reason = `A: ${problemsA[i]}`;
    } else if (!namesB.has(mesh.name)) {
      row.reason = 'Bに同じ名前のメッシュがありません。';
    } else if (namesA.get(mesh.name) > 1 || namesB.get(mesh.name) > 1) {
      row.reason = '同じ名前のメッシュが複数あり、対応を特定できません。';
    } else {
      const other = byName.get(mesh.name);
      const problem = findMeshProblem(other);
      if (problem) {
        row.reason = `B: ${problem}`;
      } else if (mesh.p.length !== other.p.length) {
        row.reason = `頂点数が異なります（A: ${mesh.p.length / 3}、B: ${other.p.length / 3}）。`;
      } else if (!sameIndices(mesh.index, other.index)) {
        row.reason = '三角形の構成または順序が異なります。';
      } else {
        row.delta = measureDelta(mesh.p, other.p, tolerance);
      }
    }
    return row;
  });

  const skipped = rows.filter((row) => !row.delta).length;
  if (skipped) notes.push(`${skipped}件はAとBの対応を確認できず、比較していません。`);
  const extra = [...namesB.keys()].filter((name) => !namesA.has(name)).length;
  if (extra) notes.push(`Bだけにある名前が${extra}件あります。`);
  notes.push(
    'AとBの差は、同じ頂点番号が同じ箇所を指す前提の値です。頂点の並べ替えは完全には判別できません。'
  );
  return rows;
}

function sameIndices(first, second) {
  if (first.length !== second.length) return false;
  for (let i = 0; i < first.length; i++) {
    if (first[i] !== second[i]) return false;
  }
  return true;
}

function createStats(tolerance) {
  let count = 0;
  let sum = 0;
  let squares = 0;
  let max = -1;
  let over = 0;
  let worst = -1;
  let worstOther = -1;
  return {
    add(distance, index, other) {
      count++;
      sum += distance;
      squares += distance * distance;
      if (distance > tolerance) over++;
      if (distance > max) {
        max = distance;
        worst = index;
        worstOther = other;
      }
    },
    finish(points, others) {
      const read = (array, i) => [array[i * 3], array[i * 3 + 1], array[i * 3 + 2]];
      return {
        count,
        mean: count ? sum / count : 0,
        rms: count ? Math.sqrt(squares / count) : 0,
        max: Math.max(0, max),
        over,
        sample: count
          ? { point: read(points, worst), other: read(others, worstOther), index: worst }
          : null
      };
    }
  };
}

function measureDelta(first, second, tolerance) {
  const stats = createStats(tolerance);
  for (let i = 0, k = 0; k < first.length; i++, k += 3) {
    const dx = first[k] - second[k];
    const dy = first[k + 1] - second[k + 1];
    const dz = first[k + 2] - second[k + 2];
    stats.add(Math.sqrt(dx * dx + dy * dy + dz * dz), i, i);
  }
  return stats.finish(first, second);
}

/* sample.index は、有効なメッシュを入力順に連結したときの通し番号。 */
function measureSymmetry(meshes, plane, tolerance) {
  const points = new Float32Array(meshes.reduce((sum, mesh) => sum + mesh.p.length, 0));
  let offset = 0;
  for (const mesh of meshes) {
    points.set(mesh.p, offset);
    offset += mesh.p.length;
  }
  const deadline = Date.now() + SEARCH_TIME_LIMIT_MS;
  const nearest = createNearestSearch(points);
  const stats = createStats(tolerance);
  for (let i = 0, k = 0; k < points.length; i++, k += 3) {
    if ((i & 255) === 0 && Date.now() > deadline) {
      throw new Error('対称性の検査が制限時間を超えました。対象または対称面を見直してください。');
    }
    const found = nearest(2 * plane - points[k], points[k + 1], points[k + 2]);
    stats.add(Math.sqrt(found.squared), i, found.index);
  }
  return stats.finish(points, points);
}

/* 中央値で分割する均衡kd木。全点が同一の節は1点に縮め、重複による劣化を防ぐ。 */
function createNearestSearch(points) {
  const count = points.length / 3;
  const capacity = Math.ceil(count / 4) + 4;
  const order = new Uint32Array(count);
  for (let i = 0; i < count; i++) order[i] = i;
  const starts = new Uint32Array(capacity);
  const ends = new Uint32Array(capacity);
  const lefts = new Int32Array(capacity).fill(-1);
  const rights = new Int32Array(capacity).fill(-1);
  const bounds = new Float32Array(capacity * 6);
  let nodes = 0;

  const build = (start, end) => {
    const node = nodes++;
    const low = [Infinity, Infinity, Infinity];
    const high = [-Infinity, -Infinity, -Infinity];
    for (let i = start; i < end; i++) {
      const base = order[i] * 3;
      for (let c = 0; c < 3; c++) {
        const value = points[base + c];
        if (value < low[c]) low[c] = value;
        if (value > high[c]) high[c] = value;
      }
    }
    let axis = 0;
    for (let c = 0; c < 3; c++) {
      bounds[node * 6 + c] = low[c];
      bounds[node * 6 + 3 + c] = high[c];
      if (high[c] - low[c] > high[axis] - low[axis]) axis = c;
    }
    starts[node] = start;
    ends[node] = end;
    if (high[axis] === low[axis]) {
      ends[node] = start + 1;
    } else if (end - start > LEAF_SIZE) {
      const middle = (start + end) >> 1;
      selectNth(order, points, axis, start, end - 1, middle);
      lefts[node] = build(start, middle);
      rights[node] = build(middle, end);
    }
    return node;
  };
  build(0, count);

  const sorted = new Float32Array(points.length);
  for (let i = 0; i < count; i++) {
    const base = order[i] * 3;
    sorted[i * 3] = points[base];
    sorted[i * 3 + 1] = points[base + 1];
    sorted[i * 3 + 2] = points[base + 2];
  }

  const boxDistance = (node, x, y, z) => {
    const k = node * 6;
    const dx = Math.max(bounds[k] - x, 0, x - bounds[k + 3]);
    const dy = Math.max(bounds[k + 1] - y, 0, y - bounds[k + 4]);
    const dz = Math.max(bounds[k + 2] - z, 0, z - bounds[k + 5]);
    return dx * dx + dy * dy + dz * dz;
  };
  const nodeStack = new Int32Array(128);
  const distanceStack = new Float64Array(128);
  const result = { index: 0, squared: 0 };

  return (x, y, z) => {
    let best = Infinity;
    let bestIndex = 0;
    let depth = 1;
    nodeStack[0] = 0;
    distanceStack[0] = 0;
    while (depth > 0 && best > 0) {
      depth--;
      if (distanceStack[depth] >= best) continue;
      const node = nodeStack[depth];
      const left = lefts[node];
      if (left < 0) {
        for (let i = starts[node]; i < ends[node]; i++) {
          const dx = sorted[i * 3] - x;
          const dy = sorted[i * 3 + 1] - y;
          const dz = sorted[i * 3 + 2] - z;
          const squared = dx * dx + dy * dy + dz * dz;
          if (squared < best) {
            best = squared;
            bestIndex = order[i];
          }
        }
        continue;
      }
      const right = rights[node];
      const leftDistance = boxDistance(left, x, y, z);
      const rightDistance = boxDistance(right, x, y, z);
      const leftFirst = leftDistance <= rightDistance;
      nodeStack[depth] = leftFirst ? right : left;
      distanceStack[depth++] = leftFirst ? rightDistance : leftDistance;
      nodeStack[depth] = leftFirst ? left : right;
      distanceStack[depth++] = leftFirst ? leftDistance : rightDistance;
    }
    result.index = bestIndex;
    result.squared = best;
    return result;
  };
}

/* 同値で両側の走査を止めるため、重複が多くても分割が偏らない。 */
function selectNth(order, points, axis, left, right, target) {
  const key = (i) => points[order[i] * 3 + axis];
  while (right > left) {
    const p = key(left);
    const q = key((left + right) >> 1);
    const r = key(right);
    const pivot = Math.max(Math.min(p, q), Math.min(Math.max(p, q), r));
    let i = left;
    let j = right;
    while (i <= j) {
      while (key(i) < pivot) i++;
      while (key(j) > pivot) j--;
      if (i <= j) {
        const swap = order[i];
        order[i] = order[j];
        order[j] = swap;
        i++;
        j--;
      }
    }
    if (target <= j) right = j;
    else if (target >= i) left = i;
    else return;
  }
}
