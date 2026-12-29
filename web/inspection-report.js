import { zipSync, strToU8 } from './node_modules/three/examples/jsm/libs/fflate.module.js';

const LIMITS = {
  steps: 64, imagesPerStep: 64, imageChars: 120e6, dataChars: 16e6,
  outputBytes: 380e6, rawChars: 200000, csvRows: 100000, tables: 40, depth: 6,
};
const KINDS = {
  compare: '新旧比較', three: '三面比較(資料・旧・新)', layers: '材質レイヤー', measure: '隙間計測',
  silhouette: '輪郭比較', occlusion: '隠れ検査', collision: '貫通検査', surface: '表面検査',
  mesh: 'メッシュ検査', vertices: '頂点比較', lines: '線の検査',
  vrmRules: 'VRMの決まり', vrmSprings: 'VRMの揺れの安定', vrmClip: 'VRMの突き抜け',
};
const FIELDS = {
  kind: '検査種別', label: '名称', target: '対象部品(A)', other: '相手部品(A内)', targetB: '対象部品(B)',
  material: '材質の絞り込み', view: 'カメラ', size: '画像サイズ(px)', mode: '表示モード', modes: '表示モード一覧',
  light: '照明', axis: '計測軸', roi: '検査範囲 ROI(px)', threshold: 'しきい値', toleranceMm: '許容差(mm)',
  samples: 'サンプル数', textureSize: 'テクスチャサイズ(px)', alignment: '位置合わせ', pointsA: '基準点(A)',
  pointsB: '基準点(B)', cvMode: '画像解析モード', useB: 'モデルBの使用', selfOnly: '自己貫通のみ',
  config: 'VRMの検査の設定',
};
const STYLE = `
@page { size: A4 landscape; margin: 11mm; }
* { box-sizing: border-box; }
body { margin: 0 auto; padding: 24px; max-width: 1180px; color: #20242c; background: #fff;
  font: 13px/1.65 "Yu Gothic UI", "Hiragino Sans", "Noto Sans JP", sans-serif; }
h1 { margin: 0 0 4px; font-size: 24px; }
h2 { margin: 0 0 10px; padding: 6px 12px; font-size: 17px; border-left: 5px solid #4b6a9b; background: #eef2f8; }
h3 { margin: 14px 0 6px; font-size: 14px; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 4px 8px; border: 1px solid #cbd2dd; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
th { background: #f5f7fa; font-weight: 600; }
td.num { text-align: right; font-variant-numeric: tabular-nums; }
section { margin-top: 28px; }
.note { padding: 8px 12px; border: 1px solid #cbd2dd; background: #fafbfc; }
.warn { margin: 10px 0; padding: 8px 12px 8px 30px; border: 1px solid #d9a441; background: #fff8e8; }
.images { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; margin: 12px 0; }
figure { margin: 0; border: 1px solid #cbd2dd; break-inside: avoid; }
figure img { display: block; width: 100%; max-height: 150mm; object-fit: contain; background: #f0f1f3; }
figcaption { padding: 5px 9px; font-weight: 600; }
.cols { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; align-items: start; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 11px; }
code { font-size: 11px; overflow-wrap: anywhere; }
@media print {
  body { padding: 0; max-width: none; font-size: 10.5px; }
  section.step { break-before: page; margin-top: 0; }
  tr, .warn { break-inside: avoid; }
  h2, h3 { break-after: avoid; }
  * { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
}`;

const list = (value) => (Array.isArray(value) ? value : []);
const isObject = (value) => value !== null && typeof value === 'object';
const pad = (number) => String(number).padStart(2, '0');
const imagePath = (step, image) => `images/step-${pad(step + 1)}_image-${pad(image + 1)}.png`;
const escapeHtml = (value) => String(value ?? '')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
  .replace(/[&<>"'`]/g, (char) => `&#${char.charCodeAt(0)};`);

// 型付き配列は通常の配列にし、参照画像の本体は記録に含めない。
function replacer(key, value) {
  if (key === 'reference' && typeof value === 'string' && value.startsWith('data:')) return undefined;
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) return Array.from(value);
  return value;
}

function formatValue(value) {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'はい' : 'いいえ';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '—';
    return String(Number.isInteger(value) ? value : Number(value.toPrecision(6)));
  }
  return isObject(value) ? JSON.stringify(value, replacer) : String(value);
}

function checkPng(url) {
  const match = typeof url === 'string' && /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
  if (!match || match[1].length % 4 !== 0 || !match[1].startsWith('iVBORw0KGgo')) {
    throw new Error('レポートに不正なPNG画像が含まれています。');
  }
  return match[1];
}

function validate(report) {
  if (report?.type !== 'prism-inspection-set' || report.version !== 1 || !Array.isArray(report.steps)) {
    throw new Error('対応していない検査レポートです。');
  }
  if (report.steps.length > LIMITS.steps) throw new Error(`検査は${LIMITS.steps}件までです。`);
  let imageChars = 0;
  for (const step of report.steps) {
    if (!isObject(step)) throw new Error('検査結果の形式が正しくありません。');
    if (list(step.images).length > LIMITS.imagesPerStep) throw new Error('1件の検査に含まれる画像が多すぎます。');
    for (const image of list(step.images)) {
      imageChars += String(image?.url ?? '').length;
      if (imageChars > LIMITS.imageChars) throw new Error('画像の合計サイズが上限を超えています。');
      checkPng(image?.url);
    }
  }
  const text = JSON.stringify({ ...report, steps: report.steps.map((step) => ({ ...step, images: [] })) }, replacer);
  if (text.length > LIMITS.dataChars) throw new Error('検査データの合計サイズが上限を超えています。');
}

function toBase64(bytes) {
  if (bytes.length > LIMITS.outputBytes) throw new Error('出力ファイルのサイズが上限を超えています。');
  const parts = [];
  const chunk = 24573; // 3の倍数なので、連結しても途中にパディングが入らない。
  for (let i = 0; i < bytes.length; i += chunk) {
    parts.push(btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))));
  }
  return parts.join('');
}

function fromBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function table(headers, rows) {
  const cell = (value) => `<td${typeof value === 'number' ? ' class="num"' : ''}>${escapeHtml(formatValue(value))}</td>`;
  const head = headers.map((header) => `<th scope="col">${escapeHtml(header)}</th>`).join('');
  const body = rows.map((row) => `<tr>${row.map(cell).join('')}</tr>`).join('');
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function conditionRows(step) {
  const keys = [...new Set([...Object.keys(FIELDS), ...Object.keys(step)])];
  return keys.filter((key) => step[key] !== undefined && step[key] !== null && key !== 'reference').map((key) => {
    let value = step[key];
    if (key === 'kind') value = KINDS[value] ?? value;
    if (key === 'view' && isObject(value)) {
      const focus = list(value.focus).map(formatValue).join(', ') || '—';
      value = `ヨー ${formatValue(value.yaw)}° / ピッチ ${formatValue(value.pitch)}° / 注視点 [${focus}] / 表示幅 ${formatValue(value.span)}`;
    }
    if (key === 'roi' && Array.isArray(value)) value = `x, y, 幅, 高さ = ${value.map(formatValue).join(', ')}`;
    if (key === 'config' && isObject(value)) {
      const text = JSON.stringify(value);
      value = text.length > 1500 ? `${text.slice(0, 1500)}…(全文は生データ)` : text;
    }
    return [FIELDS[key] ?? key, formatValue(value)];
  });
}

const stepTitle = (step) => step?.label || KINDS[step?.kind] || step?.kind || '名称なし';

function stepHtml(result, index, compact) {
  const step = result.step ?? {};
  const metrics = list(result.rows).map((row) => [row?.label, row?.value, row?.unit ?? '']);
  const warnings = list(result.warnings).map((text) => `<li>${escapeHtml(text)}</li>`).join('');
  const images = list(result.images).map((image, i) => {
    const label = escapeHtml(image.label || `画像 ${i + 1}`);
    const src = compact ? imagePath(index, i) : `data:image/png;base64,${checkPng(image.url)}`;
    return `<figure><figcaption>${label}</figcaption><img alt="${label}" src="${src}"></figure>`;
  }).join('');
  let raw = JSON.stringify({ step, rows: result.rows, data: result.data }, replacer, 2);
  if (raw.length > LIMITS.rawChars) raw = `${raw.slice(0, LIMITS.rawChars)}\n…以降は省略しました。全データはJSON形式で出力してください。`;
  return `<section class="step"><h2>${index + 1}. ${escapeHtml(stepTitle(step))}</h2>
${warnings ? `<ul class="warn">${warnings}</ul>` : ''}
${images ? `<div class="images">${images}</div>` : '<p>画像はありません。</p>'}
<div class="cols"><div><h3>計測値</h3>${metrics.length ? table(['項目', '値', '単位'], metrics) : '<p>計測値はありません。</p>'}</div>
<div><h3>検査条件</h3>${table(['条件', '設定'], conditionRows(step))}</div></div>
<details><summary>生データを表示</summary><pre>${escapeHtml(raw)}</pre></details></section>`;
}

function reportHtml(report, compact = false) {
  const date = new Date(report.createdAt);
  const created = Number.isNaN(date.getTime()) ? formatValue(report.createdAt)
    : date.toLocaleString('ja-JP', { dateStyle: 'long', timeStyle: 'medium' });
  const { a, b } = report.models ?? {};
  const models = [['A(現行・試作)', a], ['B(旧版・基準)', b]].map(([slot, model]) => (
    [slot, model?.name ?? '未使用', model?.id, model?.digest]));
  const kinds = [...new Set(report.steps.map(({ step }) => KINDS[step?.kind] ?? step?.kind ?? '不明'))];
  const vrmNote = report.steps.some(({ step }) => String(step?.kind).startsWith('vrm'))
    ? 'VRMの工程の「判定」は、工程の設定に書いた基準に当てはめた結果です。' : '';
  const imageCount = report.steps.reduce((sum, step) => sum + list(step.images).length, 0);
  const summary = report.steps.map((result, i) => [
    i + 1, stepTitle(result.step), KINDS[result.step?.kind] ?? result.step?.kind,
    result.step?.target || '全体', list(result.images).length, list(result.warnings).length,
  ]);
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${compact ? "'self' file:" : 'data:'}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(report.name || '検査レポート')}</title><style>${STYLE}</style></head><body>
<header><h1>${escapeHtml(report.name || '検査レポート')}</h1>
<p>作成日時: ${escapeHtml(created)} / レポートID: <code>${escapeHtml(report.id)}</code></p>
<p>検査範囲: ${report.steps.length}件・画像${imageCount}枚(${escapeHtml(kinds.join('、') || 'なし')})</p>
<p class="note">このレポートは確認作業の補助資料です。合否や承認を示すものではありません。記載した角度・範囲・条件以外は検査していません。${vrmNote}</p></header>
<section><h2>対象モデル</h2>${table(['区分', '名称', 'モデルID', 'ダイジェスト'], models)}</section>
<section><h2>検査一覧</h2>${table(['番号', '名称', '種別', '対象', '画像数', '警告数'], summary)}</section>
${report.steps.map((result, i) => stepHtml(result, i, compact)).join('\n')}
</body></html>`;
}

// 数値以外で数式として解釈され得るセルは、先頭に引用符を付けて文字列にする。
function csvCell(value) {
  if (value === null || value === undefined) return '""';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '""';
  let text = isObject(value) ? JSON.stringify(value, replacer) : String(value);
  if (/^[\s\u0000-\u001f\ufeff]*[=+\-@＝＋－＠]/.test(text) || /^[\t\r\n]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function toCsv(headers, rows) {
  const lines = [headers, ...rows.slice(0, LIMITS.csvRows)].map((row) => row.map(csvCell).join(','));
  if (rows.length > LIMITS.csvRows) lines.push(csvCell(`以降${rows.length - LIMITS.csvRows}行を省略(全データはreport.json)`));
  return strToU8(`\ufeff${lines.join('\r\n')}\r\n`);
}

// 同じ階層の配列(before / after など)は列として並べ、オブジェクト配列は項目ごとの列にする。
function collectTables(value, path = 'data', depth = 0, tables = []) {
  if (!isObject(value) || depth > LIMITS.depth || tables.length >= LIMITS.tables) return tables;
  if (Array.isArray(value)) {
    if (!value.length) return tables;
    const keys = [...new Set(value.slice(0, 1000).flatMap((row) => (isObject(row) ? Object.keys(row) : [])))].slice(0, 200);
    const headers = keys.length ? ['番号', ...keys] : ['番号', '値'];
    const rows = value.map((row, i) => [i, ...(keys.length ? keys.map((key) => row?.[key]) : [row])]);
    tables.push({ path, headers, rows });
    return tables;
  }
  const entries = Object.entries(value);
  const columns = entries.filter(([, item]) => Array.isArray(item) && item.length && !item.some(isObject));
  if (columns.length) {
    const length = columns.reduce((max, [, item]) => Math.max(max, item.length), 0);
    const rows = Array.from({ length }, (_, i) => [i, ...columns.map(([, item]) => item[i])]);
    tables.push({ path, headers: ['番号', ...columns.map(([key]) => key)], rows });
  }
  const used = new Set(columns.map(([key]) => key));
  for (const [key, item] of entries) if (!used.has(key)) collectTables(item, `${path}.${key}`, depth + 1, tables);
  return tables;
}

function reportZip(report, json, compact = false) {
  const files = { 'report.html': [strToU8(reportHtml(report, compact)), { level: 1 }], 'report.json': [strToU8(json), { level: 1 }] };
  report.steps.forEach((result, i) => {
    const prefix = `step-${pad(i + 1)}`;
    list(result.images).forEach((image, n) => {
      files[imagePath(i, n)] = [fromBase64(checkPng(image.url)), { level: 0 }];
    });
    const metrics = list(result.rows).map((row) => [row?.label, row?.value, row?.unit]);
    files[`csv/${prefix}_metrics.csv`] = [toCsv(['項目', '値', '単位'], metrics), { level: 1 }];
    const data = JSON.parse(JSON.stringify(result.data ?? {}, replacer));
    collectTables(data).slice(0, LIMITS.tables).forEach(({ path, headers, rows }, n) => {
      files[`csv/${prefix}_profile-${pad(n + 1)}.csv`] = [toCsv([...headers, `出典: ${path}`], rows), { level: 1 }];
    });
  });
  const total = Object.values(files).reduce((sum, [bytes]) => sum + bytes.length, 0);
  if (total > LIMITS.outputBytes) throw new Error('ZIPの合計サイズが上限を超えています。');
  return zipSync(files);
}

const exportId = (report) => String(report.id ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || 'export';

// 画像の実体は images/ の1組だけにし、HTMLとJSONからは相対パスで参照する。
function compactJson(report) {
  const steps = report.steps.map((step, i) => ({
    ...step, images: list(step.images).map((image, n) => ({ ...image, url: imagePath(i, n) })),
  }));
  return JSON.stringify({ ...report, steps }, replacer, 2);
}

// inspection-zip-worker.js と、Workerを使えない場合の代替処理で共用する。
export async function makeZipExport(report, format) {
  if (format !== 'compact') return makeExport(report, 'zip');
  validate(report);
  const base64 = toBase64(reportZip(report, compactJson(report), true));
  return { name: `inspection-report-${exportId(report)}-compact.zip`, mime: 'application/zip', base64 };
}

const WORKER_READY_TIMEOUT = 10000;
const WORKER_JOB_TIMEOUT = 120000;

// Workerを利用できない場合はnullを返す。検証エラーなど処理自体の失敗は例外にする。
async function exportInWorker(report, format) {
  let worker;
  try {
    worker = new Worker(new URL('./inspection-zip-worker.js', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
  let timer;
  let ready = false;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => resolve(null), WORKER_READY_TIMEOUT);
      worker.onerror = (event) => {
        event.preventDefault();
        resolve(null);
      };
      worker.onmessageerror = () => resolve(null);
      worker.onmessage = ({ data }) => {
        if (ready) {
          if (data?.result) resolve(data.result);
          else reject(new Error(data?.error || 'ZIPの作成に失敗しました。'));
          return;
        }
        if (data?.result || data?.error) {
          resolve(null);
          return;
        }
        ready = true;
        clearTimeout(timer);
        timer = setTimeout(() => reject(new Error('ZIPの作成が時間内に完了しませんでした。')), WORKER_JOB_TIMEOUT);
        try {
          worker.postMessage({ report, format });
        } catch {
          resolve(null);
        }
      };
    });
  } finally {
    clearTimeout(timer);
    worker.onmessage = worker.onmessageerror = worker.onerror = null;
    worker.terminate();
  }
}

export async function exportReportAsync(report, format = 'html') {
  if (!['html', 'json', 'zip', 'compact'].includes(format)) throw new Error('出力形式は html・json・zip・compact から選んでください。');
  if (format === 'html' || format === 'json') return makeExport(report, format);
  return (await exportInWorker(report, format)) ?? makeZipExport(report, format);
}

export async function makeExport(report, format = 'html') {
  if (!['html', 'json', 'zip'].includes(format)) throw new Error('出力形式は html・json・zip から選んでください。');
  validate(report);
  const id = exportId(report);
  const name = `inspection-report-${id}.${format}`;
  if (format === 'html') return { name, mime: 'text/html;charset=utf-8', base64: toBase64(strToU8(reportHtml(report))) };
  const json = JSON.stringify(report, replacer, 2);
  if (format === 'json') return { name, mime: 'application/json', base64: toBase64(strToU8(json)) };
  return { name, mime: 'application/zip', base64: toBase64(reportZip(report, json)) };
}
