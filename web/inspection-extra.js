/**
 * 検査画面の追加機能（頂点比較・検査履歴）。
 *
 * 呼び出し側の前提:
 *   api.projectKey() -> string
 *   api.parts(panel) -> [{id, name}]
 *   api.geometry(panel, ids) -> Mesh[]（Promise でも可）
 *   api.requireMatches(match, 'A') は該当なしのとき例外を投げる
 *   api.openWorker(url, signal) -> {run(message), close()}
 *   api.download(blob, fileName) / api.jsonBlob(value) -> Blob
 *   host.guard(action) は action を実行し、例外を画面に表示する
 */

const HISTORY_LIMIT = 40;
const METRIC_LIMIT = 400;
const STYLE_ID = 'inspection-extra-style';
const TRUNCATED_LABEL = '打ち切り（あり＝1）';
const REFERENCE_LABEL = '比較先B';

const KINDS = {
  compare: '画像比較',
  mesh: 'メッシュ',
  cross: '交差',
  sight: '見え方',
  detail: '細部',
  vertices: '頂点比較'
};

const METRIC_LABELS = {
  a: 'A', b: 'B', count: '件数', counts: '件数', hits: '交差数', pairs: '組数', tested: '検査数',
  triangles: '三角形', triangleCount: '三角形', faces: '面', vertices: '頂点', vertexCount: '頂点',
  uv: 'UV', uvs: 'UV', islands: 'UVの島', overlaps: '重なり', flipped: '反転',
  degenerate: 'つぶれた面', boundary: '境界の辺', open: '開いた辺', nonManifold: '非多様体の辺',
  duplicates: '重複', components: '分離した部分', materials: '材質',
  percent: '割合（%）', ratio: '比率', visible: '見えた数', total: '全体数',
  mean: '平均', max: '最大', min: '最小', rms: 'RMS', over: '許容超過',
  changed: '変化した画素', changedPixels: '変化した画素', pixels: '画素数', regions: '変化した領域',
  ssim: 'SSIM', mae: '平均絶対誤差', iou: '輪郭の一致度', score: '一致度',
  shiftX: '横のずれ', shiftY: '縦のずれ',
  turns: '急な折れ', maxTurn: '最大の折れ角', roughness: '粗さ', gaps: '途切れ', doubles: '二重線',
  samples: '標本数', meanDistance: '平均距離', maxDistance: '最大距離',
  uvStretch: 'UVの伸び'
};

const SETTING_LABELS = {
  target: '対象', other: '相手', selfOnly: '自己交差のみ', preset: '角度', framing: '画角',
  layout: '比較方法', mode: '材質', light: '照明', diff: '差分', cvMode: '差分の方式',
  alignment: '位置合わせ', threshold: 'しきい値', tolerance: '許容値', plane: '対称面X',
  compareB: 'Bとの比較', view: '視点', roi: '検査範囲', region: '検査範囲', points: '指定点',
  imageSize: '画像サイズ', reference: '基準', material: '材質', referenceName: '比較画像',
  label: '角度名', yaw: '左右の角度', pitch: '上下の角度', focus: '注視点', span: '表示幅',
  titleB: 'Bの名前', flip: '左右反転', gap: '途切れの判定幅', spacing: '線の間隔',
  radius: '測定半径', pointsA: 'Aの指定点', pointsB: 'Bの指定点', angles: '実際の角度'
};

const DIFF_KEYS = ['cvMode', 'alignment', 'threshold', 'tolerance'];
const IMAGE_KEYS = ['preset', 'framing', 'layout', 'mode', 'light', 'diff', ...DIFF_KEYS];
const VIEW_KEYS = ['camera', 'angleText', 'referenceName', 'view', 'imageSize'];
const RECORD_KEYS = ['view', 'roi', 'region', 'points', 'imageSize', 'reference'];

const IMPORT_MAX_FILES = 20;
const IMPORT_MAX_BYTES = 16 * 1024 * 1024;
const IMPORT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const IMPORT_MAX_ENTRIES = 200;
const IMPORT_MAX_CONDITIONS = 200;
const DETAIL_TYPES = new Set(['inspection-detail', 'detail-inspection', 'detail-result', 'detail']);
const SKIPPED_NUMBERS = new Set(['id', 'a', 'b', 'yaw', 'pitch', 'index', 'width', 'height']);
const SKIPPED_OBJECTS = new Set(['point', 'other', 'sample', 'view', 'imageSize']);
const COUNTED_ARRAYS = new Set(['turns', 'gaps', 'doubles']);
const UNSAFE_KEYS = new Set(['constructor', 'prototype', '__proto__']);

const CSS = `
#insVertices, #insHistory {
  flex: 0 0 auto; padding: 5px 10px; border: 1px solid #3b5568; border-radius: 7px;
  background: #1b2a36; color: #a9e8f5; font: inherit; font-size: 12px; line-height: 1.4;
  white-space: nowrap; cursor: pointer;
}
#insVertices:hover, #insHistory:hover { border-color: #4fd1e8; background: #223746; }
#insVertices:focus-visible, #insHistory:focus-visible { outline: 2px solid #4fd1e8; outline-offset: 2px; }
#insHistory[data-problem="true"] { border-color: #d9a441; color: #ffd98a; }
@media (max-width: 900px) {
  .ins-head:has(#insVertices) { flex-wrap: wrap; row-gap: 6px; }
  #insVertices, #insHistory { padding: 4px 7px; font-size: 11px; }
}
#inspection-extra {
  box-sizing: border-box; width: min(1120px, calc(100vw - 24px)); max-width: none;
  height: min(820px, calc(100dvh - 24px)); max-height: none; margin: auto; padding: 0;
  overflow: hidden; border: 1px solid #34495a; border-radius: 14px; background: #111a22;
  color: #dfe9f0; color-scheme: dark; box-shadow: 0 24px 80px #000a;
  font: 14px/1.65 "Yu Gothic UI", "Hiragino Sans", "Noto Sans JP", sans-serif;
}
#inspection-extra[open] { display: flex; flex-direction: column; }
#inspection-extra::backdrop { background: #060b10b8; }
#inspection-extra * { box-sizing: border-box; }
#inspection-extra .ix-head {
  position: static; display: flex; flex: none; align-items: center; justify-content: space-between; gap: 12px;
  width: auto; height: auto; min-height: 0; margin: 0;
  padding: 12px 18px; border-bottom: 1px solid #293a48; background: #16222c;
}
#inspection-extra h2 { margin: 0; color: #f2f8fb; font-size: 17px; }
#inspection-extra h3 { margin: 22px 0 8px; color: #8fe3f3; font-size: 14px; }
#inspection-extra .ix-body { flex: 1; min-height: 0; padding: 16px 18px 24px; overflow: auto; }
#inspection-extra .ix-form { display: flex; flex-wrap: wrap; align-items: end; gap: 12px; }
#inspection-extra label {
  display: grid; gap: 4px; margin: 0; padding: 0; color: #a9bccb; font-size: 12px; line-height: 1.5;
}
#inspection-extra .ix-wide { flex: 1 1 260px; min-width: 0; }
#inspection-extra .ix-check { display: flex; align-items: center; gap: 7px; min-height: 36px; }
#inspection-extra input:not([type=checkbox]), #inspection-extra select {
  width: 100%; min-height: 36px; padding: 6px 9px; border: 1px solid #3a4f60; border-radius: 7px;
  background: #0c141b; color: #edf5f9; font: inherit; font-size: 13px;
}
#inspection-extra input[type=number] { width: 130px; }
#inspection-extra input[type=checkbox] { width: 16px; height: 16px; accent-color: #4fd1e8; }
#inspection-extra button {
  min-height: 34px; padding: 5px 13px; border: 1px solid #3a5264; border-radius: 7px;
  background: #1d2d39; color: #dcebf3; font: inherit; font-size: 13px; white-space: nowrap; cursor: pointer;
}
#inspection-extra button:hover:not(:disabled) { border-color: #4fd1e8; }
#inspection-extra button:disabled { opacity: .45; cursor: default; }
#inspection-extra .ix-primary { border-color: #4fd1e8; background: #4fd1e8; color: #06222a; font-weight: 700; }
#inspection-extra .ix-danger { border-color: #8a4a50; color: #ffb9bd; }
#inspection-extra :is(button, input, select):focus-visible { outline: 2px solid #4fd1e8; outline-offset: 2px; }
#inspection-extra .ix-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
#inspection-extra .ix-note { margin: 10px 0; color: #9fb2c1; font-size: 12px; overflow-wrap: anywhere; }
#inspection-extra .ix-warning, #inspection-extra .ix-error {
  margin: 10px 0; padding: 9px 12px; border-left: 4px solid #e0a93f; border-radius: 6px;
  background: #33290f; color: #ffe0a0; overflow-wrap: anywhere;
}
#inspection-extra .ix-error { border-color: #e5626b; background: #371a1f; color: #ffc6ca; }
#inspection-extra .ix-scroll { max-height: 460px; overflow: auto; border: 1px solid #2a3c4a; border-radius: 9px; }
#inspection-extra table { width: 100%; border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; }
#inspection-extra th, #inspection-extra td {
  padding: 7px 10px; border-bottom: 1px solid #233340; text-align: left; vertical-align: top;
}
#inspection-extra thead th {
  position: sticky; top: 0; z-index: 1; background: #1a2833; color: #a9dfeb; white-space: nowrap;
}
#inspection-extra tbody th { min-width: 130px; font-weight: 500; overflow-wrap: anywhere; }
#inspection-extra .ix-num { text-align: right; white-space: nowrap; }
#inspection-extra .ix-changed { color: #7fe7f8; font-weight: 700; }
#inspection-extra .ix-cards { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 14px; }
#inspection-extra .ix-card {
  min-width: 0; padding: 11px 13px; border: 1px solid #2c4050; border-radius: 9px;
  background: #16212a; overflow-wrap: anywhere;
}
#inspection-extra .ix-card strong {
  margin: 0; color: #8fe3f3; font-size: 13px; font-weight: 700; line-height: 1.5; letter-spacing: normal;
}
#inspection-extra .ix-card div { font-size: 12px; line-height: 1.6; }
@media (max-width: 640px) { #inspection-extra .ix-cards { grid-template-columns: 1fr; } }
`;

/* ---------- 表示の部品 ---------- */

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'text') node.textContent = value;
    else if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter(child => child != null));
  return node;
}

function button(text, onclick, className = '') {
  return el('button', {type: 'button', text, onclick, class: className});
}

function note(text, className = 'ix-note') {
  return el('p', {class: className, text});
}

/** 先頭列は見出し。セルは文字列、Node、{text, class} のいずれか。 */
function dataTable(label, headers, rows) {
  const cell = (value, index) => {
    const tag = index === 0 ? 'th' : 'td';
    const props = index === 0 ? {scope: 'row'} : {};
    if (value instanceof Node) return el(tag, props, value);
    if (value && typeof value === 'object') return el(tag, {...props, ...value});
    return el(tag, {...props, text: value ?? ''});
  };
  return el('div', {class: 'ix-scroll', tabIndex: 0, role: 'region', 'aria-label': label},
    el('table', {},
      el('thead', {}, el('tr', {}, ...headers.map(text => el('th', {scope: 'col', text})))),
      el('tbody', {}, ...rows.map(row => el('tr', {}, ...row.map(cell))))));
}

function formatNumber(value) {
  if (!Number.isFinite(value)) return '不明';
  if (Number.isInteger(value)) return value.toLocaleString('ja-JP');
  if (Math.abs(value) < 1e-4) return value.toExponential(3);
  return value.toLocaleString('ja-JP', {maximumFractionDigits: 6});
}

function formatDelta(current, baseline) {
  if (!Number.isFinite(current) || !Number.isFinite(baseline)) return {text: '不明', class: 'ix-num'};
  const delta = current - baseline;
  const noise = Math.max(Math.abs(current), Math.abs(baseline)) * 1e-12;
  if (Math.abs(delta) <= noise) return {text: '±0', class: 'ix-num'};
  return {
    text: `${delta > 0 ? '+' : '−'}${formatNumber(Math.abs(delta))}`,
    class: 'ix-num ix-changed'
  };
}

function formatPoint(point) {
  return Array.isArray(point) ? point.map(formatNumber).join(' / ') : '—';
}

function formatTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '日時不明' : date.toLocaleString('ja-JP');
}

function fileStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/* ---------- 履歴の要約 ---------- */

function fingerprint(text) {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x85ebca6b);
    b ^= b >>> 13;
  }
  return [a, b].map(part => (part >>> 0).toString(16).padStart(8, '0')).join('');
}

/** 長い文字列は、違いを判別できる識別値を付けて短くする。 */
function clip(value, limit = 100) {
  const text = value && typeof value === 'object' ? canonical(value) : String(value);
  return text.length <= limit ? text : `${text.slice(0, limit - 20)}… [${fingerprint(text)}]`;
}

/** キー順や微小な丸め誤差に左右されない文字列にする。 */
function canonical(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(Number(value.toPrecision(6))) : 'null';
  }
  if (value instanceof Blob) return JSON.stringify(`${value.name ?? ''}:${value.size}`);
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    return `[${Array.from(value, canonical).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const fields = Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`);
    return `{${fields.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function conditionText(value) {
  if (typeof value === 'boolean') return value ? 'あり' : 'なし';
  return clip(typeof value === 'string' ? value.trim() : canonical(value));
}

function digestText(digest) {
  if (digest == null || digest === '') return null;
  return clip(typeof digest === 'string' ? digest : canonical(digest));
}

function summarizeModel(model) {
  if (!model || typeof model !== 'object') return null;
  return {
    id: model.id == null ? null : clip(model.id),
    name: clip(model.name || '名称なし'),
    digest: digestText(model.digest)
  };
}

function ignoredSettings(kind, settings) {
  const ignored = new Set(['tab', 'memo']);
  const ignore = keys => keys.forEach(key => ignored.add(key));
  if (kind === 'mesh') ignore([...IMAGE_KEYS, ...VIEW_KEYS, 'other', 'selfOnly', 'compareB']);
  if (kind === 'cross') {
    ignore([...IMAGE_KEYS, ...VIEW_KEYS, 'plane', 'compareB']);
    if (settings.selfOnly) ignore(['other']);
  }
  if (kind === 'sight') {
    ignore(IMAGE_KEYS.filter(key => key !== 'preset'));
    ignore(['selfOnly', 'angleText', 'referenceName', 'plane', 'compareB']);
    if (settings.preset !== 'current') ignore(['camera']);
  }
  if (kind === 'compare') {
    const canDiff = ['ab', 'files'].includes(settings.layout);
    ignore(['other', 'selfOnly', 'plane', 'compareB']);
    if (settings.preset !== undefined && settings.preset !== 'current') ignore(['camera']);
    if (settings.layout !== 'files') ignore(['referenceName']);
    if (!canDiff) ignore(['reference']);
    if (['clay', 'wire'].includes(settings.layout)) ignore(['mode']);
    if (settings.layout === 'lights') ignore(['light']);
    if (!canDiff) ignore(['diff']);
    if (!canDiff || !settings.diff) ignore(DIFF_KEYS);
  }
  if (kind === 'detail') {
    ignore(['titleA', 'pair', 'referenceId']);
    // 細部の mode は差分の方式で、cvMode にも同じ値が入る。
    if (settings.cvMode !== undefined) ignore(['mode']);
    // Aの画像1枚だけの解析では、比較に関する条件は結果に影響しない。しきい値は単独の解析でも使う。
    // 同じAの描画違いを比べた記録では、反転や対応点、差分の条件を残す。
    if (!usesModelB(kind, settings) && settings.titleB == null) {
      const diffKeys = [...DIFF_KEYS].filter(key => key !== 'threshold');
      ignore(['titleB', 'reference', 'referenceName', 'flip', 'pointsB', ...diffKeys]);
    }
  }
  return ignored;
}

function settingLabel(key) {
  return Object.hasOwn(SETTING_LABELS, key) ? SETTING_LABELS[key] : key;
}

/** 比較先のモデルBが検査結果に影響するか。 */
function usesModelB(kind, settings) {
  if (kind === 'compare') return settings.layout === undefined || settings.layout === 'ab';
  if (kind === 'detail') {
    // titleB が null なら、Aだけを解析した記録。
    return typeof settings.compareB === 'boolean' ? settings.compareB : settings.titleB !== null;
  }
  return kind === 'vertices' && Boolean(settings.compareB);
}

/** 読み込んだ値の形が違っていても、オブジェクトだけを取り出す。 */
function objectsOf(value) {
  return (Array.isArray(value) ? value.slice(0, 100) : [value])
    .filter(item => item && typeof item === 'object');
}

/** 実際の左右・上下の角度。withCamera では注視点と表示幅も含める。 */
function angleOf(source, withCamera = false) {
  const candidates = Array.isArray(source)
    ? [{yaw: source[0], pitch: source[1]}]
    : [source.view, source.angle, source];
  const view = candidates.find(item => Number.isFinite(item?.yaw));
  if (!view) return null;
  const degrees = value => (Number.isFinite(value) ? Math.round(value * 10) / 10 : 0);
  const parts = [`左右${degrees(view.yaw)}°`, `上下${degrees(view.pitch)}°`];
  if (withCamera) {
    if (view.focus != null) parts.push(`注視点${canonical(view.focus)}`);
    if (view.span != null) parts.push(`表示幅${canonical(view.span)}`);
  }
  return parts.join('・');
}

/** 設定名ではなく、記録に残る実際の角度を順番どおりに集める。 */
function actualAngles(record, settings) {
  if (!['compare', 'sight'].includes(record.kind)) return [];
  const withCamera = record.kind === 'compare' && settings.preset === 'current';
  for (const source of [record.frames, record.angles, record.rows, record.frame]) {
    const angles = objectsOf(source).map(item => angleOf(item, withCamera)).filter(Boolean);
    if (angles.length) return [...new Set(angles)];
  }
  return [];
}

/** 比較に使った画像名を、角度との対応と順番を保って集める。 */
function referenceNames(record) {
  const namesOf = sources => sources
    .map(source => source?.referenceName)
    .filter(name => typeof name === 'string' && name.trim())
    .map(name => name.trim());
  const frames = [...objectsOf(record.frames), ...objectsOf(record.frame)];
  const assigned = frames.flatMap((frame, index) => {
    const cells = objectsOf(frame.cells).map(cell => cell.info);
    const names = [...new Set(namesOf([frame, ...objectsOf(frame.images), ...cells]))];
    if (!names.length) return [];
    const label = typeof frame.label === 'string' && frame.label.trim();
    return [`${label || angleOf(frame) || index + 1}＝${names.join('／')}`];
  });
  if (assigned.length) return assigned;
  const images = namesOf(objectsOf(record.images));
  return images.length ? images : namesOf([record.settings, record]).slice(0, 1);
}

/** モデルAを除いた検査条件。長い座標列なども短い識別値で保持する。 */
function summarizeConditions(record) {
  const settings = record.settings && typeof record.settings === 'object' && !Array.isArray(record.settings)
    ? record.settings
    : {};
  const ignored = ignoredSettings(record.kind, settings);
  const pairs = Object.keys(settings)
    .filter(key => key !== 'referenceName' && key !== 'angles' && !UNSAFE_KEYS.has(key))
    .filter(key => !ignored.has(key) && settings[key] !== undefined)
    .sort()
    .map(key => [settingLabel(key), conditionText(settings[key])]);
  if (!ignored.has('referenceName')) {
    const names = referenceNames(record);
    if (names.length) pairs.push([settingLabel('referenceName'), clip(names.join('、'))]);
  }
  const angles = actualAngles(record, settings);
  if (angles.length) pairs.push([settingLabel('angles'), clip(angles.join('、'))]);
  for (const key of RECORD_KEYS) {
    if (record[key] != null && !ignored.has(key)) {
      pairs.push([`記録：${settingLabel(key)}`, conditionText(record[key])]);
    }
  }
  if (usesModelB(record.kind, settings)) {
    const model = summarizeModel(record.models?.b);
    const modelId = model ? model.digest ?? model.id ?? model.name : 'なし';
    // 角度別の画像ファイルが比較先なら、モデルBではなくファイルの識別値を使う。
    const fileId = record.kind === 'detail' ? settings.referenceId || settings.referenceName : null;
    pairs.push([REFERENCE_LABEL, fileId ? clip(fileId) : modelId]);
  }
  return pairs;
}

/** 数値だけを {key, label, value} の一覧にする。既知項目の null は不明として残す。 */
function flatten(source, prefix = '', depth = 0) {
  if (!source || typeof source !== 'object' || depth > 3) return [];
  return Object.entries(source).flatMap(([key, value]) => {
    const label = `${prefix}${METRIC_LABELS[key] ?? key}`;
    if (typeof value === 'number' || value === null) {
      const known = value !== null || Object.hasOwn(METRIC_LABELS, key);
      if (SKIPPED_NUMBERS.has(key) || SKIPPED_OBJECTS.has(key) || !known) return [];
      return [{key, label, value: Number.isFinite(value) ? value : null}];
    }
    if (Array.isArray(value)) {
      return COUNTED_ARRAYS.has(key) ? [{key, label, value: value.length}] : [];
    }
    if (typeof value !== 'object' || SKIPPED_OBJECTS.has(key)) return [];
    return flatten(value, `${label}・`, depth + 1);
  });
}

/** 識別子や座標など、行をまたいで集計しても意味のない項目。 */
const UNAGGREGATED_KEYS = ['id', 'a', 'b', 'name', 'samples', 'bounds'];

/** 交差数の合計。行がなければ 0、読み取れない行があれば不明（null）とする。 */
function countIntersections(rows) {
  const counts = rows.map(row => row.count ?? row.hits?.length ?? row.hits);
  if (!counts.every(value => Number.isFinite(value))) return null;
  return counts.reduce((total, value) => total + value, 0);
}

function aggregateRows(rows, excluded = []) {
  const skipped = new Set([...UNAGGREGATED_KEYS, ...excluded]);
  const measurable = rows.map(row => Object.fromEntries(
    Object.entries(row ?? {}).filter(([key]) => !skipped.has(key))
  ));
  const groups = new Map();
  for (const item of measurable.flatMap(row => flatten(row))) {
    if (!groups.has(item.label)) groups.set(item.label, {key: item.key, values: []});
    groups.get(item.label).values.push(item.value);
  }
  return [...groups].map(([label, {key, values}]) => {
    const known = !values.includes(null);
    const sum = values.reduce((total, value) => total + value, 0);
    const pick = (suffix, value) => [`${label} ${suffix}`, known ? value : null];
    if (/^max|stretch$/i.test(key)) return pick('最大', values.reduce((x, y) => Math.max(x, y)));
    if (/^min/i.test(key)) return pick('最小', values.reduce((x, y) => Math.min(x, y)));
    if (/mean|average|ratio|percent|roughness/i.test(key)) return pick('平均', sum / values.length);
    return pick('合計', sum);
  });
}

function vertexMetrics(record) {
  const stats = (title, value) => ['count', 'mean', 'rms', 'max', 'over'].map(key => [
    `${title}：${key === 'count' ? '頂点数' : METRIC_LABELS[key]}`, value?.[key] ?? null
  ]);
  const pairs = stats('左右対称', record.symmetry);
  if (!record.settings?.compareB) return pairs;

  const rows = record.rows ?? [];
  const deltas = rows.map(row => row.delta).filter(Boolean);
  const count = deltas.reduce((sum, delta) => sum + delta.count, 0);
  const weighted = read => deltas.reduce((sum, delta) => sum + read(delta) * delta.count, 0) / count;
  const total = count ? {
    count,
    mean: weighted(delta => delta.mean),
    rms: Math.sqrt(weighted(delta => delta.rms ** 2)),
    max: deltas.reduce((max, delta) => Math.max(max, delta.max), 0),
    over: deltas.reduce((sum, delta) => sum + delta.over, 0)
  } : null;
  return [
    ...pairs,
    ['AとBの差：比較できたメッシュ', deltas.length],
    ['AとBの差：比較できないメッシュ', rows.length - deltas.length],
    ...stats('AとBの差', total),
    ...rows.map(row => [`${row.name || '名称なし'}：最大差`, row.delta?.max ?? null])
  ];
}

function imageMetrics(record) {
  const frames = record.frames ?? [];
  const names = [['a', 'A'], ['b', 'B']]
    .map(([key, mark]) => [record.models?.[key]?.name, mark])
    .filter(([name]) => name);
  // モデル名が見出しに入っていても、修正前後で同じ項目として比べられるようにする。
  const neutral = text => names.reduce((label, [name, mark]) => label.replaceAll(name, mark), String(text));
  const pairs = [
    ['視点数', frames.length],
    ['画像数', frames.reduce((sum, frame) => sum + (frame.images?.length ?? 0), 0)]
  ];
  frames.forEach((frame, frameIndex) => (frame.images ?? []).forEach((image, imageIndex) => {
    const angle = frame.label ?? `視点${frameIndex + 1}`;
    const title = neutral(image?.label ?? `画像${imageIndex + 1}`);
    pairs.push(...flatten(image?.metrics).map(item => [`${angle}・${title}：${item.label}`, item.value]));
  }));
  return pairs;
}

function sightMetrics(record) {
  const views = [record.rows, record.views, record.frames, record.angles]
    .find(list => Array.isArray(list) && list.some(item => Number.isFinite(item?.yaw)));
  if (!views) return aggregateRows(record.rows ?? []);
  return views.flatMap(view => flatten(view).map(item => [
    `横${formatNumber(view.yaw)}°・縦${formatNumber(view.pitch)}°：${item.label}`, item.value
  ]));
}

function collectMetrics(record) {
  const rows = Array.isArray(record.rows) ? record.rows : [];
  let pairs;
  if (record.kind === 'compare') pairs = imageMetrics(record);
  else if (record.kind === 'vertices') pairs = vertexMetrics(record);
  else if (record.kind === 'sight') pairs = sightMetrics(record);
  else if (record.kind === 'cross') {
    pairs = [
      ['検出した組・メッシュ数', rows.length],
      ['検査した組・メッシュ数', record.tested ?? null],
      ['交差数 合計', countIntersections(rows)],
      ...aggregateRows(rows, ['count', 'hits'])
    ];
  } else if (record.kind === 'mesh') {
    const meshes = rows.length ? rows : record.meshes ?? [];
    pairs = [['メッシュ数', meshes.length], ...aggregateRows(meshes)];
  } else {
    pairs = flatten(record.metrics).map(item => [item.label, item.value]);
  }
  if (record.kind !== 'compare') {
    pairs.push(...flatten(record.cvMetrics).map(item => [`画像解析：${item.label}`, item.value]));
  }
  const truncated = rows.some(row => row?.truncated) ? true : record.truncated;
  if (truncated !== undefined) {
    pairs.push([TRUNCATED_LABEL, truncated === null ? null : Number(Boolean(truncated))]);
  }

  const used = new Map();
  return pairs.slice(0, METRIC_LIMIT).map(([label, value]) => {
    const name = clip(label);
    const repeat = (used.get(name) ?? 0) + 1;
    used.set(name, repeat);
    return [repeat > 1 ? `${name}（${repeat}）` : name, Number.isFinite(value) ? value : null];
  });
}

/** 実際に比較したBの情報。細部検査で画像を差し替えた場合はファイル名だけを残す。 */
function summarizeReference(record) {
  const settings = record.settings ?? {};
  if (!usesModelB(record.kind, settings)) return null;
  if (record.kind === 'detail' && settings.referenceName) {
    return summarizeModel({name: settings.referenceName});
  }
  return summarizeModel(record.models?.b);
}

function summarize(record) {
  return {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    createdAt: record.createdAt ?? new Date().toISOString(),
    kind: String(record.kind),
    title: KINDS[record.kind] ?? clip(record.kind),
    label: clip(record.settings?.target?.trim() || '全体', 60),
    model: summarizeModel(record.models?.a),
    reference: summarizeReference(record),
    conditions: summarizeConditions(record),
    metrics: collectMetrics(record)
  };
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (![entry.id, entry.createdAt, entry.kind].every(value => typeof value === 'string')) return null;
  if (!Array.isArray(entry.conditions) || !Array.isArray(entry.metrics)) return null;
  const pairs = list => list.filter(pair => Array.isArray(pair) && typeof pair[0] === 'string');
  return {
    id: entry.id,
    createdAt: entry.createdAt,
    kind: entry.kind,
    title: clip(entry.title ?? entry.kind),
    label: clip(entry.label ?? '全体'),
    model: summarizeModel(entry.model),
    reference: summarizeModel(entry.reference),
    conditions: pairs(entry.conditions)
      .filter(([key]) => !UNSAFE_KEYS.has(key))
      .map(([key, value]) => [clip(key), clip(value)]),
    metrics: pairs(entry.metrics).slice(0, METRIC_LIMIT)
      .map(([key, value]) => [key, Number.isFinite(value) ? value : null])
  };
}

/** 以前の形式の記録からも、結果に影響しない条件を除く。 */
function relevantConditions(entry) {
  const conditions = new Map(entry.conditions.map(([key, value]) => [settingLabel(key), value]));
  const read = key => conditions.get(settingLabel(key));
  const flag = key => {
    const value = read(key);
    return value === undefined ? undefined : value !== 'なし' && value !== '';
  };
  const settings = {
    layout: read('layout'),
    preset: read('preset'),
    diff: flag('diff'),
    selfOnly: flag('selfOnly'),
    compareB: flag('compareB'),
    // Aだけの記録では titleB が保存されないため、欠落も null として扱う。
    titleB: read('titleB') === 'null' ? null : read('titleB') ?? null
  };
  for (const key of ignoredSettings(entry.kind, settings)) {
    conditions.delete(settingLabel(key));
    conditions.delete(`記録：${settingLabel(key)}`);
  }
  if (!usesModelB(entry.kind, settings)) conditions.delete(REFERENCE_LABEL);
  return conditions;
}

function changedConditions(current, baseline) {
  const now = relevantConditions(current);
  const before = relevantConditions(baseline);
  return [...new Set([...now.keys(), ...before.keys()])]
    .filter(key => now.get(key) !== before.get(key))
    .map(key => [key, before.get(key) ?? '記録なし', now.get(key) ?? '記録なし']);
}

function isPartial(entry) {
  return entry.metrics.some(([key, value]) => key === TRUNCATED_LABEL && value !== 0);
}

/** 今回 − 基準。どちらかが不明なら null。 */
function metricDelta(now, before) {
  if (!Number.isFinite(now) || !Number.isFinite(before)) return null;
  const delta = Number((now - before).toPrecision(12));
  return Number.isFinite(delta) ? delta : null;
}

function buildComparison(current, baseline) {
  const now = new Map(current.metrics);
  const before = new Map(baseline.metrics);
  const changes = changedConditions(current, baseline);
  const digests = [current.model?.digest, baseline.model?.digest];
  const describe = entry => ({
    source: entry.source ? 'file' : 'history',
    fileName: entry.source ?? null,
    createdAt: entry.createdAt,
    kind: entry.kind,
    title: entry.title,
    label: entry.label,
    model: entry.model,
    reference: entry.reference,
    partial: isPartial(entry),
    conditions: entry.conditions
  });
  return {
    type: 'inspection-comparison',
    version: 1,
    exportedAt: new Date().toISOString(),
    deltaDirection: '今回 − 基準',
    current: describe(current),
    baseline: describe(baseline),
    sameConditions: changes.length === 0,
    modelAChanged: digests.every(Boolean) ? digests[0] !== digests[1] : null,
    conditionDifferences: changes.map(([name, previous, value]) => ({
      name, baseline: previous, current: value
    })),
    metrics: [...new Set([...now.keys(), ...before.keys()])].map(name => {
      const delta = metricDelta(now.get(name), before.get(name));
      return {
        name,
        baseline: before.get(name) ?? null,
        current: now.get(name) ?? null,
        delta,
        signedDelta: delta === null ? null : `${delta > 0 ? '+' : ''}${delta}`
      };
    })
  };
}

/* ---------- 以前のJSONの読み込み ---------- */

function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isDateText(value) {
  return typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value));
}

/** 再帰処理に渡す前に、要素数と深さを反復処理で確かめる。 */
function assertBounded(root, maxNodes, maxDepth) {
  const stack = [[root, 0]];
  let count = 0;
  while (stack.length) {
    const [value, depth] = stack.pop();
    if (!value || typeof value !== 'object') continue;
    if (depth > maxDepth) throw new Error('データの階層が深すぎます。');
    const children = Object.values(value);
    count += children.length;
    if (count > maxNodes) throw new Error('データの要素が多すぎます。');
    for (const child of children) {
      if (child && typeof child === 'object') stack.push([child, depth + 1]);
    }
  }
}

function importHistoryEntry(raw) {
  if (!isPlainRecord(raw) || typeof raw.kind !== 'string' || !Object.hasOwn(KINDS, raw.kind)) return null;
  if (!isDateText(raw.createdAt)) return null;
  if (!Array.isArray(raw.conditions) || raw.conditions.length > IMPORT_MAX_CONDITIONS) return null;
  if (!Array.isArray(raw.metrics) || raw.metrics.length > METRIC_LIMIT) return null;
  const isPair = pair => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string';
  if (!raw.conditions.every(pair => isPair(pair) && typeof pair[1] === 'string')) return null;
  if (!raw.metrics.every(pair => isPair(pair) && (pair[1] === null || Number.isFinite(pair[1])))) return null;
  if (![raw.model, raw.reference].every(model => model == null || isPlainRecord(model))) return null;
  try {
    assertBounded(raw, 20000, 8);
    const entry = normalizeEntry(raw);
    if (!entry) return null;
    entry.title = KINDS[raw.kind];
    entry.metrics = entry.metrics.map(([key, value]) => [clip(key, 200), value]);
    return entry;
  } catch {
    return null;
  }
}

function importResult(raw, file) {
  const kind = raw.kind ?? (DETAIL_TYPES.has(raw.type) ? 'detail' : null);
  if (typeof kind !== 'string' || !Object.hasOwn(KINDS, kind)) throw new Error('検査の種類を確認できません。');
  const {settings, models} = raw;
  if (settings != null && !isPlainRecord(settings)) throw new Error('検査条件の形式が正しくありません。');
  if (settings?.target != null && typeof settings.target !== 'string') {
    throw new Error('検査対象の形式が正しくありません。');
  }
  if (models != null && !isPlainRecord(models)) throw new Error('モデル情報の形式が正しくありません。');
  if (![models?.a, models?.b].every(model => model == null || isPlainRecord(model))) {
    throw new Error('モデル情報の形式が正しくありません。');
  }
  assertBounded(raw, 2000000, 32);
  assertBounded([settings, models, ...RECORD_KEYS.map(key => raw[key])], 100000, 12);

  const recordedAt = [raw.createdAt, raw.exportedAt].find(isDateText);
  const createdAt = recordedAt ?? new Date(file.lastModified).toISOString();
  const entry = summarize({...raw, kind, createdAt});
  if (!entry.metrics.some(([, value]) => Number.isFinite(value))) {
    throw new Error('比較できる数値がありません。');
  }
  if (entry.conditions.length > IMPORT_MAX_CONDITIONS) throw new Error('検査条件が多すぎます。');
  entry.metrics = entry.metrics.slice(0, METRIC_LIMIT).map(([key, value]) => [clip(key, 200), value]);
  return {...entry, dateFromFile: !recordedAt};
}

/** 1ファイルを数値の要約にする。読み込んだ内容は保存しない。 */
async function readImportFile(file) {
  if (file.size > IMPORT_MAX_BYTES) {
    throw new Error(`1ファイルの上限（${IMPORT_MAX_BYTES / 1024 / 1024}MB）を超えています。`);
  }
  const text = await file.text();
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('JSONとして読み取れません。');
  }
  if (!isPlainRecord(raw) || raw.version !== 1) throw new Error('対応していない形式または版です。');

  let entries;
  let skipped = 0;
  if (raw.type === 'inspection-history') {
    if (!Array.isArray(raw.entries)) throw new Error('履歴の形式が正しくありません。');
    if (raw.entries.length > IMPORT_MAX_ENTRIES) throw new Error('履歴の件数が多すぎます。');
    entries = raw.entries.map(importHistoryEntry).filter(Boolean);
    skipped = raw.entries.length - entries.length;
    if (!entries.length) throw new Error('読み込める記録がありません。');
  } else if (raw.type === 'inspection-result' || DETAIL_TYPES.has(raw.type)) {
    entries = [importResult(raw, file)];
  } else {
    throw new Error('検査結果または検査の履歴のJSONではありません。');
  }

  const name = clip(file.name || '名称なし', 80);
  return {
    skipped,
    entries: entries.map(({dateFromFile, ...entry}) => ({
      ...entry,
      source: dateFromFile ? `${name}（日時はファイルの更新日時）` : name,
      contentKey: fingerprint(JSON.stringify([
        entry.createdAt, entry.kind, entry.label, entry.model, entry.reference, entry.conditions, entry.metrics
      ]))
    }))
  };
}

/* ---------- 履歴の保存 ---------- */

function createStore(projectKey, report) {
  const memory = new Map();
  const storageKey = () => `prism-d:inspection-history:v1:${projectKey()}`;

  function read() {
    const key = storageKey();
    if (memory.has(key)) return memory.get(key);
    let raw;
    try {
      raw = localStorage.getItem(key);
    } catch {
      memory.set(key, []);
      report('ブラウザーの保存領域を使えません。履歴はページを閉じるまで一時的に保持します。');
      return [];
    }
    if (!raw) return [];
    try {
      const saved = JSON.parse(raw).entries;
      const entries = saved.map(normalizeEntry).filter(Boolean).slice(0, HISTORY_LIMIT);
      if (entries.length < Math.min(saved.length, HISTORY_LIMIT)) {
        report('保存済みの履歴の一部を読み取れなかったため、除外しました。');
      }
      return entries;
    } catch {
      report('保存済みの履歴を読み取れませんでした。次の検査から新しく記録します。');
      return [];
    }
  }

  function write(entries) {
    const key = storageKey();
    const kept = entries.slice(0, HISTORY_LIMIT);
    try {
      localStorage.setItem(key, JSON.stringify({version: 1, entries: kept}));
      if (memory.delete(key)) report('');
    } catch {
      memory.set(key, kept);
      report('履歴をブラウザーに保存できませんでした。ページを閉じると、今回の変更は失われます。');
    }
  }

  return {read, write};
}

/* ---------- 本体 ---------- */

export function installExtras(host, api) {
  if (!document.getElementById(STYLE_ID)) {
    document.head.append(el('style', {id: STYLE_ID, text: CSS}));
  }

  const verticesButton = button('頂点比較', () => openVertices());
  verticesButton.id = 'insVertices';
  const historyButton = button('履歴', () => openHistory());
  historyButton.id = 'insHistory';
  const head = host.dialog.querySelector('.ins-head');
  const closeButton = [...head.querySelectorAll('button')].at(-1);
  if (closeButton) closeButton.before(verticesButton, historyButton);
  else head.append(verticesButton, historyButton);

  let problem = '';
  const remembered = new WeakSet();
  const store = createStore(api.projectKey, message => {
    problem = message;
    historyButton.textContent = message ? '履歴 ⚠' : '履歴';
    historyButton.title = message;
    historyButton.dataset.problem = String(Boolean(message));
  });

  function remember(record) {
    if (!record || typeof record !== 'object' || remembered.has(record)) return;
    remembered.add(record);
    try {
      store.write([summarize(record), ...store.read()]);
    } catch (error) {
      // 履歴の失敗で、成功した検査結果を失わせない。
      console.warn('検査履歴を記録できませんでした。', error);
      problem = '直前の検査を履歴に記録できませんでした。';
      historyButton.textContent = '履歴 ⚠';
      historyButton.title = problem;
      historyButton.dataset.problem = 'true';
    }
  }

  function openModal(title, opener, onClose = () => {}) {
    document.getElementById('inspection-extra')?.close();
    const body = el('div', {class: 'ix-body'});
    const dialog = el('dialog', {id: 'inspection-extra', 'aria-label': title},
      el('div', {class: 'ix-head'}, el('h2', {text: title}), button('閉じる', () => dialog.close())),
      body);
    // 既定動作は止めないため、Esc では閉じられる。
    for (const type of ['keydown', 'keypress', 'keyup']) {
      dialog.addEventListener(type, event => event.stopPropagation());
    }
    dialog.addEventListener('close', () => {
      onClose();
      dialog.remove();
      if (opener.isConnected && host.dialog.open) opener.focus();
    }, {once: true});
    document.body.append(dialog);
    dialog.showModal();
    return {dialog, body};
  }

  /* ---------- 頂点比較 ---------- */

  function selectTargets(list, filter) {
    const match = api.matchParts(list, filter);
    api.requireMatches(match, 'A');
    const parts = match.tokens.length ? match.hits : list;
    if (!parts.length) throw new Error('対象に一致するメッシュがありません。');
    return parts;
  }

  async function inspectVertices(settings, signal, showStatus) {
    // 再読み込みは表示中のデータを消すことがあるため、必要なモデルが未準備のときだけ行う。
    const ready = api.modelReady(host.a) && (!settings.compareB || api.modelReady(host.b));
    if (!ready) await host.refreshPanels?.();
    signal.throwIfAborted();
    host.requireModel();
    if (settings.compareB && !api.modelReady(host.b)) {
      throw new Error('Bのモデルが読み込まれていません。Bを表示するか、比較をオフにしてください。');
    }

    const allA = [...api.parts(host.a)];
    const targets = selectTargets(allA, settings.target);
    const run = host.createRun(settings, signal);
    const message = {kind: 'vertices', plane: settings.plane, tolerance: settings.tolerance};

    showStatus('頂点を読み取っています。');
    message.a = await api.geometry(host.a, targets.map(part => part.id));
    run.check();
    if (settings.compareB) {
      const names = new Set(targets.map(part => part.name));
      const partsB = [...api.parts(host.b)].filter(part => names.has(part.name));
      message.b = partsB.length ? await api.geometry(host.b, partsB.map(part => part.id)) : [];
      run.check();
    }

    showStatus('頂点の差を計算しています。');
    let worker;
    let answer;
    try {
      worker = await api.openWorker('./inspection-metrics.js', signal);
      answer = await worker.run(message);
    } finally {
      worker?.close();
    }
    run.check();

    // 絞り込みで片方だけ選ばれた同名メッシュも、対応が曖昧なものとして扱う。
    const nameCounts = new Map();
    for (const part of allA) nameCounts.set(part.name, (nameCounts.get(part.name) ?? 0) + 1);
    const rows = (settings.compareB ? answer.rows ?? [] : []).map(row => {
      if (!row.name) return {...row, delta: null, reason: '名称がないため対応を決められません。'};
      if (nameCounts.get(row.name) > 1) {
        return {...row, delta: null, reason: 'Aに同じ名前のメッシュが複数あります。'};
      }
      return row;
    });

    // 進行表示だけをこの画面へ向け、記録の作成は検査画面の処理を使う。
    const recorder = Object.create(host, {showProgress: {value: showStatus}});
    const record = await host.createRecord.call(recorder, run, {
      targets: targets.map(({id, name}) => ({id, name})),
      symmetry: answer.symmetry ?? null,
      rows,
      warning: answer.warning ?? ''
    });
    run.check();
    record.conditions = [
      ...record.conditions,
      `対称面：X = ${settings.plane}`,
      `許容値：${settings.tolerance}（モデル単位）`,
      `Bとの比較：${settings.compareB ? 'あり' : 'なし'}`
    ];
    return {record, run, targets};
  }

  function renderVertices({record, run, targets}, showError, dialog) {
    const statHeaders = ['頂点数', '平均', 'RMS', '最大', '許容超過', '最大差の位置（XYZ）', '対応する位置（XYZ）', '頂点番号', '確認'];
    const locate = (parts, sample, label) => button('位置を見る', () => {
      try {
        run.check();
      } catch {
        showError('検査後に表示モデルが変わりました。もう一度検査してください。');
        return;
      }
      dialog.close();
      host.guard(() => host.showPoint(parts, sample.point, label));
    });
    const statCells = (stats, parts, label) => {
      if (!stats) return statHeaders.map(() => '—');
      const {sample} = stats;
      return [
        ...['count', 'mean', 'rms', 'max', 'over'].map(key => ({text: formatNumber(stats[key]), class: 'ix-num'})),
        {text: formatPoint(sample?.point), class: 'ix-num'},
        {text: formatPoint(sample?.other), class: 'ix-num'},
        {text: sample ? formatNumber(sample.index) : '—', class: 'ix-num'},
        sample && parts.length ? locate(parts, sample, label) : '—'
      ];
    };

    const nodes = [note(record.conditions.join('　'))];
    if (record.warning) nodes.push(note(record.warning, 'ix-warning'));
    nodes.push(
      el('h3', {text: '左右対称との差'}),
      note('選択したAの全頂点を左右反転し、最も近いAの頂点までの距離を測ります。単位はモデル単位です。'),
      dataTable('左右対称との差', ['範囲', ...statHeaders], [
        [`選択した${targets.length}メッシュ`, ...statCells(record.symmetry, targets, '左右対称との最大差')]
      ])
    );
    if (record.settings.compareB) {
      const skipped = record.rows.filter(row => !row.delta).length;
      const rows = [...record.rows].sort((x, y) => (y.delta?.max ?? -1) - (x.delta?.max ?? -1));
      nodes.push(
        el('h3', {text: 'AとBの同じ頂点の差'}),
        note('名前、頂点数、三角形の並びが一致するメッシュだけを比較します。')
      );
      if (skipped) nodes.push(note(`${skipped}メッシュは比較できませんでした。理由は表を確認してください。`, 'ix-warning'));
      nodes.push(rows.length
        ? dataTable('AとBの頂点の差', ['メッシュ', '状態', ...statHeaders], rows.map(row => [
          row.name || '名称なし',
          row.delta ? '比較済み' : row.reason || '比較できませんでした。',
          ...statCells(row.delta, targets.filter(part => part.id === row.id), `${row.name}：AとBの最大差`)
        ]))
        : note('比較結果がありません。', 'ix-warning'));
    }
    nodes.push(el('div', {class: 'ix-actions'}, button('結果をJSONで保存', () => {
      try {
        api.download(api.jsonBlob(record), `inspection-vertices-${fileStamp()}.json`);
      } catch (error) {
        showError(`保存できませんでした。${error?.message ?? ''}`);
      }
    })));
    return nodes;
  }

  function openVertices() {
    let controller = null;
    const {dialog, body} = openModal('頂点比較', verticesButton, () => controller?.abort());

    const target = el('input', {type: 'text', placeholder: '空欄で全体', autocomplete: 'off'});
    const plane = el('input', {type: 'number', step: 'any', value: '0'});
    const tolerance = el('input', {type: 'number', step: 'any', min: '0', value: '0.0001'});
    const compareB = el('input', {type: 'checkbox'});
    const start = button('検査する', () => execute(), 'ix-primary');
    const cancel = button('中止', () => controller?.abort());
    const status = el('div', {role: 'status', 'aria-live': 'polite'});
    const results = el('div');
    cancel.disabled = true;
    target.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) execute();
    });

    const showStatus = text => status.replaceChildren(...(text ? [note(text)] : []));
    const showError = text => {
      status.replaceChildren(note(text, 'ix-error'));
      status.scrollIntoView({block: 'nearest'});
    };

    body.append(
      el('div', {class: 'ix-form'},
        el('label', {class: 'ix-wide'}, '対象メッシュ（A）', target),
        el('label', {}, '対称面のX座標', plane),
        el('label', {}, '許容値（モデル単位）', tolerance),
        el('label', {class: 'ix-check'}, compareB, 'Bとも比較する'),
        start, cancel),
      note('数値はモデル単位で、ミリメートルではありません。モデルの形や表示は変更しません。'),
      status, results
    );

    try {
      target.value = host.readForm()?.target ?? '';
      compareB.disabled = !api.modelReady(host.b);
      compareB.checked = !compareB.disabled;
      if (hostBusy()) showStatus('ほかの検査または書き出しを実行中です。終わってから検査してください。');
      else if (compareB.disabled) showStatus('Bにモデルがないため、左右対称だけを検査します。');
    } catch (error) {
      showError(error?.message ?? '検査の準備ができませんでした。');
    }

    function hostBusy() {
      return Boolean(host.controller || host.exporting);
    }

    function setRunning(running) {
      for (const field of [target, plane, tolerance, start]) field.disabled = running;
      compareB.disabled = running || !api.modelReady(host.b);
      cancel.disabled = !running;
    }

    async function execute() {
      if (controller) return;
      if (hostBusy()) {
        return showError('ほかの検査または書き出しを実行中です。終わってからもう一度お試しください。');
      }
      const settings = {
        tab: 'vertices',
        target: target.value.trim(),
        plane: plane.valueAsNumber,
        tolerance: tolerance.valueAsNumber,
        compareB: compareB.checked
      };
      if (!Number.isFinite(settings.plane)) return showError('対称面のX座標を数値で入力してください。');
      if (!Number.isFinite(settings.tolerance) || settings.tolerance < 0) {
        return showError('許容値は0以上の数値で入力してください。');
      }

      const current = new AbortController();
      controller = current;
      setRunning(true);
      results.replaceChildren();
      showStatus('検査を準備しています。');
      try {
        const result = await inspectVertices(settings, current.signal, showStatus);
        remember(result.record);
        results.replaceChildren(...renderVertices(result, showError, dialog));
        if (problem) status.replaceChildren(note(`検査が完了しました。${problem}`, 'ix-warning'));
        else showStatus('検査が完了し、履歴に保存しました。');
      } catch (error) {
        if (current.signal.aborted) showStatus('検査を中止しました。');
        else showError(error?.message || '検査に失敗しました。');
      } finally {
        controller = null;
        setRunning(false);
      }
    }
  }

  /* ---------- 履歴 ---------- */

  function openHistory() {
    const {body} = openModal('検査の履歴', historyButton);
    let entries = [];
    // 読み込んだ記録はこの画面を開いている間だけ保持する。
    const imported = [];
    let importCount = 0;
    const currentSelect = el('select', {onchange: () => chooseCurrent()});
    const baselineSelect = el('select', {onchange: () => render()});
    const notice = el('div', {role: 'status'});
    const results = el('div');
    const exportButton = button('履歴をJSONで保存', () => {
      try {
        api.download(api.jsonBlob({
          type: 'inspection-history', version: 1, exportedAt: new Date().toISOString(), entries
        }), `inspection-history-${fileStamp()}.json`);
      } catch (error) {
        notice.replaceChildren(note(`保存できませんでした。${error?.message ?? ''}`, 'ix-error'));
      }
    });
    const compareButton = button('差分をJSONで保存', () => {
      const current = find(currentSelect.value);
      const baseline = find(baselineSelect.value);
      if (!current || !baseline) return;
      try {
        api.download(
          api.jsonBlob(buildComparison(current, baseline)),
          `inspection-comparison-${fileStamp()}.json`
        );
      } catch (error) {
        notice.replaceChildren(note(`差分を保存できませんでした。${error?.message ?? ''}`, 'ix-error'));
      }
    });
    const fileInput = el('input', {
      type: 'file',
      accept: '.json,application/json',
      multiple: true,
      hidden: true,
      onchange: () => {
        const files = Array.from(fileInput.files ?? []);
        fileInput.value = '';
        if (files.length) importFiles(files);
      }
    });
    const importButton = button('以前のJSONを読み込む', () => fileInput.click());
    const removeButton = button('今回の記録を削除', () => {
      const entry = find(currentSelect.value);
      if (!entry || !window.confirm(`${optionText(entry)}\nこの記録を履歴から削除しますか？`)) return;
      store.write(store.read().filter(item => item.id !== entry.id));
      load();
    }, 'ix-danger');

    body.append(
      el('div', {class: 'ix-form'},
        el('label', {class: 'ix-wide'}, '今回の記録', currentSelect),
        el('label', {class: 'ix-wide'}, '基準にする記録', baselineSelect)),
      el('div', {class: 'ix-actions'}, importButton, fileInput, compareButton, exportButton, removeButton),
      note('読み込んだJSONは基準としてのみ使います。この画面を閉じると消え、履歴には保存されません。'),
      note(`直近${HISTORY_LIMIT}件の数値の要約だけを、このブラウザーに保存します。モデルや画像は保存しません。`),
      notice, results
    );

    const find = id => [...entries, ...imported].find(entry => entry.id === id);
    const optionText = entry => [
      ...(entry.source ? [`ファイル：${entry.source}`] : []),
      formatTime(entry.createdAt), entry.title, entry.label, entry.model?.name ?? 'モデル不明'
    ].join('｜');

    async function importFiles(files) {
      const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
      if (files.length > IMPORT_MAX_FILES || totalBytes > IMPORT_MAX_TOTAL_BYTES) {
        notice.replaceChildren(note(
          `一度に読み込めるのは${IMPORT_MAX_FILES}ファイル、合計${IMPORT_MAX_TOTAL_BYTES / 1024 / 1024}MBまでです。`,
          'ix-error'
        ));
        return;
      }
      importButton.disabled = true;
      notice.replaceChildren(note('JSONを読み込んでいます。'));
      const messages = [];
      let added = 0;
      let duplicated = 0;
      try {
        for (const file of files) {
          try {
            const result = await readImportFile(file);
            const known = new Set(imported.map(entry => entry.contentKey));
            const fresh = result.entries.filter(entry => !known.has(entry.contentKey));
            if (imported.length + fresh.length > IMPORT_MAX_ENTRIES) {
              throw new Error(`読み込める記録は合計${IMPORT_MAX_ENTRIES}件までです。`);
            }
            for (const entry of fresh) {
              importCount += 1;
              imported.push({...entry, id: `file:${importCount}`});
            }
            added += fresh.length;
            duplicated += result.entries.length - fresh.length;
            if (result.skipped) {
              messages.push(note(
                `${clip(file.name, 80)}：形式が正しくない${result.skipped}件を除きました。`, 'ix-warning'
              ));
            }
          } catch (error) {
            messages.push(note(
              `${clip(file.name, 80)}：読み込めませんでした。${error?.message ?? ''}`, 'ix-error'
            ));
          }
        }
        if (duplicated) messages.unshift(note(`読み込み済みの${duplicated}件は追加しませんでした。`));
        if (added) {
          messages.unshift(note(
            `${added}件を読み込みました。「基準にする記録」から選んでください。今回と同じ種類の検査だけが表示されます。`
          ));
          chooseCurrent(baselineSelect.value);
        }
        notice.replaceChildren(...messages);
      } finally {
        importButton.disabled = false;
      }
    }

    function load() {
      entries = store.read();
      currentSelect.replaceChildren(...entries.map(entry => (
        el('option', {value: entry.id, text: optionText(entry)})
      )));
      for (const control of [currentSelect, baselineSelect, exportButton, removeButton]) {
        control.disabled = !entries.length;
      }
      notice.replaceChildren(...(problem ? [note(problem, 'ix-warning')] : []));
      chooseCurrent();
    }

    /** keep を渡すと、選べる場合に限り基準の選択を維持する。 */
    function chooseCurrent(keep = null) {
      const current = find(currentSelect.value);
      const saved = [];
      const external = [];
      const available = new Set(['']);
      let previous = '';
      if (current) {
        const position = entries.indexOf(current);
        const conditionState = same => (same ? '同じ条件' : '条件が異なる');
        entries.forEach((entry, index) => {
          if (entry === current || entry.kind !== current.kind) return;
          const same = !changedConditions(current, entry).length;
          if (same && index > position && !previous) previous = entry.id;
          available.add(entry.id);
          saved.push(el('option', {
            value: entry.id, text: `${conditionState(same)}｜${optionText(entry)}`
          }));
        });
        for (const entry of imported) {
          if (entry.kind !== current.kind) continue;
          const isCurrent = Date.parse(entry.createdAt) === Date.parse(current.createdAt);
          const same = !changedConditions(current, entry).length;
          if (!isCurrent) available.add(entry.id);
          external.push(el('option', {
            value: entry.id,
            disabled: isCurrent,
            text: `${isCurrent ? '今回と同じ記録' : conditionState(same)}｜${optionText(entry)}`
          }));
        }
      }
      baselineSelect.replaceChildren(
        el('option', {value: '', text: '選択なし'}),
        ...(saved.length ? [el('optgroup', {label: 'このブラウザーの履歴'}, ...saved)] : []),
        ...(external.length ? [el('optgroup', {label: '読み込んだファイル（一時的）'}, ...external)] : [])
      );
      baselineSelect.value = keep !== null && available.has(keep) ? keep : previous;
      render();
    }

    function card(title, entry) {
      const model = entry.model;
      return el('div', {class: 'ix-card'},
        el('strong', {text: entry.source ? `${title}（読み込んだファイル）` : title}),
        entry.source ? el('div', {text: `ファイル：${entry.source}`}) : null,
        el('div', {text: `${formatTime(entry.createdAt)}　${entry.title}`}),
        el('div', {text: `対象：${entry.label}`}),
        el('div', {text: `A：${model?.name ?? '不明'}（識別値 ${model?.digest?.slice(0, 12) ?? '不明'}）`}),
        el('div', {text: `B：${entry.reference?.name ?? 'なし'}`}));
    }

    function warnings(current, baseline) {
      const nodes = [];
      const changes = changedConditions(current, baseline);
      const others = changes.filter(([key]) => key !== REFERENCE_LABEL);
      if (Date.parse(baseline.createdAt) > Date.parse(current.createdAt)) {
        nodes.push(note('基準のほうが今回より新しい記録です。差の向きに注意してください。', 'ix-warning'));
      }
      if (others.length < changes.length) {
        nodes.push(note('比較先Bが変わっています。差にはBの変更による影響も含まれます。', 'ix-warning'));
      }
      if (others.length) {
        nodes.push(note(
          `検査条件が異なります（${others.map(([key]) => key).join('、')}）。数値の差をモデルの変化とは判断できません。`,
          'ix-warning'
        ));
      }
      if (changes.length) {
        nodes.push(dataTable('異なる条件', ['条件', '基準', '今回'], changes));
      }
      if (isPartial(current) || isPartial(baseline)) {
        nodes.push(note('打ち切られた、または完了を確認できない検査が含まれます。件数の減少を改善とは判断できません。', 'ix-warning'));
      }
      const digests = [current.model?.digest, baseline.model?.digest];
      if (!digests.every(Boolean)) nodes.push(note('モデルAの識別値が不明なため、内容が変わったかは判定できません。'));
      else if (digests[0] === digests[1]) nodes.push(note('モデルAの内容は基準と同じです。'));
      else nodes.push(note('モデルAの内容が基準から変わっています。'));
      return nodes;
    }

    function render() {
      const current = find(currentSelect.value);
      const baseline = find(baselineSelect.value);
      compareButton.disabled = !current || !baseline;
      if (!current) {
        results.replaceChildren(note('履歴はまだありません。検査が成功すると自動で記録します。'));
        return;
      }
      const now = new Map(current.metrics);
      const before = new Map(baseline?.metrics ?? []);
      const keys = [...new Set([...now.keys(), ...before.keys()])];
      const number = value => ({text: formatNumber(value), class: 'ix-num'});
      const nodes = [el('div', {class: 'ix-cards'},
        baseline ? card('基準', baseline) : null, card('今回', current))];
      if (baseline) nodes.push(...warnings(current, baseline));
      else nodes.push(note('基準は選ばれていません。同じ条件の以前の記録があれば自動で選びます。'));

      nodes.push(el('h3', {text: baseline ? '数値の差（今回 − 基準）' : '今回の数値'}));
      if (!keys.length) nodes.push(note('比較できる数値はありません。'));
      else if (baseline) {
        nodes.push(dataTable('数値の差', ['項目', '基準', '今回', '差'], keys.map(key => [
          key, number(before.get(key)), number(now.get(key)), formatDelta(now.get(key), before.get(key))
        ])));
      } else {
        nodes.push(dataTable('今回の数値', ['項目', '今回'], keys.map(key => [key, number(now.get(key))])));
      }
      nodes.push(
        el('h3', {text: '今回の検査条件'}),
        dataTable('今回の検査条件', ['条件', '値'], current.conditions),
        note('増減だけで良否は決まりません。実際の表示も確認してください。')
      );
      results.replaceChildren(...nodes);
    }

    load();
  }

  return remember;
}
