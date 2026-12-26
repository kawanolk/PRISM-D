const MAX_SIZE = 1600;
const COLORS = {
  gray: [150, 150, 150], violet: [205, 185, 240], overlap: [120, 95, 160], red: [220, 20, 40],
  blue: [20, 90, 230], navy: [35, 50, 95], teal: [0, 150, 145], orange: [240, 135, 30], frame: [190, 190, 190],
};
const round = (value) => (value === null ? null : Math.round(value * 1000) / 1000);

function checkImage(image, label) {
  const { width, height, data } = image ?? {};
  const validSize = [width, height].every((n) => Number.isInteger(n) && n > 0 && n <= MAX_SIZE);
  if (!validSize) throw new Error(`${label}の画像サイズは1〜${MAX_SIZE}pxの整数にしてください。`);
  if (data?.length !== width * height * 4) throw new Error(`${label}のRGBAデータの長さが画像サイズと一致しません。`);
}

function readInput(a, b, options) {
  checkImage(a, '画像A');
  if (b) {
    checkImage(b, '画像B');
    if (a.width !== b.width || a.height !== b.height) throw new Error('画像AとBのサイズを揃えてください。');
  }
  const { roi = null, threshold = 128, mmPerPixel = null } = options;
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 255) {
    throw new Error('しきい値は0より大きく255以下にしてください。');
  }
  if (mmPerPixel !== null && !(Number.isFinite(mmPerPixel) && mmPerPixel > 0)) {
    throw new Error('mmPerPixelには正の数を指定してください。');
  }
  const { width, height } = a;
  let area = { x0: 0, y0: 0, x1: width, y1: height };
  if (roi) {
    if (roi.length !== 4 || !Array.from(roi).every(Number.isFinite)) {
      throw new Error('検査範囲は[x, y, 幅, 高さ]の数値で指定してください。');
    }
    const [x, y, w, h] = roi;
    area = {
      x0: Math.max(0, Math.floor(x)), y0: Math.max(0, Math.floor(y)),
      x1: Math.min(width, Math.ceil(x + w)), y1: Math.min(height, Math.ceil(y + h)),
    };
    if (w <= 0 || h <= 0 || area.x0 >= area.x1 || area.y0 >= area.y1) {
      throw new Error('検査範囲が画像と重なっていません。');
    }
  }
  return { width, height, area, threshold, mmPerPixel };
}

// 白背景に合成した輝度がしきい値未満の画素を対象とする。
function makeMask({ data, width, height }, threshold) {
  const mask = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
    const luminance = 0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2];
    const alpha = data[p + 3] / 255;
    mask[i] = luminance * alpha + 255 * (1 - alpha) < threshold ? 1 : 0;
  }
  return mask;
}

// 画像の外周から届かない背景を穴とみなし、外形の内側を埋める。
function fillHoles(mask, width, height) {
  const filled = new Uint8Array(mask.length).fill(1);
  const queue = new Int32Array(mask.length);
  let tail = 0;
  const visit = (i) => {
    if (mask[i] || !filled[i]) return;
    filled[i] = 0;
    queue[tail++] = i;
  };
  for (let x = 0; x < width; x++) { visit(x); visit((height - 1) * width + x); }
  for (let y = 0; y < height; y++) { visit(y * width); visit(y * width + width - 1); }
  for (let head = 0; head < tail; head++) {
    const i = queue[head];
    const x = i % width;
    if (x > 0) visit(i - 1);
    if (x < width - 1) visit(i + 1);
    if (i >= width) visit(i - width);
    if (i < mask.length - width) visit(i + width);
  }
  return filled;
}

function summarize(values) {
  const sorted = values.filter((v) => v !== null).sort((x, y) => x - y);
  const n = sorted.length;
  if (!n) return { min: null, max: null, median: null, valid: 0, missing: values.length };
  const median = (sorted[(n - 1) >> 1] + sorted[n >> 1]) / 2;
  return { min: sorted[0], max: sorted[n - 1], median, valid: n, missing: values.length - n };
}

function lengthRows(rows, mmPerPixel) {
  return (label, value) => {
    rows.push({ label, value: round(value), unit: 'px' });
    if (mmPerPixel !== null) rows.push({ label, value: value === null ? null : round(value * mmPerPixel), unit: 'mm' });
  };
}

function createCanvas(width, height, colorAt) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const set = (x, y, color) => {
    if (x >= 0 && y >= 0 && x < width && y < height) data.set(color, (y * width + x) * 4);
  };
  for (let i = 0; i < width * height; i++) {
    const color = colorAt(i);
    if (color) data.set(color, i * 4);
  }
  const box = (x0, y0, x1, y1, color) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) set(x, y, color);
  };
  const frame = ({ x0, y0, x1, y1 }) => {
    box(x0, y0, x1, y0 + 1, COLORS.frame);
    box(x0, y1 - 1, x1, y1, COLORS.frame);
    box(x0, y0, x0 + 1, y1, COLORS.frame);
    box(x1 - 1, y0, x1, y1, COLORS.frame);
  };
  const ring = (cx, cy, radius, color) => {
    for (let y = -radius - 1; y <= radius + 1; y++) {
      for (let x = -radius - 1; x <= radius + 1; x++) {
        if (Math.abs(Math.hypot(x, y) - radius) < 0.9) set(Math.floor(cx) + x, Math.floor(cy) + y, color);
      }
    }
  };
  return { image: { width, height, data }, box, frame, ring };
}

function drawSegment(canvas, segment, radius, color) {
  if (!segment) return;
  const [x1, y1, x2, y2] = segment;
  const [cx, cy] = [Math.floor((x1 + x2) / 2), Math.floor((y1 + y2) / 2)];
  if (x1 === x2 && y1 === y2) {
    canvas.box(cx - 5, cy, cx + 6, cy + 1, color);
    canvas.box(cx, cy - 5, cx + 1, cy + 6, color);
  } else {
    canvas.box(Math.floor(x1), Math.floor(y1), Math.ceil(x2), Math.ceil(y2), color);
  }
  canvas.ring(cx, cy, radius, color);
}

function findRuns(mask, base, stride, lo, hi, limit) {
  const runs = [];
  for (let p = lo; p < hi; p++) {
    if (!mask[base + p * stride]) continue;
    const start = p;
    while (p < hi && mask[base + p * stride]) p++;
    const cutStart = start === lo && (lo === 0 || mask[base + (lo - 1) * stride] === 1);
    const cutEnd = p === hi && (hi === limit || mask[base + hi * stride] === 1);
    runs.push({ start, end: p, clipped: cutStart || cutEnd });
  }
  return runs;
}

function nearestGap(runsA, runsB) {
  let best = null;
  const consider = (start, end) => {
    const size = Math.max(0, end - start);
    if (best && size >= best.size) return;
    const middle = (start + end) / 2;
    best = size ? { size, start, end } : { size, start: middle, end: middle };
  };
  if (!runsB) {
    for (let i = 1; i < runsA.length; i++) consider(runsA[i - 1].end, runsA[i].start);
    return best;
  }
  for (let i = 0, j = 0; i < runsA.length && j < runsB.length && best?.size !== 0;) {
    consider(Math.min(runsA[i].end, runsB[j].end), Math.max(runsA[i].start, runsB[j].start));
    if (runsA[i].end <= runsB[j].end) i++;
    else j++;
  }
  return best;
}

export function measure(a, b, options = {}) {
  const { width, height, area, threshold, mmPerPixel } = readInput(a, b, options);
  const { axis = 'y', step = 1 } = options;
  if (axis !== 'x' && axis !== 'y') throw new Error('走査方向はxまたはyを指定してください。');
  if (!Number.isInteger(step) || step < 1) throw new Error('走査間隔は1以上の整数にしてください。');
  const maskA = makeMask(a, threshold);
  const maskB = b ? makeMask(b, threshold) : null;
  const horizontal = axis === 'x';
  const [from, to, lo, hi] = horizontal
    ? [area.y0, area.y1, area.x0, area.x1] : [area.x0, area.x1, area.y0, area.y1];
  const [lineStride, stride, limit] = horizontal ? [width, 1, width] : [1, width, height];
  const toSegment = (line, start, end) => (horizontal
    ? [start, line + 0.5, end, line + 0.5] : [line + 0.5, start, line + 0.5, end]);
  const profiles = [];
  let [minWidthSegment, minGapSegment, narrowest, closest] = [null, null, Infinity, Infinity];
  let [clippedRuns, contactCount, foundA, foundB] = [0, 0, false, false];
  for (let line = from; line < to; line += step) {
    const runsA = findRuns(maskA, line * lineStride, stride, lo, hi, limit);
    const runsB = maskB && findRuns(maskB, line * lineStride, stride, lo, hi, limit);
    const complete = runsA.filter((run) => !run.clipped);
    const thin = complete.reduce((m, r) => (!m || r.end - r.start < m.end - m.start ? r : m), null);
    const gap = nearestGap(runsA, runsB);
    const size = thin ? thin.end - thin.start : null;
    const contact = gap?.size === 0;
    foundA ||= runsA.length > 0;
    foundB ||= Boolean(runsB?.length);
    clippedRuns += runsA.length - complete.length;
    if (contact) contactCount++;
    if (thin && size < narrowest) {
      narrowest = size;
      minWidthSegment = toSegment(line, thin.start, thin.end);
    }
    if (gap && gap.size < closest) {
      closest = gap.size;
      minGapSegment = toSegment(line, gap.start, gap.end);
    }
    profiles.push({
      axis, position: line, width: size, widthStart: thin?.start ?? null, widthEnd: thin?.end ?? null,
      gap: gap?.size ?? null, gapStart: gap?.start ?? null, gapEnd: gap?.end ?? null, contact,
      runsA: runsA.length, runsB: runsB ? runsB.length : null, clippedRuns: runsA.length - complete.length,
    });
  }
  const line = summarize(profiles.map((p) => p.width));
  const gap = summarize(profiles.map((p) => p.gap));
  const rows = [];
  const addLength = lengthRows(rows, mmPerPixel);
  for (const [label, stats] of [['線幅', line], [b ? 'AとBの隙間' : 'A内部の隙間', gap]]) {
    addLength(`${label}・最小`, stats.min);
    addLength(`${label}・中央値`, stats.median);
    addLength(`${label}・最大`, stats.max);
    rows.push({ label: `${label}・有効走査数`, value: stats.valid, unit: '本' });
    rows.push({ label: `${label}・欠測数`, value: stats.missing, unit: '本' });
  }
  if (b) rows.push({ label: '投影上の接触・重なり', value: contactCount, unit: '本' });
  rows.push({ label: '端で切れた線（線幅から除外）', value: clippedRuns, unit: '箇所' });

  const warnings = [
    '投影画像を走査方向に測った値です。斜めの線では実際の太さより大きくなり、奥行きは測れません。',
    '各走査線の最小値だけを集計しています。中央値と最大値も、その最小値の分布です。',
    '境界はしきい値と解像度に左右され、1px程度の誤差があります。',
  ];
  if (!foundA) warnings.push('検査範囲に画像Aの対象がありません。');
  if (b && !foundB) warnings.push('検査範囲に画像Bの対象がありません。');
  if (contactCount) warnings.push('隙間0は投影上の接触または重なりです。立体の接触や貫通とは限りません。');
  if (clippedRuns) warnings.push('範囲または画像の端で切れた可能性がある線は、線幅の集計から除外しました。');
  if (step > 1) warnings.push(`${step}px間隔で走査したため、間にある細い箇所を見落とす可能性があります。`);
  if (mmPerPixel !== null) warnings.push('mm換算は、平行投影で縮尺が正しい場合にだけ有効です。');

  const canvas = createCanvas(width, height, (i) => {
    if (maskA[i]) return maskB?.[i] ? COLORS.overlap : COLORS.gray;
    return maskB?.[i] ? COLORS.violet : null;
  });
  canvas.frame(area);
  drawSegment(canvas, minWidthSegment, 9, COLORS.red);
  drawSegment(canvas, minGapSegment, 13, COLORS.blue);
  const metrics = {
    minWidth: line.min, medianWidth: line.median, maxWidth: line.max, validWidths: line.valid, missingWidths: line.missing,
    minGap: gap.min, medianGap: gap.median, maxGap: gap.max, validGaps: gap.valid, missingGaps: gap.missing,
    scans: profiles.length, contactCount, clippedRuns, mmPerPixel, minWidthSegment, minGapSegment,
  };
  return { rows, warnings, metrics, profiles, image: canvas.image };
}

export function silhouette(a, b, options = {}) {
  if (!b) throw new Error('輪郭の比較には画像Bが必要です。');
  const { width, height, area, threshold, mmPerPixel } = readInput(a, b, options);
  const fillA = fillHoles(makeMask(a, threshold), width, height);
  const fillB = fillHoles(makeMask(b, threshold), width, height);
  const extent = (mask, y) => {
    let [left, right] = [area.x0, area.x1];
    while (left < right && !mask[y * width + left]) left++;
    if (left === right) return null;
    while (!mask[y * width + right - 1]) right--;
    return { left, right, width: right - left, center: (left + right) / 2 };
  };
  const [profiles, missingBands] = [[], []];
  let [common, onlyA, onlyB, squares, bothRows, centerSum] = [0, 0, 0, 0, 0, 0];
  let [worst, maxWidthDelta, touchesEdge] = [null, null, false];
  for (let y = area.y0; y < area.y1; y++) {
    for (let i = y * width + area.x0; i < y * width + area.x1; i++) {
      if (fillA[i] && fillB[i]) common++;
      else if (fillA[i]) onlyA++;
      else if (fillB[i]) onlyB++;
    }
    const [ea, eb] = [extent(fillA, y), extent(fillB, y)];
    const delta = (key) => (ea && eb ? ea[key] - eb[key] : null);
    const state = ea ? (eb ? 'both' : 'aOnly') : (eb ? 'bOnly' : 'none');
    const profile = {
      y, state, leftA: ea?.left ?? null, rightA: ea?.right ?? null, widthA: ea?.width ?? null, centerA: ea?.center ?? null,
      leftB: eb?.left ?? null, rightB: eb?.right ?? null, widthB: eb?.width ?? null, centerB: eb?.center ?? null,
      deltaLeft: delta('left'), deltaRight: delta('right'), deltaWidth: delta('width'), deltaCenter: delta('center'),
    };
    profiles.push(profile);
    const atEdge = (e) => e && (e.left === area.x0 || e.right === area.x1 || y === area.y0 || y === area.y1 - 1);
    touchesEdge ||= Boolean(atEdge(ea) || atEdge(eb));
    if (state === 'both') {
      const edge = Math.max(Math.abs(profile.deltaLeft), Math.abs(profile.deltaRight));
      if (!worst || edge > worst.edge) worst = { y, edge, ea, eb };
      maxWidthDelta = Math.max(maxWidthDelta ?? 0, Math.abs(profile.deltaWidth));
      squares += profile.deltaLeft ** 2 + profile.deltaRight ** 2;
      centerSum += profile.deltaCenter;
      bothRows++;
    } else if (state !== 'none') {
      const missing = ea ? 'B' : 'A';
      const last = missingBands.at(-1);
      if (last?.missing === missing && last.to === y - 1) last.to = y;
      else missingBands.push({ missing, from: y, to: y });
    }
  }
  const union = common + onlyA + onlyB;
  const metrics = {
    maxEdgeDifference: worst?.edge ?? null, worstY: worst?.y ?? null,
    rmsEdgeDifference: bothRows ? Math.sqrt(squares / (bothRows * 2)) : null,
    maxWidthDifference: maxWidthDelta, meanCenterDifference: bothRows ? centerSum / bothRows : null,
    iou: union ? common / union : null, commonPixels: common, onlyAPixels: onlyA, onlyBPixels: onlyB,
    comparedRows: bothRows, missingRows: missingBands.reduce((n, band) => n + band.to - band.from + 1, 0), missingBands,
  };
  const rows = [];
  const addLength = lengthRows(rows, mmPerPixel);
  addLength('左右端の最大差', metrics.maxEdgeDifference);
  addLength('左右端のRMS差', metrics.rmsEdgeDifference);
  addLength('幅の最大差', metrics.maxWidthDifference);
  addLength('中心の平均差（A−B）', metrics.meanCenterDifference);
  rows.push(
    { label: '最大差の高さ（画像上端から）', value: metrics.worstY, unit: 'px' },
    { label: '外形の一致率（IoU）', value: union ? round(metrics.iou * 100) : null, unit: '%' },
    { label: '共通（紺）', value: common, unit: 'px²' },
    { label: 'Aのみ（青緑）', value: onlyA, unit: 'px²' },
    { label: 'Bのみ（橙）', value: onlyB, unit: 'px²' },
    { label: '片方だけにある高さ', value: metrics.missingRows, unit: '行' },
  );
  const warnings = [
    '画像の位置と縮尺は自動補正しません。画角・倍率・位置を揃えて比較してください。',
    '左右端の差は最も外側だけを比べます。途中のくぼみや離れた部品の違いは塗り分け画像で確認してください。',
    '閉じた穴は埋めて比較するため、穴の有無や形の違いは結果に表れません。',
  ];
  if (!union) warnings.push('検査範囲に対象がありません。');
  else if (!bothRows) warnings.push('AとBが同じ高さに存在しないため、左右端の差を計算できません。');
  if (touchesEdge) warnings.push('対象が範囲の端に接しています。輪郭が途中で切れている可能性があります。');
  if (missingBands.length) {
    const list = missingBands.slice(0, 5).map((band) => `${band.missing}なし y=${band.from}〜${band.to}`).join('、');
    const rest = missingBands.length > 5 ? `、ほか${missingBands.length - 5}区間` : '';
    warnings.push(`片方の対象がない高さは左右端の差に含みません（${list}${rest}）。`);
  }
  if (mmPerPixel !== null) warnings.push('mm換算は、平行投影で縮尺が正しい場合にだけ有効です。');

  const canvas = createCanvas(width, height, (i) => {
    const x = i % width;
    const y = (i - x) / width;
    if (x < area.x0 || x >= area.x1 || y < area.y0 || y >= area.y1) return null;
    if (fillA[i]) return fillB[i] ? COLORS.navy : COLORS.teal;
    return fillB[i] ? COLORS.orange : null;
  });
  canvas.frame(area);
  if (worst?.edge > 0) {
    for (let x = area.x0; x < area.x1; x += 8) {
      canvas.box(x, worst.y, Math.min(x + 5, area.x1), worst.y + 1, COLORS.red);
    }
    const side = Math.abs(worst.ea.left - worst.eb.left) === worst.edge ? 'left' : 'right';
    canvas.ring((worst.ea[side] + worst.eb[side]) / 2, worst.y, 9, COLORS.red);
  }
  return { rows, warnings, metrics, profiles, image: canvas.image };
}

// 交差サンプルを相手側の最寄りサンプルと照合し、位置ごとの状態候補を返す。
// 距離だけの近似なので、相手側の全交差が揃わないときは新規・解消と判定しない。
export function contactSites(pair, radiusMm = 1) {
  const before = pair.samplesBefore ?? [];
  const after = pair.samplesAfter ?? [];
  const isComplete = (samples, count, truncated) => (
    !truncated && Number.isFinite(count) && samples.length >= count
  );
  const annotate = (points, others, othersComplete, changedState) => points.map((point) => {
    const distances = others.map((other) => Math.hypot(...point.map((value, axis) => value - other[axis])) * 1000);
    const nearestMm = distances.length ? Math.min(...distances) : null;
    let state = othersComplete ? changedState : 'unknown';
    if (nearestMm !== null && nearestMm <= radiusMm) state = 'continuing';
    if (pair.state === 'unknown' || pair.state === 'current') state = pair.state;
    return { point, state, nearestMm };
  });
  return {
    before: annotate(before, after, isComplete(after, pair.after, pair.truncatedAfter), 'resolved'),
    after: annotate(after, before, isComplete(before, pair.before, pair.truncatedBefore), 'new'),
  };
}

function groupContacts(result, label) {
  if (!Array.isArray(result?.rows)) throw new Error(`${label}の接触検査結果を読み取れません。`);
  const names = result.names ?? {};
  const uses = new Map();
  for (const name of Object.values(names)) uses.set(name, (uses.get(name) ?? 0) + 1);
  const groups = new Map();
  for (const row of result.rows) {
    if (!Number.isFinite(row.count) || row.count < 0) throw new Error(`${label}の交差件数が正しくありません。`);
    if (row.count === 0) continue;
    const unnamed = !names[row.a] || !names[row.b];
    const [first, second] = [row.a, row.b].map((id) => names[id] || `名称不明（ID ${id}）`).sort();
    const key = JSON.stringify([first, second]);
    const group = groups.get(key) ?? { first, second, count: 0, ids: [], samples: [], unnamed: false };
    group.count += row.count;
    group.ids.push([row.a, row.b]);
    group.samples.push(...(row.samples ?? []));
    group.unnamed ||= unnamed;
    groups.set(key, group);
  }
  return {
    groups, truncated: Boolean(result.truncated), tested: Number.isFinite(result.tested) ? result.tested : null,
    has: (name) => uses.has(name), duplicated: (name) => uses.get(name) > 1,
  };
}

export function contacts(a, b) {
  const current = groupContacts(a, '現在');
  const baseline = b ? groupContacts(b, '比較元') : null;
  const pairs = [];
  let [ambiguousPairs, absentNames] = [0, 0];
  for (const key of new Set([...current.groups.keys(), ...(baseline?.groups.keys() ?? [])])) {
    const after = current.groups.get(key);
    const before = baseline?.groups.get(key);
    const { first, second } = after ?? before;
    const members = [first, second];
    const ambiguous = Boolean(after?.unnamed || before?.unnamed)
      || members.some((name) => current.duplicated(name) || baseline?.duplicated(name));
    if (ambiguous) ambiguousPairs++;
    let state = 'current';
    if (baseline) {
      // 片方の版にない部品名は対応付けられないため、新規・解消と断定しない。
      const missingSide = !before ? baseline : !after ? current : null;
      const absent = !ambiguous && missingSide !== null && members.some((name) => !missingSide.has(name));
      if (absent) absentNames++;
      if (ambiguous || absent) state = 'unknown';
      else if (after && before) state = 'continuing';
      else if (after) state = baseline.truncated ? 'unknown' : 'new';
      else state = current.truncated ? 'unknown' : 'resolved';
    }
    const beforeCount = before?.count ?? (state === 'new' ? 0 : null);
    const afterCount = after?.count ?? (state === 'resolved' ? 0 : null);
    const partial = current.truncated || baseline?.truncated;
    const comparable = state !== 'unknown' && !partial && beforeCount !== null && afterCount !== null;
    const pair = {
      first, second, state, before: beforeCount, after: afterCount, delta: comparable ? afterCount - beforeCount : null,
      ambiguous, idsBefore: before?.ids ?? [], idsAfter: after?.ids ?? [],
      samplesBefore: before?.samples ?? [], samplesAfter: after?.samples ?? [],
      truncatedBefore: Boolean(baseline?.truncated), truncatedAfter: current.truncated,
    };
    pair.sites = contactSites(pair);
    pairs.push(pair);
  }
  const order = ['new', 'continuing', 'unknown', 'resolved', 'current'];
  pairs.sort((x, y) => order.indexOf(x.state) - order.indexOf(y.state) || (y.after ?? 0) - (x.after ?? 0));
  const countState = (state) => pairs.filter((pair) => pair.state === state).length;
  const total = (result) => (result ? [...result.groups.values()].reduce((n, group) => n + group.count, 0) : null);
  const metrics = {
    currentPairs: current.groups.size, baselinePairs: baseline?.groups.size ?? null,
    currentCount: total(current), baselineCount: total(baseline),
    currentTested: current.tested, baselineTested: baseline?.tested ?? null,
    newPairs: baseline ? countState('new') : null, resolvedPairs: baseline ? countState('resolved') : null,
    continuingPairs: baseline ? countState('continuing') : null, unknownPairs: baseline ? countState('unknown') : null,
    ambiguousPairs,
  };
  const rows = [
    { label: '現在の接触ペア', value: metrics.currentPairs, unit: '組' },
    { label: '現在の交差件数', value: metrics.currentCount, unit: '件' },
    { label: '現在の検査数', value: metrics.currentTested, unit: '件' },
  ];
  if (baseline) {
    rows.push(
      { label: '比較元の接触ペア', value: metrics.baselinePairs, unit: '組' },
      { label: '比較元の交差件数', value: metrics.baselineCount, unit: '件' },
      { label: '新規', value: metrics.newPairs, unit: '組' },
      { label: '解消', value: metrics.resolvedPairs, unit: '組' },
      { label: '継続', value: metrics.continuingPairs, unit: '組' },
      { label: '判定不能', value: metrics.unknownPairs, unit: '組' },
    );
  }
  const warnings = [
    '交差件数は検査で記録した件数です。メッシュの組数とは異なり、貫通の深さや面積も表しません。',
    '位置サンプルは交差箇所の一部だけの場合があります。',
  ];
  if (baseline) warnings.push(
    '「継続」は同じ名前の組に交差が残ることを示します。同じ位置の交差とは限りません。',
    '位置ごとの新規・解消・継続は、サンプル間の距離（1 mm以内を継続）だけで推定した候補です。全交差のサンプルが揃わない箇所は判定不能とします。',
  );
  else warnings.push('比較元がないため、現在の接触だけを表示しています。');
  if (current.truncated) warnings.push('現在の検査は途中で打ち切られています。未検出の接触が残っている可能性があります。');
  if (baseline?.truncated) warnings.push('比較元の検査は途中で打ち切られています。以前からあった接触が抜けている可能性があります。');
  if (ambiguousPairs) warnings.push(`名前の重複または欠落により、${ambiguousPairs}組は対象メッシュを特定できません。`);
  if (absentNames) warnings.push(`${absentNames}組は片方の名前一覧にないメッシュを含みます。改名・追加・削除の有無を確認してください。`);
  if (baseline && current.tested !== baseline.tested) warnings.push('検査数が異なるか不明なため、件数の増減だけで改善・悪化を判断しないでください。');
  return { rows, warnings, pairs, metrics };
}
