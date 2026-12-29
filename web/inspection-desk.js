import { clearFastCache } from './inspection-fast.js';

const MAX_STEPS = 64;
const MAX_RESULTS = 5;
const TIMES = {
  render: '描画', encode: '画像の変換', worker: '解析（ワーカー）',
  poolHit: '描画資源の再利用', poolMiss: '描画資源の新規作成',
};
const REASONS = {
  new: '初回', changed: 'モデルや表示状態の変化', evicted: '容量の上限で破棄済み', digest: 'モデルの照合値なし',
  renderer: '描画環境を確認できない', state: '状態を確認できない', hash: '照合値を計算できない',
  bypass: '全件の再検査のため再利用なし',
};
const MODES = { color: '通常', clay: '無地', wire: 'ワイヤー', albedo: '塗りのみ', grid: '格子', mask: 'マスク', normal: '法線マップ', relief: '凹凸だけ' };
const DEFAULT_LAYERS = ['color', 'clay', 'albedo', 'grid'];
const LIGHTS = { normal: '通常光', bright: '強い光', weak: '弱い光', left: '左から', right: '右から' };
const CV_MODES = {
  '': '指定なし', edges: '輪郭線', overlay: '重ね合わせ', distance: '輪郭の距離', curve: '曲線',
  color: '色の差', flow: '流れ', detail: '細部',
};

const FIELDS = {
  target: { group: 'target', label: '対象パーツ', type: 'text', list: 'a', hint: '空欄はすべて' },
  other: { group: 'target', label: '相手パーツ（A内）', type: 'text', list: 'a', hint: '同じモデル内の別パーツ（幅の測定では空欄）' },
  targetB: { group: 'target', label: '旧版Bの対象', type: 'text', list: 'b', hint: '空欄は対象パーツと同じ' },
  material: { group: 'target', label: '材質で絞り込み', type: 'text', list: 'materials', hint: '材質名の一部' },
  mode: { group: 'look', label: '表示方法', type: 'select', options: MODES, initial: 'color' },
  modes: { group: 'look', label: '出力する表示', type: 'modes' },
  light: { group: 'look', label: '照明', type: 'select', options: LIGHTS, initial: 'normal' },
  size: { group: 'look', label: '画像サイズ（px）', type: 'number', min: 256, max: 800, int: true, hint: '512' },
  useB: { group: 'rule', label: '旧版B', type: 'tri', rerender: true },
  axis: { group: 'rule', label: '走査方向', type: 'select', options: { y: '縦（Y）', x: '横（X）' }, initial: 'y' },
  threshold: { group: 'rule', label: 'しきい値', type: 'number', min: 1, max: 255, int: true, hint: '既定値' },
  toleranceMm: { group: 'rule', label: '許容差（mm）', type: 'number', min: 0, max: 1000, hint: '0.2' },
  samples: { group: 'rule', label: 'サンプル数', type: 'number', min: 16, max: 100000, int: true, hint: '既定値' },
  textureSize: { group: 'rule', label: 'テクスチャ解像度（px）', type: 'number', min: 64, max: 8192, int: true, hint: '既定値' },
  selfOnly: { group: 'rule', label: '対象パーツ自身の交差だけを調べる', type: 'check', rerender: true },
  roi: { group: 'rule', label: '測定範囲（px）', type: 'vector', parts: ['X', 'Y', 'W', 'H'], names: ['X', 'Y', '幅', '高さ'] },
  cvMode: { group: 'align', label: '画像解析', type: 'select', options: CV_MODES, initial: '' },
  alignment: {
    group: 'align', label: '位置合わせ', type: 'select', initial: 'none', rerender: true,
    options: { none: 'しない', auto: '自動', points: '対応点を指定' },
  },
  pointsA: { group: 'align', label: 'Aの点（2〜3点、1行に x, y）', type: 'points' },
  pointsB: { group: 'align', label: '比較相手の点（同じ順）', type: 'points' },
  config: { group: 'rule', label: '検査の設定（JSON）', type: 'json' },
};
const GROUPS = { target: '対象', look: '表示', rule: '判定条件', align: '位置合わせと解析' };
const ALIGN = ['cvMode', 'alignment', 'pointsA', 'pointsB'];
const KINDS = {
  layers: { label: '表示別の確認', fields: ['target', 'material', 'modes', 'light'] },
  compare: {
    label: '新旧・参照画像との比較',
    fields: ['target', 'targetB', 'material', 'mode', 'light', 'useB', 'threshold', 'roi', ...ALIGN],
  },
  three: {
    label: '三者比較（設定画・B・A）',
    fields: ['target', 'targetB', 'material', 'mode', 'light', 'threshold', 'roi', ...ALIGN],
  },
  silhouette: {
    label: '輪郭の比較',
    fields: ['target', 'targetB', 'material', 'useB', 'threshold', 'roi', 'alignment', 'pointsA', 'pointsB'],
  },
  measure: { label: '幅・隙間の測定', fields: ['target', 'other', 'material', 'mode', 'light', 'axis', 'threshold', 'roi'] },
  occlusion: { label: '遮蔽の内訳', fields: ['target', 'other', 'material', 'mode', 'light'] },
  collision: { label: '貫通・交差', fields: ['target', 'other', 'targetB', 'material', 'useB', 'selfOnly'] },
  surface: { label: '表面距離・UV・ウェイト', fields: ['target', 'targetB', 'material', 'toleranceMm', 'samples', 'textureSize'] },
  mesh: { label: 'メッシュ構造', fields: ['target', 'material'] },
  vertices: { label: '頂点と対称性', fields: ['target', 'targetB', 'material', 'useB', 'toleranceMm'] },
  lines: { label: '線の途切れ', fields: ['target', 'targetB', 'material', 'mode', 'light', 'useB', 'threshold', 'roi'] },
  vrmRules: { label: 'VRM：決まり', fields: ['config'], vrm: true },
  vrmSprings: { label: 'VRM：揺れの安定', fields: ['config'], vrm: true },
  vrmClip: { label: 'VRM：突き抜け・見えてはいけない部品', fields: ['config'], vrm: true, needsConfig: true },
};
const VIEW = {
  yaw: { label: '左右の角度（°）' },
  pitch: { label: '上下の角度（°）', min: -90, max: 90 },
  span: { label: '表示範囲', min: 0.0001 },
};
const DIRECTIONS = [
  ['正面 0°', 0, 0], ['横 +90°', 90, 0], ['背面 180°', 180, 0],
  ['横 -90°', -90, 0], ['上から', 0, 89], ['下から', 0, -89],
];

// スタイルは inspection.css にある。検証画面を開くときに inspection.js が読み込む。
const SHELL = `
<header class="bar">
  <h2 id="insSuite-title">一括検査</h2>
  <input data-field="setName" aria-label="検査セット名" maxlength="100">
  <span class="warn" data-el="dirty" hidden>未保存</span>
  <button type="button" data-act="save">保存</button>
  <button type="button" data-act="new">新規</button>
  <select data-field="savedSet" aria-label="保存済みセット"></select>
  <button type="button" data-act="load">開く</button>
  <button type="button" data-act="remove-set">保存分を削除</button>
  <button type="button" data-act="set-import">取り込み</button>
  <button type="button" data-act="set-export">書き出し</button>
  <input type="file" data-field="import" accept=".json,application/json" hidden>
  <button type="button" class="push" data-act="close">閉じる</button>
</header>
<div class="cols">
  <section class="pane" aria-label="工程一覧">
    <h3>工程 <span data-el="count"></span></h3>
    <ol data-el="list"></ol>
    <div class="tools">
      <button type="button" data-act="add">追加</button>
      <button type="button" data-act="duplicate">複製</button>
      <button type="button" data-act="up" aria-label="上へ移動">↑</button>
      <button type="button" data-act="down" aria-label="下へ移動">↓</button>
      <button type="button" data-act="delete">削除</button>
      <button type="button" data-act="undo">元に戻す</button>
      <button type="button" data-act="six">6方向を追加</button>
    </div>
    <div class="ref">
      <label for="insSuite-ref">参照画像（PNG・JPEG）</label>
      <input id="insSuite-ref" type="file" data-field="reference" accept="image/png,image/jpeg">
      <img data-el="refImage" alt="参照画像" hidden>
      <span class="muted" data-el="refUse"></span>
      <button type="button" data-act="clear-ref" hidden>参照画像を外す</button>
    </div>
  </section>
  <section class="pane" aria-label="工程の設定" data-el="form"></section>
  <section class="pane results" aria-label="検査結果">
    <div class="tools">
      <select data-field="result" aria-label="表示する結果"></select>
      <button type="button" data-act="html">HTML</button>
      <button type="button" data-act="json">JSON</button>
      <button type="button" data-act="zip">ZIP</button>
      <button type="button" data-act="compact">軽量ZIP</button>
      <span class="warn" data-el="stale" hidden>編集前の条件での結果</span>
    </div>
    <div data-el="results"></div>
  </section>
</div>
<footer class="bar">
  <button type="button" class="main" data-act="run">検査を実行</button>
  <button type="button" data-act="run-full" title="キャッシュを消去し、絞り込まずに全工程を検査します">全件を再検査</button>
  <button type="button" data-act="stop" disabled>中止</button>
  <select data-field="runMode" aria-label="実行方法">
    <option value="normal">通常</option>
    <option value="fast">高速（変化のない工程を再利用）</option>
    <option value="diff">差分（変更パーツで絞り込み）</option>
  </select>
  <details class="diff" data-el="diff" hidden>
    <summary>変更パーツ <span data-el="diffCount"></span></summary>
    <div>
      <select data-field="changedParts" aria-label="変更パーツ" multiple size="8"></select>
      <p class="muted">選んだパーツに関係する工程と、全体を対象にする工程、判断できない工程を実行します。未選択なら全工程が対象です。</p>
      <p class="warn">絞り込んだ結果は限定範囲の確認で、全体の合格を示すものではありません。</p>
    </div>
  </details>
  <button type="button" data-act="clear-cache">キャッシュを消去</button>
  <progress data-el="progress" max="1" value="0" hidden></progress>
  <span role="status"></span>
</footer>
<datalist id="insSuite-a"></datalist><datalist id="insSuite-b"></datalist><datalist id="insSuite-materials"></datalist>
`;

const memory = new Map();
let current = null;

const clone = (value) => JSON.parse(JSON.stringify(value));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const messageOf = (error) => String(error?.message || error || '不明なエラー');
const isImage = (url) => /^data:image\/(png|jpeg);base64,/.test(url || '');
const seconds = (ms) => `${(ms / 1000).toLocaleString('ja-JP', { maximumFractionDigits: 2 })}秒`;
const megabytes = (bytes) => `${(bytes / 1024 / 1024).toLocaleString('ja-JP', { maximumFractionDigits: 1 })} MB`;

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  el.append(...kids.filter((kid) => kid !== null && kid !== undefined));
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'text') el.textContent = value;
    else if (key === 'value' && tag !== 'option') el.value = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  return el;
}

function parseNumber(text) {
  const plain = text.normalize('NFKC').trim();
  if (!plain) return undefined;
  const number = Number(plain);
  return Number.isFinite(number) ? number : plain.slice(0, 50);
}

function parsePoints(text) {
  if (!text.trim()) return undefined;
  const points = text.normalize('NFKC').trim().split(/\n+/).map((line) => line.trim().split(/[,\s]+/).map(Number));
  return points.every((p) => p.length === 2 && p.every(Number.isFinite)) ? points : text.slice(0, 5000);
}

function numberError(value, spec) {
  if (value === undefined) return '';
  if (typeof value !== 'number') return '数値を入力してください';
  if (spec.int && !Number.isInteger(value)) return '整数を入力してください';
  if (spec.min !== undefined && value < spec.min) return `${spec.min}以上にしてください`;
  if (spec.max !== undefined && value > spec.max) return `${spec.max}以下にしてください`;
  return '';
}

function fieldsOf(step) {
  const kind = KINDS[step.kind];
  return [...kind.fields, ...(kind.vrm ? [] : ['size'])].filter((key) => {
    if (key.startsWith('points')) return step.alignment === 'points';
    if (key === 'other') return !(step.kind === 'collision' && step.selfOnly);
    return true;
  });
}

function sanitizeStep(raw) {
  if (!raw || typeof raw !== 'object' || !Object.hasOwn(KINDS, raw.kind)) throw new Error('検査の種類が正しくありません。');
  const out = { kind: raw.kind };
  const scalar = (value) => typeof value === 'number' || typeof value === 'string';
  const vector = (value, size) => Array.isArray(value) && value.length === size && value.every((v) => v === null || scalar(v));
  const pairs = (value) => Array.isArray(value) && value.every((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite));
  const valid = {
    text: (v) => typeof v === 'string' && v.length <= 1000,
    number: scalar,
    select: (v, f) => Object.hasOwn(f.options, v),
    tri: (v) => typeof v === 'boolean',
    check: (v) => typeof v === 'boolean',
    modes: (v) => Array.isArray(v) && v.every((mode) => Object.hasOwn(MODES, mode)),
    vector: (v, f) => vector(v, f.parts.length),
    points: (v) => typeof v === 'string' || pairs(v),
    json: (v) => typeof v === 'string' || (typeof v === 'object' && !Array.isArray(v)),
  };
  if (typeof raw.label === 'string') out.label = raw.label.slice(0, 100);
  for (const [key, field] of Object.entries(FIELDS)) {
    if (raw[key] === undefined || raw[key] === null) continue;
    if (!valid[field.type](raw[key], field)) throw new Error(`「${field.label}」の値が正しくありません。`);
    out[key] = clone(raw[key]);
  }
  if (raw.view && typeof raw.view === 'object') {
    const view = {};
    for (const key of Object.keys(VIEW)) if (scalar(raw.view[key])) view[key] = raw.view[key];
    if (vector(raw.view.focus, 3)) view.focus = [...raw.view.focus];
    if (Object.keys(view).length) out.view = view;
  }
  return out;
}

function sanitizeSet(raw) {
  if (!raw || !Array.isArray(raw.steps) || !raw.steps.length) throw new Error('検査セットの工程が見つかりません。');
  if (raw.steps.length > MAX_STEPS) throw new Error(`工程は${MAX_STEPS}件までです。`);
  const steps = raw.steps.map((step, i) => {
    try {
      return sanitizeStep(step);
    } catch (error) {
      throw new Error(`工程${i + 1}: ${messageOf(error)}`);
    }
  });
  return { name: typeof raw.name === 'string' ? raw.name.slice(0, 100) : '検査セット', steps };
}

function cleanStep(step) {
  const out = { kind: step.kind };
  if (step.label?.trim()) out.label = step.label.trim();
  for (const key of fieldsOf(step)) {
    const value = typeof step[key] === 'string' ? step[key].trim() : step[key];
    if (value !== undefined && value !== '') out[key] = clone(value);
  }
  if (step.view && !KINDS[step.kind].vrm) out.view = clone(step.view);
  return out;
}

// 変更パーツに関係する工程か調べる。全体を対象にする工程と、一致を確かめられない工程は残す。
function touchesParts(step, changed, parts) {
  const names = [...(parts.a || []), ...(parts.b || [])].map((part) => part.name.toLowerCase());
  const selected = new Set(changed.map((name) => name.toLowerCase()));
  const texts = [step.target];
  if (step.targetB) texts.push(step.targetB);
  // 遮蔽と交差は、相手の指定がなければ残りの全パーツを調べる。
  if (step.other || step.kind === 'occlusion' || (step.kind === 'collision' && !step.selfOnly)) texts.push(step.other);
  return texts.some((text) => {
    const words = (text || '').toLowerCase().split(',').map((word) => word.trim()).filter(Boolean);
    return !words.length || words.some((word) => {
      const hits = names.filter((name) => (word.startsWith('=') ? name === word.slice(1) : name.includes(word)));
      return !hits.length || hits.some((name) => selected.has(name));
    });
  });
}

function usesReference(step, hasReference) {
  if (step.kind === 'three') return true;
  if (!['compare', 'silhouette'].includes(step.kind)) return false;
  return step.useB === false || (step.useB === undefined && hasReference);
}

function validateStep(step, hasReference, parts) {
  const errors = {};
  const notes = {};
  const keys = fieldsOf(step);
  const complete = (value) => value.every((v) => typeof v === 'number');
  for (const key of keys) {
    if (FIELDS[key].type === 'number') errors[key] = numberError(step[key], FIELDS[key]);
    if (FIELDS[key].list && FIELDS[key].list !== 'materials' && step[key]?.trim()) {
      const names = parts[FIELDS[key].list]?.map((part) => part.name.toLowerCase());
      const text = step[key].trim().toLowerCase();
      const hit = (word) => names.some((name) => (word.startsWith('=') ? name === word.slice(1) : name.includes(word)));
      if (names?.length && !hit(text) && !text.split(',').map((w) => w.trim()).filter(Boolean).some(hit)) {
        notes[key] = '一致するパーツが見つかりません';
      }
    }
  }
  for (const key of Object.keys(VIEW)) errors[key] = numberError(step.view?.[key], VIEW[key]);
  if (step.view?.focus && !complete(step.view.focus)) errors.focus = 'X・Y・Zをすべて数値で入力してください';
  if (keys.includes('modes') && step.modes?.length === 0) errors.modes = '1つ以上選んでください';
  if (keys.includes('roi') && step.roi) {
    const [x, y, w, height] = step.roi;
    const size = typeof step.size === 'number' ? step.size : 512;
    if (!complete(step.roi)) errors.roi = '4項目すべてを数値で入力してください';
    else if (!step.roi.every(Number.isInteger)) errors.roi = '整数を入力してください';
    else if (x < 0 || y < 0 || w <= 0 || height <= 0 || x + w > size || y + height > size) {
      errors.roi = `${size}×${size}pxの画像内に収めてください`;
    }
  }
  if (keys.includes('config')) {
    if (typeof step.config === 'string') errors.config = 'JSONとして読み取れません';
    else if (!step.config && KINDS[step.kind].needsConfig) errors.config = '部品（parts）と調べ方（checks）を書いてください';
  }
  if (keys.includes('pointsA')) {
    for (const key of ['pointsA', 'pointsB']) {
      if (!Array.isArray(step[key]) || step[key].length < 2 || step[key].length > 3) {
        errors[key] = '「x, y」の形式で2〜3点入力してください';
      }
    }
    if (!errors.pointsA && !errors.pointsB && step.pointsA.length !== step.pointsB.length) errors.pointsB = '点の数をAと揃えてください';
  }
  const hasB = parts.b === null || parts.b.length > 0;
  const needsReference = usesReference(step, hasReference);
  if (needsReference && !hasReference) errors.kind = '参照画像を選択してください';
  else if (!hasB && (['three', 'surface'].includes(step.kind) || (keys.includes('useB') && step.useB === true))) errors.kind = '旧版Bを読み込んでください';
  else if (!hasB && !needsReference && ['compare', 'silhouette'].includes(step.kind)) {
    errors.kind = '旧版Bまたは参照画像が必要です';
  }
  for (const key of Object.keys(errors)) if (!errors[key]) delete errors[key];
  return { errors, notes };
}

function formatValue(value) {
  if (value === null || value === undefined) return '測定不可';
  if (typeof value !== 'number') return String(value);
  if (value !== 0 && Math.abs(value) < 0.001) return value.toExponential(2);
  return value.toLocaleString('ja-JP', { maximumFractionDigits: 4 });
}

function table(headers, rows) {
  const head = h('tr', {}, ...headers.map((text) => h('th', { text })));
  const body = rows.map((row) => h('tr', {}, ...row.map((text) => h('td', { text }))));
  return h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, head), h('tbody', {}, ...body)));
}

function download(name, blob) {
  const url = URL.createObjectURL(blob);
  h('a', { href: url, download: name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') }).click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function openDesk(api, projectKey) {
  if (current?.key === projectKey) return current.root;
  current?.dispose();

  const setsKey = `prism-inspection-sets:${projectKey}`;
  const draftKey = `prism-inspection-draft:${projectKey}`;
  const opener = document.activeElement;
  const root = h('dialog', { id: 'insSuite', 'aria-labelledby': 'insSuite-title' });
  root.innerHTML = SHELL;
  const $ = (selector) => root.querySelector(selector);
  const part = (name) => $(`[data-el="${name}"]`);
  const input = (name) => $(`[data-field="${name}"]`);
  let parts = { a: null, b: null };
  let job = null;
  let disposed = false;
  let referenceTicket = 0;

  const sample = () => ({ name: '検査セット', steps: [{ kind: 'layers', label: '全体の確認', modes: [...DEFAULT_LAYERS] }] });
  const contentKey = () => JSON.stringify([state.name, state.steps]);
  const runKey = () => JSON.stringify([state.name, state.steps.map(cleanStep), state.referenceVersion]);
  const readSets = () => {
    const text = localStorage.getItem(setsKey);
    try {
      const sets = JSON.parse(text || '[]');
      if (!Array.isArray(sets)) throw new Error('形式が違います');
      return sets.filter((set) => typeof set?.name === 'string' && Array.isArray(set.steps));
    } catch {
      localStorage.setItem(`${setsKey}:broken`, text);
      return [];
    }
  };
  const createState = () => {
    let content = sample();
    let saved = JSON.stringify([content.name, content.steps]);
    try {
      const draft = JSON.parse(localStorage.getItem(draftKey) || 'null');
      if (draft) {
        content = sanitizeSet(draft);
        saved = typeof draft.saved === 'string' ? draft.saved : '';
      }
    } catch {
      content = sample();
    }
    return {
      ...content, saved, active: 0, undo: [], tag: '', reference: null, referenceVersion: 0, results: [], shown: 0,
      runMode: 'normal', changedParts: [],
    };
  };
  if (!memory.has(projectKey)) memory.set(projectKey, createState());
  const state = memory.get(projectKey);
  const check = (step) => validateStep(step, Boolean(state.reference), parts);

  function say(text, error = false) {
    const status = $('[role=status]');
    if (status.textContent !== text) status.textContent = text;
    status.dataset.error = String(error);
  }

  function ask(message, okLabel) {
    return new Promise((resolve) => {
      const box = h('dialog', { 'aria-label': '確認' }, h('p', { text: message }));
      const cancel = h('button', { type: 'button', text: 'キャンセル' });
      const ok = h('button', { type: 'button', class: 'main', text: okLabel });
      cancel.onclick = () => box.close();
      ok.onclick = () => box.close('ok');
      box.onclose = () => {
        box.remove();
        resolve(box.returnValue === 'ok' && !disposed);
      };
      box.append(h('div', { class: 'tools' }, cancel, ok));
      root.append(box);
      box.showModal();
    });
  }

  function checkpoint(tag = '') {
    if (tag && tag === state.tag) return;
    state.undo.push(JSON.stringify({ name: state.name, steps: state.steps, active: state.active }));
    if (state.undo.length > 60) state.undo.shift();
    state.tag = tag;
  }

  function changed() {
    try {
      localStorage.setItem(draftKey, JSON.stringify({ name: state.name, steps: state.steps, saved: state.saved }));
    } catch {
      say('下書きを自動保存できません。「書き出し」で保存してください。', true);
    }
    refresh();
  }

  function refresh() {
    renderList();
    const { errors, notes } = check(state.steps[state.active]);
    for (const el of root.querySelectorAll('[data-error-for]')) {
      const key = el.dataset.errorFor;
      el.textContent = errors[key] || notes[key] || '';
      el.classList.toggle('note', !errors[key]);
      for (const control of el.parentElement.querySelectorAll('[data-field]')) {
        control.setAttribute('aria-invalid', String(Boolean(errors[key])));
      }
    }
    const users = state.steps.flatMap((step, i) => (usesReference(step, Boolean(state.reference)) ? [i + 1] : []));
    part('refUse').textContent = users.length ? `使用する工程: ${users.join('、')}` : '使用する工程はありません';
    part('refImage').hidden = !state.reference;
    if (state.reference) part('refImage').src = state.reference;
    else part('refImage').removeAttribute('src');
    $('[data-act="clear-ref"]').hidden = !state.reference;
    part('dirty').hidden = contentKey() === state.saved;
    const shown = state.results[state.shown];
    part('stale').hidden = !shown || shown.key === runKey();
    $('[data-act=undo]').disabled = !state.undo.length;
    $('[data-act=delete]').disabled = state.steps.length < 2;
    $('[data-act=up]').disabled = state.active === 0;
    $('[data-act=down]').disabled = state.active === state.steps.length - 1;
  }

  function renderList() {
    const hadFocus = part('list').contains(document.activeElement);
    part('count').textContent = `${state.steps.length} / ${MAX_STEPS}`;
    part('list').replaceChildren(...state.steps.map((step, i) => h('li', {}, h('button', {
      type: 'button', 'data-act': 'step', 'data-index': i, 'aria-current': String(i === state.active),
      class: Object.keys(check(step).errors).length ? 'step bad' : 'step',
      text: `${i + 1}. ${step.label?.trim() || KINDS[step.kind].label}`,
    }))));
    if (hadFocus) part('list').querySelector('[aria-current=true]')?.focus();
  }

  function setField(key, value, rerender = false) {
    checkpoint(`${state.active}:${key}`);
    const step = state.steps[state.active];
    if (value === undefined) delete step[key];
    else step[key] = value;
    if (rerender) {
      renderForm();
      input(key)?.focus();
    }
    changed();
  }

  function setView(key, value) {
    const view = { ...state.steps[state.active].view };
    if (value === undefined) delete view[key];
    else view[key] = value;
    setField('view', Object.keys(view).length ? view : undefined);
  }

  function wrap(key, label, control, wide = false) {
    const grouped = control.tagName === 'DIV';
    return h(grouped ? 'div' : 'label', { class: wide ? 'field wide' : 'field', role: grouped ? 'group' : null, 'aria-label': grouped ? label : null },
      h('span', { class: 'name', text: label }), control, h('span', { class: 'error', 'data-error-for': key }));
  }

  function textInput(key, value, apply, props = {}) {
    const el = h('input', { type: 'text', autocomplete: 'off', 'data-field': key, ...props, value: value ?? '' });
    el.addEventListener('input', () => apply(el.value));
    return el;
  }

  function selectInput(key, options, value, apply) {
    const el = h('select', { 'data-field': key, value }, ...Object.entries(options).map(([id, text]) => h('option', { value: id, text })));
    el.addEventListener('change', () => apply(el.value));
    return el;
  }

  function vectorInput(key, names, suffixes, value, apply) {
    const values = value ? [...value] : names.map(() => null);
    return h('div', { class: 'vector' }, ...names.map((name, i) => h('label', {}, name, textInput(`${key}${suffixes[i]}`, values[i], (text) => {
      values[i] = parseNumber(text) ?? null;
      apply(values.every((v) => v === null) ? undefined : [...values]);
    }, { inputmode: 'decimal' }))));
  }

  function renderField(key, step) {
    const field = FIELDS[key];
    const value = step[key];
    const props = { placeholder: field.hint };
    if (field.type === 'text') {
      return wrap(key, field.label, textInput(key, value, (text) => setField(key, text || undefined), { ...props, list: `insSuite-${field.list}`, maxlength: 1000 }));
    }
    if (field.type === 'number') {
      return wrap(key, field.label, textInput(key, value, (text) => setField(key, parseNumber(text)), { ...props, inputmode: 'decimal' }));
    }
    if (field.type === 'select') {
      return wrap(key, field.label, selectInput(key, field.options, value ?? field.initial, (v) => setField(key, v || undefined, field.rerender)));
    }
    if (field.type === 'tri') {
      const image = ['compare', 'silhouette'].includes(step.kind);
      const options = { auto: '自動', true: image ? '旧版Bと比較' : '使う', false: image ? '参照画像と比較' : '使わない' };
      return wrap(key, image ? '比較相手' : field.label, selectInput(key, options, String(value ?? 'auto'),
        (v) => setField(key, v === 'auto' ? undefined : v === 'true', true)));
    }
    if (field.type === 'vector') {
      return wrap(key, field.label, vectorInput(key, field.names, field.parts, value, (v) => setField(key, v)), true);
    }
    if (field.type === 'points') {
      const text = Array.isArray(value) ? value.map((p) => p.join(', ')).join('\n') : value || '';
      const area = h('textarea', { 'data-field': key, rows: 4, value: text });
      area.addEventListener('input', () => setField(key, parsePoints(area.value)));
      return wrap(key, field.label, area);
    }
    if (field.type === 'json') {
      const text = typeof value === 'string' ? value : value ? JSON.stringify(value, null, 2) : '';
      const area = h('textarea', {
        'data-field': key, rows: 16, spellcheck: 'false', value: text,
        placeholder: KINDS[step.kind].needsConfig ? '{ "parts": { … }, "checks": [ … ] }' : '空欄なら標準の条件で調べます',
      });
      area.addEventListener('input', () => {
        let next = area.value.trim() || undefined;
        try {
          const parsed = next && JSON.parse(next);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) next = parsed;
        } catch { /* 書きかけの間は文字のまま持ち、画面に知らせる。 */ }
        setField(key, next);
      });
      return wrap(key, field.label, area, true);
    }
    const checkbox = (props2, text, apply) => {
      const box = h('input', { type: 'checkbox', 'data-field': key, ...props2 });
      box.addEventListener('change', () => apply(box));
      return h('label', {}, box, text);
    };
    if (field.type === 'check') {
      const box = checkbox({ checked: value === true }, field.label, (el) => setField(key, el.checked || undefined, true));
      return h('div', { class: 'field wide checks' }, box);
    }
    const chosen = value || DEFAULT_LAYERS;
    const boxes = Object.entries(MODES).map(([mode, text]) => checkbox({ value: mode, checked: chosen.includes(mode) }, text, () => {
      setField(key, [...root.querySelectorAll('[data-field=modes]:checked')].map((el) => el.value));
    }));
    return wrap(key, field.label, h('div', { class: 'checks' }, ...boxes), true);
  }

  function renderForm() {
    const step = state.steps[state.active];
    const keys = fieldsOf(step);
    const kinds = Object.fromEntries(Object.entries(KINDS).map(([id, kind]) => [id, kind.label]));
    const section = (title, ...kids) => h('fieldset', {}, h('legend', { text: title }), h('div', { class: 'grid' }, ...kids));
    const groups = Object.entries(GROUPS).flatMap(([group, title]) => {
      const own = keys.filter((key) => FIELDS[key].group === group);
      return own.length ? [section(title, ...own.map((key) => renderField(key, step)))] : [];
    });
    const view = Object.entries(VIEW).map(([key, spec]) => wrap(key, spec.label,
      textInput(key, step.view?.[key], (text) => setView(key, parseNumber(text)), { inputmode: 'decimal', placeholder: '現在の視点' })));
    view.push(wrap('focus', '注視点', vectorInput('focus', ['X', 'Y', 'Z'], ['X', 'Y', 'Z'], step.view?.focus, (v) => setView('focus', v)), true));
    view.push(h('button', { type: 'button', 'data-act': 'camera', text: '現在の視点を取得' }));
    part('form').replaceChildren(
      h('h3', { text: `工程${state.active + 1}の設定` }),
      section('検査',
        wrap('kind', '種類', selectInput('kind', kinds, step.kind, (v) => setField('kind', v, true)), true),
        wrap('label', '工程名', textInput('label', step.label, (text) => setField('label', text || undefined),
          { maxlength: 100, placeholder: KINDS[step.kind].label }), true)),
      ...(KINDS[step.kind].vrm ? groups : [groups.shift(), section('視点', ...view), ...groups]),
    );
  }

  function renderSets(selected = '') {
    let sets = [];
    try {
      sets = readSets();
    } catch {
      say('保存済みセットを読み込めません。', true);
    }
    input('savedSet').replaceChildren(h('option', { value: '', text: '保存済みセット' }),
      ...sets.map((set) => h('option', { value: set.name, text: set.name })));
    input('savedSet').value = selected;
  }

  function renderAll() {
    input('setName').value = state.name;
    renderForm();
    refresh();
  }

  function renderResults() {
    const select = input('result');
    select.replaceChildren(...state.results.map(({ report }, i) => h('option', {
      value: i, text: `${report.name}　${new Date(report.createdAt).toLocaleString('ja-JP')}`,
    })));
    select.hidden = !state.results.length;
    select.value = String(state.shown);
    const report = state.results[state.shown]?.report;
    for (const act of ['html', 'json', 'zip', 'compact']) $(`[data-act=${act}]`).disabled = !report;
    if (!report) {
      part('results').replaceChildren(h('p', { class: 'muted', text: '検査結果はまだありません。' }));
      return;
    }
    const models = `A: ${report.models?.a?.name || '不明'}　B: ${report.models?.b?.name || 'なし'}`;
    part('results').replaceChildren(h('p', { class: 'muted', text: models }),
      ...renderSummary(state.results[state.shown]), ...(report.steps || []).map(renderResult));
  }

  function renderSummary({ report, scope }) {
    const nodes = [];
    if (scope) {
      nodes.push(h('p', {
        class: 'warn',
        text: `限定範囲の検査です。全${scope.total}工程のうち${scope.run}工程だけを実行しました（変更パーツ: ${scope.parts.join('、')}）。全体の合格を示すものではないため、最後に「全件を再検査」で確認してください。`,
      }));
    }
    const stats = report.performance;
    if (!stats) return nodes;
    const { bytes, limitBytes, entries, hits, misses, hitRate, unstored, reasons } = stats.cache;
    const rows = [
      ...Object.entries(stats.times).map(([name, { count, ms }]) =>
        [TIMES[name] || name, name.startsWith('pool') ? '—' : seconds(ms), `${count}回`]),
      ...Object.entries(reasons).map(([reason, count]) => [`再計算の理由: ${REASONS[reason] || reason}`, '—', `${count}件`]),
      ['キャッシュの再利用率', `${Math.round(hitRate * 100)}%`, `${hits} / ${hits + misses}件`],
      ['キャッシュの使用量', `${megabytes(bytes)} / 上限 ${megabytes(limitBytes)}`, `${entries}件`],
    ];
    if (stats.memory) {
      const { bytes: used, budgetBytes, targets } = stats.memory;
      rows.push(['描画先の使用量（概算）', `${megabytes(used)} / 上限 ${megabytes(budgetBytes)}`, `${targets}件`]);
    }
    if (unstored) rows.push(['キャッシュへの保存を見送り', '—', `${unstored}件`]);
    const reused = stats.steps.flatMap((step, i) => (step.cached ? [i + 1] : []));
    nodes.push(h('details', { class: 'perf' },
      h('summary', { text: `高速検査: ${seconds(stats.totalMs)}（再利用 ${hits}件・再計算 ${misses}件）` }),
      h('p', { class: 'muted', text: reused.length ? `再利用した工程: ${reused.join('、')}` : '再利用した工程はありません' }),
      table(['項目', '時間・容量', '回数'], rows)));
    return nodes;
  }

  function renderResult(result, index) {
    const title = result.step?.label || KINDS[result.step?.kind]?.label || '検査';
    const box = h('article', { class: 'result' }, h('h3', { text: `${index + 1}. ${title}` }));
    for (const warning of result.warnings || []) box.append(h('p', { class: 'warn', text: `注意: ${warning}` }));
    const images = (result.images || []).filter((image) => isImage(image.url));
    box.append(h('div', { class: 'shots' }, ...images.map((image) => h('button', {
      type: 'button', class: 'shot', 'data-act': 'zoom', 'aria-label': `${image.label}を拡大`,
    }, h('img', { src: image.url, alt: image.label, loading: 'lazy' }), h('span', { text: image.label })))));
    if (result.rows?.length) {
      box.append(table(['項目', '値', '単位'], result.rows.map((row) => [row.label, formatValue(row.value), row.unit || ''])));
    }
    const primitive = (value) => value === null || typeof value !== 'object';
    for (const [key, list] of Object.entries(result.data || {})) {
      if (!Array.isArray(list) || !list.length || list.some(primitive) || Array.isArray(list[0])) continue;
      const columns = Object.keys(list[0]).filter((name) => primitive(list[0][name])).slice(0, 8);
      if (!columns.length) continue;
      const caption = `${key === 'pairs' ? 'パーツの組み合わせ' : key}（${list.length}件${list.length > 200 ? '中200件を表示' : ''}）`;
      const rows = list.slice(0, 200).map((item) => columns.map((name) => formatValue(item[name])));
      box.append(h('details', { open: key === 'pairs' }, h('summary', { text: caption }), table(columns, rows)));
    }
    const details = h('details', {}, h('summary', { text: '条件と詳細データ' }));
    details.addEventListener('toggle', () => {
      if (details.childElementCount > 1) return;
      const text = JSON.stringify({ step: result.step, data: result.data }, null, 2);
      details.append(h('pre', { text: text.length > 30000 ? `${text.slice(0, 30000)}\n（以降はJSONレポートで確認できます）` : text }));
    }, { once: true });
    box.append(details);
    return box;
  }

  function zoom(button) {
    const source = button.querySelector('img');
    const image = h('img', { src: source.src, alt: source.alt, class: 'fit' });
    const box = h('dialog', { class: 'zoom', 'aria-label': source.alt });
    const scaleButton = (text, scale) => {
      const el = h('button', { type: 'button', text });
      el.onclick = () => {
        image.className = scale ? '' : 'fit';
        image.style.width = scale ? `${image.naturalWidth * scale}px` : '';
      };
      return el;
    };
    const close = h('button', { type: 'button', class: 'push', text: '閉じる' });
    close.onclick = () => box.close();
    box.onclose = () => {
      box.remove();
      if (button.isConnected) button.focus();
    };
    box.append(h('div', { class: 'tools' }, h('strong', { text: source.alt }),
      scaleButton('全体', 0), scaleButton('等倍', 1), scaleButton('2倍', 2), close), h('div', { class: 'view' }, image));
    root.append(box);
    box.showModal();
  }

  async function loadParts() {
    const [a, b] = await Promise.allSettled([api.listParts({ slot: 'a' }), api.listParts({ slot: 'b' })]);
    if (disposed) return;
    parts = { a: a.status === 'fulfilled' ? a.value || [] : null, b: b.status === 'fulfilled' ? b.value || [] : [] };
    const fill = (id, values) => $(`#insSuite-${id}`).replaceChildren(...[...new Set(values)].map((value) => h('option', { value })));
    fill('a', (parts.a || []).map((item) => `=${item.name}`));
    fill('b', parts.b.map((item) => `=${item.name}`));
    fill('materials', [...(parts.a || []), ...parts.b].flatMap((item) => item.materials || []));
    const names = [...new Set([...(parts.a || []), ...parts.b].map((item) => item.name))];
    state.changedParts = state.changedParts.filter((name) => names.includes(name));
    input('changedParts').replaceChildren(...names.map((name) => h('option', {
      value: name, text: name, selected: state.changedParts.includes(name),
    })));
    updateRun();
    refresh();
  }

  function insertSteps(steps, index) {
    if (state.steps.length + steps.length > MAX_STEPS) throw new Error(`工程は${MAX_STEPS}件までです。`);
    checkpoint();
    state.steps.splice(index, 0, ...steps);
    state.active = index;
    renderForm();
    changed();
  }

  function replaceSet(content, saved) {
    checkpoint();
    Object.assign(state, content, { active: 0 });
    state.saved = saved ? contentKey() : '';
    renderAll();
    changed();
  }

  const mayReplace = async () => contentKey() === state.saved || ask('未保存の変更があります。別のセットに切り替えますか？', '切り替える');

  function move(offset) {
    const to = state.active + offset;
    if (to < 0 || to >= state.steps.length) return;
    checkpoint();
    const [step] = state.steps.splice(state.active, 1);
    state.steps.splice(to, 0, step);
    state.active = to;
    renderForm();
    changed();
  }

  function updateRun() {
    $('[data-act=run]').disabled = Boolean(job);
    $('[data-act=run-full]').disabled = Boolean(job);
    $('[data-act=clear-cache]').disabled = Boolean(job);
    $('[data-act=stop]').disabled = !job;
    input('runMode').value = state.runMode;
    part('diff').hidden = state.runMode !== 'diff';
    part('diffCount').textContent = state.changedParts.length ? `${state.changedParts.length}件` : '未選択';
    part('progress').hidden = !job;
    if (!job) part('progress').value = 0;
  }

  async function poll(own) {
    let failures = 0;
    while (!disposed) {
      let result = null;
      try {
        result = await api.getResults({ id: own.id });
        failures = 0;
      } catch (error) {
        failures += 1;
        if (failures >= 3) throw error;
      }
      if (disposed) return null;
      if (result) {
        part('progress').max = Math.max(1, result.total || 1);
        part('progress').value = result.done || 0;
        if (['completed', 'cancelled', 'failed'].includes(result.state)) return result;
        const label = own.stop ? '中止しています' : result.state === 'queued' ? '開始を待っています' : '検査中';
        say(`${label}（${result.done || 0} / ${result.total || 0}）${result.detail ? `　${result.detail}` : ''}`);
      }
      await sleep(400);
    }
    return null;
  }

  async function run(full = false) {
    if (job) return;
    const own = { id: null, stop: false, finished: false };
    job = own;
    updateRun();
    say('条件を確認しています');
    try {
      await loadParts();
      if (disposed) return;
      if (own.stop) {
        say('中止しました。');
        return;
      }
      const bad = state.steps.findIndex((step) => Object.keys(check(step).errors).length);
      if (bad >= 0) {
        state.active = bad;
        renderAll();
        const [key, message] = Object.entries(check(state.steps[bad]).errors)[0];
        input(key)?.focus();
        throw new Error(`工程${bad + 1}: ${message}`);
      }
      const all = state.steps.map(cleanStep);
      const chosen = !full && state.runMode === 'diff' ? [...state.changedParts] : [];
      const steps = chosen.length ? all.filter((step) => touchesParts(step, chosen, parts)) : all;
      if (!steps.length) {
        throw new Error('変更パーツに関係する工程がありません。選択を見直すか「全件を再検査」を使ってください。');
      }
      const scope = steps.length < all.length ? { run: steps.length, total: all.length, parts: chosen } : null;
      const name = state.name.trim() || '検査セット';
      const payload = { name: scope ? `${name}（差分・限定範囲）` : name, steps };
      if (state.runMode !== 'normal') payload.fast = true;
      if (full) payload.clearCache = true;
      if (state.reference && state.steps.some((step) => usesReference(step, true))) payload.reference = state.reference;
      const key = runKey();
      own.id = (await api.submit(payload)).id;
      if (own.stop || disposed) await api.cancel({ id: own.id });
      const result = await poll(own);
      if (!result) return;
      own.finished = true;
      if (result.report) {
        state.results.unshift({ id: own.id, report: result.report, key, scope });
        state.results.length = Math.min(state.results.length, MAX_RESULTS);
        state.shown = 0;
        renderResults();
        refresh();
      }
      if (result.state === 'failed') throw new Error(result.error || '検査に失敗しました。');
      const finished = scope ? '検査が終わりました。限定範囲のため、全体の合格ではありません。' : '検査が終わりました。';
      say(result.state === 'cancelled' ? '中止しました。' : finished);
    } catch (error) {
      if (own.id && !own.finished) api.cancel({ id: own.id }).catch(() => {});
      if (!disposed) say(messageOf(error), true);
    } finally {
      job = null;
      if (!disposed) updateRun();
    }
  }

  async function exportResult(format, button) {
    const entry = state.results[state.shown];
    if (!entry) return;
    button.disabled = true;
    const started = performance.now();
    try {
      let file;
      try {
        file = await api.exportReport({ id: entry.id, format });
      } catch {
        file = await api.exportReport({ report: entry.report, format });
      }
      if (disposed) return;
      const bytes = Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0));
      download(file.name, new Blob([bytes], { type: file.mime }));
      say(`レポートを書き出しました。（${seconds(performance.now() - started)}、${megabytes(bytes.length)}）`);
    } finally {
      button.disabled = false;
    }
  }

  async function readReference(file) {
    const ticket = ++referenceTicket;
    if (!file) return;
    if (!['image/png', 'image/jpeg'].includes(file.type)) throw new Error('PNGまたはJPEGの画像を選んでください。');
    if (file.size > 20 * 1024 * 1024) throw new Error('参照画像は20MB以下にしてください。');
    const url = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('参照画像を読み込めません。'));
      reader.readAsDataURL(file);
    });
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => {
      throw new Error('参照画像を開けません。');
    });
    if (disposed || ticket !== referenceTicket) return;
    state.reference = url;
    state.referenceVersion += 1;
    refresh();
    say('参照画像を読み込みました。');
  }

  async function importSet(file) {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) throw new Error('検査セットのファイルが大きすぎます。');
    let raw;
    try {
      raw = JSON.parse(await file.text());
    } catch {
      throw new Error('JSONファイルを読み取れません。');
    }
    const content = sanitizeSet(raw);
    if (disposed || !(await mayReplace())) return;
    replaceSet(content, false);
    say('検査セットを取り込みました。');
  }

  const actions = {
    step: (el) => {
      state.active = Number(el.dataset.index);
      renderForm();
      refresh();
    },
    add: () => insertSteps([{ kind: 'layers', modes: [...DEFAULT_LAYERS] }], state.steps.length),
    duplicate: () => {
      const copy = clone(state.steps[state.active]);
      copy.label = `${copy.label || KINDS[copy.kind].label} のコピー`.slice(0, 100);
      insertSteps([copy], state.active + 1);
    },
    delete: () => {
      if (state.steps.length < 2) return;
      checkpoint();
      state.steps.splice(state.active, 1);
      state.active = Math.min(state.active, state.steps.length - 1);
      renderForm();
      changed();
      say('工程を削除しました。「元に戻す」で復元できます。');
    },
    up: () => move(-1),
    down: () => move(1),
    undo: () => {
      if (!state.undo.length) return;
      Object.assign(state, JSON.parse(state.undo.pop()), { tag: '' });
      renderAll();
      changed();
    },
    six: async () => {
      const base = clone(state.steps[state.active]);
      const camera = await api.getCamera({});
      if (disposed) return;
      const { span = camera.span, focus = camera.focus } = base.view || {};
      const name = base.label || KINDS[base.kind].label;
      insertSteps(DIRECTIONS.map(([label, yaw, pitch]) => ({
        ...clone(base), label: `${name.slice(0, 80)} ${label}`, view: { yaw, pitch, span, focus: [...focus] },
      })), state.steps.length);
    },
    camera: async () => {
      const step = state.steps[state.active];
      const { yaw, pitch, focus, span } = await api.getCamera({});
      if (disposed || state.steps[state.active] !== step) return;
      checkpoint();
      step.view = { yaw, pitch, focus: [...focus], span };
      renderForm();
      changed();
      $('[data-act=camera]').focus();
    },
    new: async () => {
      if (await mayReplace()) replaceSet(sample(), true);
    },
    save: async () => {
      const name = state.name.trim();
      if (!name) {
        input('setName').focus();
        throw new Error('検査セット名を入力してください。');
      }
      const savedName = state.saved ? JSON.parse(state.saved)[0] : null;
      if (readSets().some((set) => set.name === name) && savedName !== name
        && !(await ask(`「${name}」を上書きしますか？`, '上書き'))) return;
      state.name = name;
      const sets = readSets().filter((set) => set.name !== name);
      try {
        localStorage.setItem(setsKey, JSON.stringify([...sets, { name, steps: state.steps }]));
      } catch {
        throw new Error('保存できませんでした。「書き出し」でファイルに保存してください。');
      }
      state.saved = contentKey();
      input('setName').value = name;
      renderSets(name);
      changed();
      say('検査セットを保存しました。');
    },
    load: async () => {
      const set = readSets().find((item) => item.name === input('savedSet').value);
      if (!set) throw new Error('開くセットを選んでください。');
      const content = sanitizeSet(set);
      if (await mayReplace()) replaceSet(content, true);
    },
    'remove-set': async () => {
      const name = input('savedSet').value;
      if (!name) throw new Error('削除するセットを選んでください。');
      if (!(await ask(`保存済みの「${name}」を削除しますか？`, '削除'))) return;
      localStorage.setItem(setsKey, JSON.stringify(readSets().filter((set) => set.name !== name)));
      if (state.name === name) state.saved = '';
      renderSets();
      changed();
      say('保存済みセットを削除しました。');
    },
    'set-import': () => input('import').click(),
    'set-export': () => {
      const content = { type: 'prism-inspection-recipe', version: 1, name: state.name, steps: state.steps.map(cleanStep) };
      download(`${state.name.trim() || '検査セット'}.json`, new Blob([JSON.stringify(content, null, 2)], { type: 'application/json' }));
    },
    'clear-ref': () => {
      referenceTicket += 1;
      state.reference = null;
      state.referenceVersion += 1;
      input('reference').value = '';
      refresh();
      input('reference').focus();
    },
    run: () => run(),
    'run-full': () => run(true),
    'clear-cache': () => say(`キャッシュを消去しました。（${megabytes(clearFastCache())}）`),
    stop: async () => {
      if (!job) return;
      job.stop = true;
      say('中止しています');
      if (job.id) await api.cancel({ id: job.id });
    },
    html: (el) => exportResult('html', el),
    json: (el) => exportResult('json', el),
    zip: (el) => exportResult('zip', el),
    compact: (el) => exportResult('compact', el),
    zoom,
    close: () => dispose(),
  };

  async function guard(task) {
    try {
      await task();
    } catch (error) {
      if (!disposed) say(messageOf(error), true);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (job) {
      job.stop = true;
      if (job.id) api.cancel({ id: job.id }).catch(() => {});
    }
    if (root.open) root.close();
    root.remove();
    if (current?.root === root) current = null;
    if (opener?.isConnected) opener.focus?.();
  }

  root.addEventListener('click', (event) => {
    const button = event.target.closest('[data-act]');
    if (button && !button.disabled) guard(() => actions[button.dataset.act](button));
  });
  root.addEventListener('cancel', (event) => {
    if (event.target !== root) return;
    event.preventDefault();
    dispose();
  });
  root.addEventListener('close', (event) => {
    if (event.target === root) dispose();
  });
  for (const type of ['keydown', 'keyup']) root.addEventListener(type, (event) => event.stopPropagation());
  input('setName').addEventListener('input', (event) => {
    checkpoint('setName');
    state.name = event.target.value;
    changed();
  });
  input('result').addEventListener('change', (event) => {
    state.shown = Number(event.target.value);
    renderResults();
    refresh();
  });
  input('runMode').addEventListener('change', (event) => {
    state.runMode = event.target.value;
    updateRun();
  });
  input('changedParts').addEventListener('change', (event) => {
    state.changedParts = Array.from(event.target.selectedOptions, (option) => option.value);
    updateRun();
  });
  input('reference').addEventListener('change', (event) => guard(() => readReference(event.target.files[0])));
  input('import').addEventListener('change', (event) => {
    const [file] = event.target.files;
    guard(() => importSet(file));
    event.target.value = '';
  });

  document.body.append(root);
  current = { key: projectKey, root, dispose };
  renderSets();
  renderAll();
  renderResults();
  updateRun();
  root.showModal();
  part('list').querySelector('[aria-current=true]')?.focus();
  guard(loadParts);
  return root;
}
