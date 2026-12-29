import {parts, geometry, view, applyView, shoot, artwork} from './inspection-render.js';
import {project} from './project.js';
import {installExtras} from './inspection-extra.js';
import {openDetail} from './inspection-detail.js';
import {createSuite} from './inspection-suite.js';
import {openDesk} from './inspection-desk.js';
import {zipSync, strToU8} from './node_modules/three/examples/jsm/libs/fflate.module.js';

const IMAGE_SIZE = 512;
const MAX_ANGLES = 24;
const MAX_IMAGES = 120;
const MAX_SAVED = 50;
const MAX_SAMPLES_SHOWN = 20;
const MAX_NAMES_SHOWN = 30;
const WATCH_INTERVAL = 700;
const SETTINGS_TYPE = 'inspection-settings';
const SEPARATOR = /[,，、\n]/;

const TABS = {
  compare: '多方向比較',
  mesh: 'メッシュ・UV',
  cross: '干渉',
  sight: '見える割合'
};

const PRESETS = {
  six: '6方向（正面・斜め前・側面・背面）',
  twelve: '12方向（30°ごと）',
  current: '現在の角度のみ',
  updown: '見上げ・見下ろし',
  custom: '角度を指定'
};

const FRAMINGS = {
  keep: '現在の焦点と倍率を保つ',
  whole: 'モデル全体を収める',
  target: '対象メッシュを収める',
  saved: '保存した視点を使う'
};

const LAYOUTS = {
  a: 'Aのみ',
  ab: 'A＋表示中のB（モデル・設定画）',
  files: 'A＋角度ごとの資料画像',
  clay: 'A＋無地',
  wire: 'A＋ワイヤ',
  lights: 'Aの5照明'
};

const MODES = {color: '通常の質感', clay: '無地', wire: 'ワイヤ'};

const LIGHTS = {
  normal: '通常光',
  bright: '強光',
  weak: '弱光',
  left: '左斜光',
  right: '右斜光'
};

const CV_MODES = {
  edges: '輪郭線の差',
  color: '色の差',
  overlay: '重ね合わせ',
  distance: '輪郭の距離'
};

const ALIGNMENTS = {none: '位置合わせなし', auto: '自動で位置合わせ'};

const CHOICES = {
  tab: TABS,
  preset: PRESETS,
  framing: FRAMINGS,
  layout: LAYOUTS,
  mode: MODES,
  light: LIGHTS,
  cvMode: CV_MODES,
  alignment: ALIGNMENTS
};

const RANGES = {
  threshold: {label: '差のしきい値', min: 1, max: 255},
  tolerance: {label: '許容するずれ', min: 1, max: 50}
};

const DEFAULTS = {
  tab: 'compare',
  target: '',
  other: '',
  preset: 'six',
  angleText: '0:0, 45:0, 90:0',
  framing: 'keep',
  view: null,
  layout: 'a',
  mode: 'color',
  light: 'normal',
  diff: false,
  selfOnly: false,
  cvMode: 'edges',
  alignment: 'none',
  threshold: 30,
  tolerance: 3
};

const SHAPE_COLUMNS = [
  ['triangles', '三角形'],
  ['vertices', '頂点'],
  ['size', '幅×高さ×奥行'],
  ['boundary', '開放辺'],
  ['nonManifold', '3面以上の共有辺'],
  ['winding', '面の向きの不一致'],
  ['degenerate', '縮退面'],
  ['unused', '未使用頂点'],
  ['shortestEdge', '最短辺']
];

const UV_COLUMNS = [
  ['uvMissing', 'UV欠落'],
  ['uvZero', 'UV面積ゼロ'],
  ['uvOutside', '0〜1の範囲外'],
  ['uvPositive', '正向きの面'],
  ['uvNegative', '反転向きの面'],
  ['uvStretch', '伸び（特異値比）'],
  ['uvOverlap', '重なり（256角推計px）']
];

const SAMPLE_LABELS = {
  ...Object.fromEntries([...SHAPE_COLUMNS, ...UV_COLUMNS]),
  type: '種類',
  kind: '種類',
  position: '座標',
  point: '座標',
  count: '件数'
};

const GUIDES = {
  compare: [
    '左の「対象メッシュ」で見たい部位を絞ります。空欄なら表示中の全体です。',
    '角度・画角・比較方法を選びます。最初は6方向のままで構いません。',
    '「検査を実行」を押し、並んだ画像をクリックして大きく確認します。'
  ],
  mesh: [
    '調べる部位を絞ります。空欄なら非表示を含む全メッシュです。',
    '「検査を実行」を押すと、形状とUVの数値、代表座標を表示します。',
    '数値は観察結果です。開放辺やUVの重なりは、意図した構造かを見て判断してください。'
  ],
  cross: [
    '「対象メッシュ」と「相手メッシュ」に、交差を調べる部位をそれぞれ入力します。',
    '対象を空欄にすると、相手を除く全体を調べます。',
    '「各メッシュ内の自己交差を調べる」を選ぶと、相手を使わず、対象のメッシュを1つずつ調べます。対象が空欄なら非表示を含む全メッシュです。',
    '結果の「交点を拡大」で、代表の交点を中心にした拡大画像を確認できます。',
    '静止状態の三角形の交差を数えます。接触と同一平面の重なりは含みません。'
  ],
  sight: [
    '「対象メッシュ」に見たい部位、「相手メッシュ」に手前で遮る部位を入力します。',
    '観察する角度を選びます。',
    '投影面積のうち見えている割合を角度別に示します。透過とテクスチャは考慮しません。'
  ]
};

const BLOCKED_EVENTS = [
  'keydown', 'keyup', 'keypress',
  'pointerdown', 'pointermove', 'pointerup', 'pointercancel',
  'mousedown', 'mousemove', 'mouseup', 'click', 'dblclick', 'contextmenu',
  'wheel', 'touchstart', 'touchmove', 'touchend',
  'dragstart', 'dragenter', 'dragover', 'dragleave', 'drop',
  'copy', 'cut', 'paste'
];

const TEMPLATE = `
<div class="ins-main" data-ref="main">
  <header class="ins-head">
    <h2 id="inspection-title">検証</h2>
    <dl class="ins-names">
      <div><dt>A</dt><dd data-ref="nameA"></dd></div>
      <div><dt>B</dt><dd data-ref="nameB"></dd></div>
    </dl>
    <button type="button" class="ins-close" data-action="close">閉じる</button>
  </header>
  <div class="ins-tabs" role="tablist" aria-label="検査の種類" data-ref="tabs"></div>
  <div class="ins-body">
    <aside class="ins-settings" aria-label="検査条件">
      <form data-ref="form" novalidate>
        <fieldset class="ins-fields" data-ref="fields">
          <section class="ins-group" data-tabs="compare mesh cross sight">
            <h3>対象メッシュ</h3>
            <div data-ref="targetFilter"></div>
          </section>
          <section class="ins-group" data-tabs="cross">
            <h3>交差の範囲</h3>
            <label class="ins-check">
              <input type="checkbox" name="selfOnly">各メッシュ内の自己交差を調べる
            </label>
          </section>
          <section class="ins-group" data-tabs="cross sight" data-ref="otherGroup">
            <h3>相手メッシュ（必須）</h3>
            <div data-ref="otherFilter"></div>
          </section>
          <section class="ins-group" data-tabs="compare">
            <h3>比較方法</h3>
            <label>並べる内容<select name="layout"></select></label>
            <p class="ins-hint" data-ref="layoutHint"></p>
            <div data-ref="fileGroup">
              <label>資料画像（複数選択可）
                <input type="file" data-ref="files" accept="image/png,image/jpeg,image/webp" multiple>
              </label>
              <ol class="ins-files" data-ref="fileList"></ol>
            </div>
            <label data-ref="modeGroup">材質<select name="mode"></select></label>
            <label data-ref="lightGroup">照明<select name="light"></select></label>
            <label class="ins-check" data-ref="diffGroup">
              <input type="checkbox" name="diff">差分画像の列を加える
            </label>
            <div class="ins-subgroup" data-ref="cvGroup">
              <label>差分の種類<select name="cvMode"></select></label>
              <label>位置合わせ<select name="alignment"></select></label>
              <label>差のしきい値<input type="number" name="threshold" min="1" max="255" step="1"></label>
              <label>許容するずれ（px）<input type="number" name="tolerance" min="1" max="50" step="1"></label>
            </div>
          </section>
          <section class="ins-group" data-tabs="compare sight">
            <h3>角度</h3>
            <label>角度の組<select name="preset"></select></label>
            <label data-ref="angleGroup">角度列（左右:上下、カンマ区切り）
              <textarea name="angleText" rows="2" spellcheck="false" placeholder="0:0, 45:10, -90:0"></textarea>
            </label>
            <p class="ins-hint">左右は0が正面、+90が+X側。上下は正の値が上からの視点です。</p>
            <p class="ins-hint" data-ref="angleHint" aria-live="polite"></p>
          </section>
          <section class="ins-group" data-tabs="compare sight" data-ref="framingGroup">
            <h3>画角</h3>
            <label>焦点と倍率<select name="framing"></select></label>
            <p class="ins-hint" data-ref="viewHint"></p>
            <button type="button" data-action="restore-view" data-ref="restoreView">保存した視点をAに反映</button>
          </section>
        </fieldset>
        <div class="ins-run">
          <button type="submit" class="ins-primary" data-ref="run">検査を実行</button>
          <button type="button" data-action="cancel" data-ref="cancel" hidden>中止</button>
        </div>
      </form>
      <details class="ins-saved">
        <summary>条件の保存・呼び出し</summary>
        <fieldset data-ref="savedFields">
          <label>保存済みの条件<select data-ref="savedList"></select></label>
          <div class="ins-actions">
            <button type="button" data-action="load-settings">呼び出す</button>
            <button type="button" data-action="delete-settings">削除</button>
          </div>
          <label>保存名<input type="text" data-ref="savedName" maxlength="80"></label>
          <button type="button" data-action="save-settings">現在の条件を保存</button>
          <div class="ins-actions">
            <button type="button" data-action="export-settings">条件をファイルに書き出す</button>
            <label class="ins-import">条件ファイルを読み込む
              <input type="file" data-ref="settingsFile" accept=".json,application/json">
            </label>
          </div>
          <p class="ins-hint">部位名、角度、視点、比較条件を保存します。資料画像と検査結果は含みません。</p>
        </fieldset>
      </details>
    </aside>
    <section class="ins-result" aria-label="検査結果">
      <div class="ins-status">
        <p data-ref="status" role="status" aria-live="polite"></p>
        <progress data-ref="progress" max="1" value="0" hidden></progress>
      </div>
      <div class="ins-output" data-ref="output"></div>
    </section>
  </div>
</div>
<div class="ins-viewer" data-ref="viewer" role="group" aria-label="画像の拡大表示" hidden>
  <header>
    <h3 data-ref="viewerTitle"></h3>
    <button type="button" data-action="viewer-close" data-ref="viewerClose">一覧に戻る</button>
  </header>
  <div class="ins-viewer-image" data-ref="viewerImage"></div>
  <div class="ins-viewer-info" data-ref="viewerInfo"></div>
  <footer class="ins-actions">
    <button type="button" data-action="viewer-prev" data-ref="viewerPrev">前の画像</button>
    <button type="button" data-action="viewer-next" data-ref="viewerNext">次の画像</button>
    <button type="button" data-action="viewer-save">この画像をPNG保存</button>
    <button type="button" data-action="viewer-apply" data-ref="viewerApply">この視点をAに反映</button>
  </footer>
</div>`;

/* ---------- DOMと書式 ---------- */

function element(tag, properties = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(properties)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'onclick') node.addEventListener('click', value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

function button(text, onclick, className = '') {
  return element('button', {type: 'button', text, onclick, class: className});
}

function fillSelect(select, choices) {
  select.replaceChildren(...Object.entries(choices).map(
    ([value, text]) => element('option', {value, text})
  ));
}

function formatValue(value) {
  if (value === null || value === undefined) return '判定不能';
  if (value === true) return 'あり';
  if (value === false) return 'なし';
  if (typeof value !== 'number') {
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
  if (!Number.isFinite(value)) return '判定不能';
  if (Number.isInteger(value)) return value.toLocaleString('ja-JP');
  return String(Number(value.toPrecision(4)));
}

function formatPoint(point) {
  return `(${point.map(formatValue).join(', ')})`;
}

function formatDegree(value) {
  const rounded = Math.round(value * 10) / 10 || 0;
  return `${rounded > 0 ? '+' : ''}${rounded}°`;
}

function angleLabel({yaw, pitch}) {
  const turn = Math.round(normalizeYaw(yaw) * 10) / 10 || 0;
  const size = Math.abs(turn);
  let name = '斜め後ろ';
  if (size === 0) name = '正面';
  else if (size === 180) name = '背面';
  else if (size === 90) name = '側面';
  else if (size < 90) name = '斜め前';
  const horizontal = size === 0 || size === 180 ? name : `${name} ${formatDegree(turn)}`;
  const tilt = Math.round(pitch * 10) / 10;
  if (!tilt) return horizontal;
  return `${horizontal}・${tilt > 0 ? '上から' : '下から'}${Math.abs(tilt)}°`;
}

function timestamp(date) {
  const two = number => String(number).padStart(2, '0');
  const day = `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}`;
  return `${day}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
}

function safeName(text) {
  const cleaned = String(text)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .slice(0, 60);
  return cleaned || '名称なし';
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = element('a', {href: url, download: name});
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function jsonBlob(value) {
  return new Blob([JSON.stringify(value, null, 2)], {type: 'application/json'});
}

function isFlatValue(value) {
  if (value === null || typeof value !== 'object') return true;
  return Array.isArray(value) && value.every(item => typeof item === 'number');
}

/* 代表箇所は座標の配列と、種類別のオブジェクトのどちらでも一覧にする。 */
function sampleLines(value, label = '') {
  const prefix = label ? `${label}：` : '';
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    if (!value.length) return [];
    if (isFlatValue(value)) return [prefix + formatPoint(value)];
    return value.flatMap(item => sampleLines(item, label));
  }
  if (typeof value !== 'object') return [prefix + formatValue(value)];

  const entries = Object.entries(value).filter(
    ([, item]) => !(Array.isArray(item) && !item.length)
  );
  if (!entries.length) return [];
  if (entries.every(([, item]) => isFlatValue(item))) {
    const line = entries.map(([key, item]) => {
      const text = Array.isArray(item) ? formatPoint(item) : formatValue(item);
      return `${SAMPLE_LABELS[key] ?? key} ${text}`;
    });
    return [prefix + line.join(' / ')];
  }
  return entries.flatMap(([key, item]) => sampleLines(item, SAMPLE_LABELS[key] ?? key));
}

function sampleDetails(samples, title = '代表箇所') {
  const lines = sampleLines(samples);
  if (!lines.length) return element('span', {text: '—'});
  const items = lines.slice(0, MAX_SAMPLES_SHOWN).map(text => element('li', {text}));
  if (lines.length > MAX_SAMPLES_SHOWN) {
    items.push(element('li', {
      text: `ほか${lines.length - MAX_SAMPLES_SHOWN}件（JSONに記録）`
    }));
  }
  return element('details', {class: 'ins-samples'}, [
    element('summary', {text: `${title} ${lines.length}件`}),
    element('ul', {}, items)
  ]);
}

function table(caption, headings, rows) {
  const head = element('tr', {}, headings.map(
    text => element('th', {scope: 'col', text})
  ));
  const body = rows.map(cells => element('tr', {}, cells.map((cell, index) => {
    const tag = index === 0 ? 'th' : 'td';
    const node = element(tag, index === 0 ? {scope: 'row'} : {});
    node.append(cell instanceof Node ? cell : String(cell));
    return node;
  })));
  return element('div', {class: 'ins-table-wrap'}, [
    element('table', {class: 'ins-table'}, [
      element('caption', {text: caption}),
      element('thead', {}, [head]),
      element('tbody', {}, body)
    ])
  ]);
}

function metricList(metrics) {
  const entries = Object.entries(metrics ?? {});
  return element('dl', {class: 'ins-metrics'}, entries.map(([key, value]) =>
    element('div', {}, [
      element('dt', {text: key}),
      element('dd', {text: formatValue(value)})
    ])
  ));
}

function loadStyle() {
  if (document.getElementById('inspection-style')) return;
  document.head.append(element('link', {
    id: 'inspection-style',
    rel: 'stylesheet',
    href: new URL('./inspection.css', import.meta.url).href
  }));
}

/* ---------- パネルの状態 ---------- */

function stageImage(panel) {
  return panel?.stage?.querySelector('img') ?? null;
}

function isShown(panel) {
  return Boolean(panel?.el?.getClientRects().length);
}

function modelReady(panel) {
  return Boolean(
    panel?.root && !panel.busy && !panel.reference && !panel.missing && isShown(panel)
  );
}

function panelKind(panel) {
  if (modelReady(panel)) return 'model';
  const image = stageImage(panel);
  if (isShown(panel) && !panel.busy && image?.complete && image.naturalWidth > 0) {
    return 'artwork';
  }
  return 'none';
}

function panelName(panel) {
  if (panelKind(panel) === 'artwork') {
    const image = stageImage(panel);
    return image?.dataset.localName || image?.alt || '設定画';
  }
  return panel?.a?.name || panel?.a?.id || '名称なし';
}

function snapshot(panel) {
  return {
    root: panel?.root ?? null,
    entry: panel?.a ?? null,
    id: panel?.a?.id ?? null,
    name: panel?.a?.name ?? null,
    source: stageImage(panel)?.src ?? '',
    busy: Boolean(panel?.busy),
    missing: Boolean(panel?.missing),
    reference: Boolean(panel?.reference),
    shown: isShown(panel),
    kind: panelKind(panel)
  };
}

function sameSnapshot(left, right) {
  return Object.keys(left).every(key => left[key] === right[key]);
}

function readDigest(panel) {
  return Promise.resolve(panel?.digest ?? null).then(
    value => value ? String(value) : null,
    () => null
  );
}

function meshVisible(mesh) {
  for (let node = mesh; node; node = node.parent) {
    if (!node.visible) return false;
  }
  return true;
}

/* ---------- 部位名の検索 ---------- */

function normalizeText(text) {
  return String(text ?? '').normalize('NFKC').trim().toLowerCase();
}

function matchParts(list, text) {
  const tokens = String(text ?? '').split(SEPARATOR).map(normalizeText)
    .filter(token => token && token !== '=');
  const found = new Set();
  const missed = [];
  for (const token of tokens) {
    const exact = token.startsWith('=');
    const word = exact ? token.slice(1).trim() : token;
    const matches = list.filter(part => {
      const name = normalizeText(part.name);
      return exact ? name === word : name.includes(word);
    });
    if (!matches.length) missed.push(token);
    matches.forEach(part => found.add(part.id));
  }
  return {
    tokens,
    missed,
    hits: tokens.length ? list.filter(part => found.has(part.id)) : list
  };
}

function shootingIds(list, text, label) {
  const match = matchParts(list, text);
  if (!match.tokens.length) return null;
  if (!match.hits.length) {
    throw new Error(`${label}に、対象メッシュの条件と一致する名前がありません。`);
  }
  return match.hits.map(part => part.id);
}

/* 一部の名前だけが一致しない場合も、未検査を見落とさないよう中止する。 */
function requireMatches(match, label) {
  if (!match.missed.length) return;
  throw new Error(`${label}に、一致する名前がない条件があります：${match.missed.join('、')}`);
}

function selectSelfTargets(list, settings) {
  const target = matchParts(list, settings.target);
  requireMatches(target, '対象メッシュ');
  if (!target.hits.length) throw new Error('検査できるメッシュがありません。');
  return target.hits;
}

function selectGroups(list, settings) {
  const target = matchParts(list, settings.target);
  const other = matchParts(list, settings.other);
  if (!other.tokens.length) throw new Error('相手メッシュの名前を入力してください。');
  requireMatches(target, '対象メッシュ');
  requireMatches(other, '相手メッシュ');

  const otherIds = new Set(other.hits.map(part => part.id));
  let targetParts = target.hits;
  if (!target.tokens.length) {
    targetParts = list.filter(part => !otherIds.has(part.id));
  } else {
    const shared = targetParts.filter(part => otherIds.has(part.id));
    if (shared.length) {
      const names = shared.slice(0, 5).map(part => part.name).join('、');
      throw new Error(`対象と相手に同じメッシュが含まれています：${names}`);
    }
  }
  if (!targetParts.length) throw new Error('対象メッシュに一致する名前がありません。');
  return {target: targetParts, other: other.hits};
}

/* ---------- 角度と画角 ---------- */

function normalizeYaw(yaw) {
  const turn = ((yaw % 360) + 360) % 360;
  return turn > 180 ? turn - 360 : turn;
}

function parseAngles(text) {
  const tokens = String(text).split(SEPARATOR).map(token => token.trim()).filter(Boolean);
  return tokens.map(token => {
    const values = token.normalize('NFKC').split(':').map(value => value.trim());
    if (values.length > 2 || values.some(value => value === '')) {
      throw new Error(`角度「${token}」を読み取れません。「45:10」の形で入力してください。`);
    }
    const [yaw, pitch = 0] = values.map(Number);
    return {yaw, pitch};
  });
}

function validateAngles(angles) {
  if (!angles.length) throw new Error('角度を1つ以上指定してください。');
  if (angles.length > MAX_ANGLES) {
    throw new Error(`角度は最大${MAX_ANGLES}個です（現在${angles.length}個）。`);
  }
  const seen = new Set();
  return angles.map(({yaw, pitch}) => {
    if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) {
      throw new Error('角度に数値ではない値があります。');
    }
    if (Math.abs(yaw) > 360 || Math.abs(pitch) > 90) {
      throw new Error('左右は-360〜360、上下は-90〜90の範囲で指定してください。');
    }
    const angle = {yaw: normalizeYaw(yaw), pitch};
    const key = `${angle.yaw.toFixed(4)}:${pitch.toFixed(4)}`;
    if (seen.has(key)) throw new Error(`同じ角度が重複しています：${angleLabel(angle)}`);
    seen.add(key);
    return angle;
  });
}

function validView(value) {
  const numbers = [value?.yaw, value?.pitch, value?.span, ...(
    Array.isArray(value?.focus) ? value.focus : []
  )];
  return numbers.length === 6 && numbers.every(Number.isFinite)
    && Math.abs(value.yaw) <= 360
    && Math.abs(value.pitch) <= 90
    && value.span >= 1e-5 && value.span <= 100
    && value.focus.every((coordinate) => Math.abs(coordinate) <= 1000);
}

function copyView(value) {
  return {
    yaw: value.yaw,
    pitch: value.pitch,
    focus: Array.from(value.focus),
    span: value.span
  };
}

function presetAngles(settings, camera) {
  switch (settings.preset) {
    case 'six':
      return [0, 45, 90, 180, -90, -45].map(yaw => ({yaw, pitch: 0}));
    case 'twelve':
      return Array.from({length: 12}, (_, index) => ({yaw: index * 30, pitch: 0}));
    case 'updown':
      return [
        {yaw: 0, pitch: -30}, {yaw: 0, pitch: 30},
        {yaw: 45, pitch: -30}, {yaw: 45, pitch: 30},
        {yaw: 180, pitch: -30}, {yaw: 180, pitch: 30}
      ];
    case 'current':
      return [{yaw: camera.yaw, pitch: camera.pitch}];
    default:
      return parseAngles(settings.angleText);
  }
}

/* モーフとボーン変形を反映した、実際に描画される頂点の範囲。行列は呼び出し側で更新しておく。 */
function localBounds(mesh) {
  const geometry = mesh.geometry;
  const position = geometry?.attributes?.position;
  if (!position?.count) return null;
  const indices = geometry.index;
  const start = geometry.drawRange?.start ?? 0;
  const end = Math.min(
    indices ? indices.count : position.count,
    start + (geometry.drawRange?.count ?? Infinity)
  );
  if (end <= start) return null;
  const visited = new Uint8Array(position.count);
  const vertex = mesh.position.clone();
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let offset = start; offset < end; offset += 1) {
    const index = indices ? indices.getX(offset) : offset;
    if (visited[index]) continue;
    visited[index] = 1;
    mesh.getVertexPosition(index, vertex);
    min[0] = Math.min(min[0], vertex.x);
    min[1] = Math.min(min[1], vertex.y);
    min[2] = Math.min(min[2], vertex.z);
    max[0] = Math.max(max[0], vertex.x);
    max[1] = Math.max(max[1], vertex.y);
    max[2] = Math.max(max[2], vertex.z);
  }
  return {min, max};
}

function rootOf(object) {
  let root = object;
  while (root.parent) root = root.parent;
  return root;
}

/* 焦点と同じ表示座標で範囲を求める。モデル側には何も書き込まない。 */
function displayBounds(list) {
  const roots = new Set(list.map(({mesh}) => rootOf(mesh)));
  for (const root of roots) root.updateMatrixWorld(true);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const {mesh} of list) {
    const box = localBounds(mesh);
    if (!box) continue;
    const matrix = mesh.matrixWorld.elements;
    for (let corner = 0; corner < 8; corner += 1) {
      const point = [0, 1, 2].map(axis => (corner >> axis) & 1 ? box.max[axis] : box.min[axis]);
      for (let axis = 0; axis < 3; axis += 1) {
        const value = matrix[axis] * point[0] + matrix[axis + 4] * point[1]
          + matrix[axis + 8] * point[2] + matrix[axis + 12];
        min[axis] = Math.min(min[axis], value);
        max[axis] = Math.max(max[axis], value);
      }
    }
  }
  if (![...min, ...max].every(Number.isFinite)) {
    throw new Error('対象の大きさを計算できませんでした。');
  }
  return {min, max};
}

function fitFrame(list, angles) {
  const {min, max} = displayBounds(list);
  const half = min.map((value, axis) => (max[axis] - value) / 2);
  const extent = axis => axis.reduce((sum, value, index) => sum + Math.abs(value) * half[index], 0);
  let radius = 0;
  for (const {yaw, pitch} of angles) {
    const turn = yaw * Math.PI / 180;
    const tilt = pitch * Math.PI / 180;
    const right = [Math.cos(turn), 0, -Math.sin(turn)];
    const up = [
      -Math.sin(turn) * Math.sin(tilt),
      Math.cos(tilt),
      -Math.cos(turn) * Math.sin(tilt)
    ];
    radius = Math.max(radius, extent(right), extent(up));
  }
  return {
    focus: min.map((value, axis) => (value + max[axis]) / 2),
    span: Math.max(radius * 2 * 1.08, 1e-4)
  };
}

/* ---------- 検査条件 ---------- */

function projectKey() {
  if (typeof project === 'string' && project) return project;
  if (project && typeof project === 'object') {
    return String(project.id ?? project.key ?? project.name ?? 'default');
  }
  return 'default';
}

const STORAGE_KEY = `inspection-settings:${projectKey()}`;

function normalizeSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('検査条件の形式が正しくありません。');
  }
  const settings = {...DEFAULTS};
  for (const [key, choices] of Object.entries(CHOICES)) {
    if (typeof raw[key] === 'string' && Object.hasOwn(choices, raw[key])) {
      settings[key] = raw[key];
    }
  }
  for (const key of ['target', 'other', 'angleText']) {
    if (typeof raw[key] === 'string') settings[key] = raw[key].slice(0, 20000);
  }
  for (const [key, {min, max}] of Object.entries(RANGES)) {
    const value = raw[key];
    if (Number.isInteger(value) && value >= min && value <= max) settings[key] = value;
  }
  settings.diff = raw.diff === true;
  settings.selfOnly = raw.selfOnly === true;
  settings.view = validView(raw.view) ? copyView(raw.view) : null;
  if (settings.framing === 'saved' && !settings.view) settings.framing = 'keep';
  return settings;
}

function readSaved() {
  const text = localStorage.getItem(STORAGE_KEY);
  if (!text) return [];
  const list = JSON.parse(text);
  if (!Array.isArray(list)) throw new Error('保存済みの条件を読み取れません。');
  return list.filter(item => typeof item?.name === 'string' && item.settings);
}

function writeSaved(list) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
}

function usesDiff(settings) {
  return settings.diff && ['ab', 'files'].includes(settings.layout);
}

function describeSettings(settings) {
  const lines = [`対象：${settings.target.trim() || '全体'}`];
  if (settings.tab === 'cross' && settings.selfOnly) {
    lines.push('範囲：各メッシュ内の自己交差');
  } else if (settings.tab === 'cross' || settings.tab === 'sight') {
    lines.push(`相手：${settings.other.trim()}`);
  }
  if (settings.tab === 'compare' || settings.tab === 'sight') {
    lines.push(`角度：${PRESETS[settings.preset]}`);
  }
  if (settings.tab === 'compare') {
    lines.push(`画角：${FRAMINGS[settings.framing]}`, `比較：${LAYOUTS[settings.layout]}`);
    if (!['clay', 'wire'].includes(settings.layout)) lines.push(`材質：${MODES[settings.mode]}`);
    if (settings.layout !== 'lights') lines.push(`照明：${LIGHTS[settings.light]}`);
    if (usesDiff(settings)) {
      lines.push(
        `差分：${CV_MODES[settings.cvMode]}・${ALIGNMENTS[settings.alignment]}`
        + `・しきい値${settings.threshold}・許容${settings.tolerance}px`
      );
    }
  }
  return lines;
}

/* ---------- 非同期処理と画像 ---------- */

function pause() {
  return new Promise(resolve => setTimeout(resolve, 16));
}

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      promise.catch(() => {});
      reject(signal.reason);
      return;
    }
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, {once: true});
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

function openWorker(file, signal) {
  const worker = new Worker(new URL(file, import.meta.url));
  return {
    run(message, transfer = []) {
      const answer = new Promise((resolve, reject) => {
        worker.onmessage = ({data}) => {
          if (!data || data.error) {
            reject(new Error(data?.error || '計算処理から結果を受け取れませんでした。'));
          } else {
            resolve(data);
          }
        };
        worker.onerror = event => {
          event.preventDefault();
          reject(new Error(`計算処理でエラーが発生しました。${event.message ?? ''}`));
        };
        worker.onmessageerror = () => reject(new Error('計算結果を読み取れませんでした。'));
        worker.postMessage(message, transfer);
      });
      return abortable(answer, signal);
    },
    close() {
      worker.terminate();
    }
  };
}

function whiteCanvas(width, height = width) {
  const canvas = element('canvas', {width, height});
  const context = canvas.getContext('2d', {willReadFrequently: true});
  context.fillStyle = '#fff';
  context.fillRect(0, 0, width, height);
  return {canvas, context};
}

function squareCopy(source) {
  const {canvas, context} = whiteCanvas(IMAGE_SIZE);
  const scale = Math.min(IMAGE_SIZE / source.width, IMAGE_SIZE / source.height);
  const width = source.width * scale;
  const height = source.height * scale;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, (IMAGE_SIZE - width) / 2, (IMAGE_SIZE - height) / 2, width, height);
  return canvas;
}

async function fileCanvas(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`資料画像「${file.name}」を読み込めませんでした。`);
  }
  try {
    return squareCopy(bitmap);
  } finally {
    bitmap.close();
  }
}

function imageData(canvas) {
  return canvas.getContext('2d', {willReadFrequently: true})
    .getImageData(0, 0, canvas.width, canvas.height);
}

function dataCanvas(data) {
  const canvas = element('canvas', {width: data.width, height: data.height});
  canvas.getContext('2d').putImageData(data, 0, 0);
  return canvas;
}

function canvasBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      blob => blob ? resolve(blob) : reject(new Error('PNG画像を作成できませんでした。')),
      'image/png'
    );
  });
}

function comparisonColumns(settings, kindB) {
  const {layout, mode, light} = settings;
  const model = (source, itemMode = mode, itemLight = light) => ({
    source,
    mode: itemMode,
    light: itemLight,
    title: `${source}：${MODES[itemMode]}・${LIGHTS[itemLight]}`
  });
  const columns = [];
  if (layout === 'lights') {
    columns.push(...Object.keys(LIGHTS).map(item => model('A', mode, item)));
  } else if (layout === 'clay' || layout === 'wire') {
    columns.push(model('A', 'color'), model('A', layout));
  } else {
    columns.push(model('A'));
  }
  if (layout === 'ab') {
    if (kindB === 'none') throw new Error('Bにモデルか設定画を表示してから実行してください。');
    columns.push(kindB === 'model' ? model('B') : {source: 'artwork', title: 'B：設定画'});
  }
  if (layout === 'files') columns.push({source: 'file', title: '資料画像'});
  if (usesDiff(settings)) {
    columns.push({source: 'diff', title: `差分：${CV_MODES[settings.cvMode]}`});
  }
  return columns;
}

/* ---------- 比較シート ---------- */

const PAGE = {width: 1920, height: 1080, margin: 40, header: 136, footer: 34};
const CELL = {size: 370, caption: 66, gap: 14, groupGap: 30, rowGap: 14};
const SHEET_FONT = '"Yu Gothic UI", "Hiragino Sans", "Noto Sans JP", sans-serif';

function drawText(context, text, x, y, width, font, color = '#222') {
  context.font = `${font} ${SHEET_FONT}`;
  context.fillStyle = color;
  let line = String(text).replace(/\s+/g, ' ');
  if (context.measureText(line).width > width) {
    const letters = Array.from(line);
    let low = 0;
    let high = letters.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      const candidate = `${letters.slice(0, middle).join('')}…`;
      if (context.measureText(candidate).width <= width) low = middle;
      else high = middle - 1;
    }
    line = `${letters.slice(0, low).join('')}…`;
  }
  context.fillText(line, x, y);
}

function sheetLayout(columnCount) {
  const width = PAGE.width - PAGE.margin * 2;
  const size = Math.floor(Math.min(
    CELL.size,
    (width - CELL.gap * (columnCount - 1)) / columnCount
  ));
  const groupWidth = columnCount * size + (columnCount - 1) * CELL.gap;
  const perRow = Math.max(1, Math.floor(
    (width + CELL.groupGap) / (groupWidth + CELL.groupGap)
  ));
  const rowHeight = size + CELL.caption + CELL.rowGap;
  const rows = Math.max(1, Math.floor(
    (PAGE.height - PAGE.header - PAGE.footer) / rowHeight
  ));
  return {size, groupWidth, perRow, rowHeight, perPage: perRow * rows};
}

function drawSheetHeader(context, record, page, pageCount) {
  const width = PAGE.width - PAGE.margin * 2;
  const {a, b} = record.models;
  const digest = model => model?.digest ? `SHA-256 ${model.digest.slice(0, 16)}` : 'SHA-256 未取得';
  const compared = record.settings.layout === 'ab'
    ? `　｜　B：${b.name}（${digest(b)}）`
    : '';
  drawText(context, `${TABS[record.kind]}　${page + 1} / ${pageCount}`, PAGE.margin, 42, width, '700 26px');
  drawText(context, `A：${a.name}（${digest(a)}）${compared}`, PAGE.margin, 72, width, '18px');
  drawText(context, record.conditions.join('　｜　'), PAGE.margin, 98, width, '16px', '#444');
  drawText(context, `メモ：${record.memo || 'なし'}`, PAGE.margin, 122, width, '16px', '#444');
  drawText(
    context,
    `検査時刻：${new Date(record.createdAt).toLocaleString('ja-JP')}　静止状態の比較`,
    PAGE.margin,
    PAGE.height - 14,
    width,
    '14px',
    '#666'
  );
}

async function drawSheetCell(context, frame, cell, x, y, size) {
  const bitmap = await createImageBitmap(cell.blob);
  context.drawImage(bitmap, x, y, size, size);
  bitmap.close();
  context.strokeStyle = '#bbb';
  context.strokeRect(x + 0.5, y + 0.5, size - 1, size - 1);
  const metrics = Object.entries(cell.info.metrics ?? {})
    .map(([key, value]) => `${key} ${formatValue(value)}`);
  const notes = [cell.info.note, cell.info.warning, ...metrics, cell.info.legend].filter(Boolean);
  drawText(context, frame.label, x, y + size + 20, size, '700 16px');
  drawText(context, cell.info.title, x, y + size + 40, size, '14px');
  drawText(context, notes.join(' / '), x, y + size + 59, size, '13px', '#555');
}

/* 必要な段数を変えずに、各段の枚数ができるだけ揃う列数を返す。 */
function balancedColumns(count, maxPerRow) {
  const rows = Math.ceil(count / maxPerRow);
  return Math.ceil(count / rows);
}

async function renderSheets(result, onPage) {
  const {frames, record} = result;
  const layout = sheetLayout(frames[0].cells.length);
  const pageCount = Math.ceil(frames.length / layout.perPage);
  const sheets = [];
  for (let page = 0; page < pageCount; page += 1) {
    await onPage(page, pageCount);
    const {canvas, context} = whiteCanvas(PAGE.width, PAGE.height);
    drawSheetHeader(context, record, page, pageCount);
    const group = frames.slice(page * layout.perPage, (page + 1) * layout.perPage);
    const perRow = balancedColumns(group.length, layout.perRow);
    for (const [index, frame] of group.entries()) {
      const row = Math.floor(index / perRow);
      const rowCount = Math.min(perRow, group.length - row * perRow);
      const rowWidth = rowCount * layout.groupWidth + (rowCount - 1) * CELL.groupGap;
      const left = Math.round((PAGE.width - rowWidth) / 2)
        + (index % perRow) * (layout.groupWidth + CELL.groupGap);
      const top = PAGE.header + row * layout.rowHeight;
      for (const [column, cell] of frame.cells.entries()) {
        const x = left + column * (layout.size + CELL.gap);
        await drawSheetCell(context, frame, cell, x, top, layout.size);
      }
    }
    sheets.push(await canvasBlob(canvas));
  }
  return sheets;
}

/* ---------- ダイアログ ---------- */

class InspectionDialog {
  constructor(panels) {
    this.panels = panels;
    [this.a, this.b] = panels;
    this.tab = DEFAULTS.tab;
    this.savedView = null;
    this.partsA = [];
    this.files = [];
    this.results = {};
    this.preview = null;
    this.controller = null;
    this.exporting = false;
    this.closed = false;
    this.viewerItems = [];
    this.viewerIndex = 0;
    this.viewerOrigin = null;
    this.filters = {};
    this.build();
    const remember = installExtras(this, {
      projectKey,
      parts,
      geometry,
      matchParts,
      requireMatches,
      modelReady,
      openWorker,
      download,
      jsonBlob
    });
    this.remember = record => {
      try {
        remember(record);
      } catch (error) {
        console.warn('検査履歴を保存できませんでした。', error);
      }
    };
    this.addSuiteButton();
  }

  /* 画面の組み立て */

  addSuiteButton() {
    const button = document.createElement('button');
    button.id = 'insSuiteOpen';
    button.type = 'button';
    button.textContent = '一括検査';
    button.onclick = () => this.guard(() => {
      const api = window.PRISMD || getSuite(this.panels);
      return openDesk(api, projectKey());
    });

    const vertices = this.dialog.querySelector('#insVertices');
    if (vertices) {
      vertices.after(button);
    } else {
      this.dialog.querySelector('.ins-head')?.append(button);
    }
  }

  build() {
    this.dialog = element('dialog', {
      id: 'inspection',
      class: 'ins-dialog',
      'aria-labelledby': 'inspection-title'
    });
    this.dialog.innerHTML = TEMPLATE;
    this.refs = {};
    for (const node of this.dialog.querySelectorAll('[data-ref]')) {
      this.refs[node.dataset.ref] = node;
    }
    this.controls = this.refs.form.elements;
    this.buildTabs();
    this.filters.target = this.buildFilter('target', '空欄は全体', this.refs.targetFilter);
    this.filters.other = this.buildFilter('other', '遮る・交差する部位', this.refs.otherFilter);
    for (const [name, choices] of Object.entries(CHOICES)) {
      if (this.controls[name]) fillSelect(this.controls[name], choices);
    }
    this.bindEvents();
  }

  buildTabs() {
    this.refs.tabs.append(...Object.entries(TABS).map(([key, text]) => {
      const tab = button(text, () => this.selectTab(key));
      tab.setAttribute('role', 'tab');
      tab.dataset.tab = key;
      return tab;
    }));
  }

  buildFilter(name, placeholder, container) {
    const input = element('input', {
      type: 'text',
      name,
      placeholder,
      autocomplete: 'off',
      spellcheck: false,
      'aria-label': name === 'target' ? '対象メッシュ名' : '相手メッシュ名'
    });
    const status = element('p', {class: 'ins-filter-status', 'aria-live': 'polite'});
    const names = element('p', {class: 'ins-filter-names'});
    const choices = element('div', {class: 'ins-filter-choices'});
    const actions = element('div', {class: 'ins-actions'}, [
      button('1枚で確認', () => this.guard(() => this.previewFilter(name))),
      button('表示中を入力', () => this.guard(() => this.useVisibleParts(name))),
      button('空にする', () => this.setFilter(name, ''))
    ]);
    container.append(
      input,
      element('p', {
        class: 'ins-hint',
        text: '名前の一部で検索します。カンマ区切りはいずれかに一致、「=名前」は完全一致です。'
      }),
      status,
      names,
      actions,
      element('details', {}, [element('summary', {text: '一覧から追加'}), choices])
    );
    return {input, status, names, choices};
  }

  bindEvents() {
    for (const type of BLOCKED_EVENTS) {
      this.dialog.addEventListener(type, event => event.stopPropagation());
    }
    for (const type of ['dragover', 'drop']) {
      this.dialog.addEventListener(type, event => {
        if (!event.target.closest('input, textarea')) event.preventDefault();
      });
    }
    this.dialog.addEventListener('keydown', event => this.handleKey(event));
    this.dialog.addEventListener('cancel', event => {
      if (event.target !== this.dialog) return;
      if (!this.refs.viewer.hidden) {
        event.preventDefault();
        this.closeViewer();
      }
    });
    this.dialog.addEventListener('close', () => this.dispose());
    this.dialog.addEventListener('click', event => {
      const action = event.target.closest('[data-action]')?.dataset.action;
      if (action) this.guard(() => this.handleAction(action));
    });
    this.refs.form.addEventListener('submit', event => {
      event.preventDefault();
      this.start();
    });
    this.refs.form.addEventListener('input', () => this.updateForm());
    this.refs.form.addEventListener('change', () => this.updateForm());
    this.refs.files.addEventListener('change', () => this.guard(() => this.addFiles()));
    this.refs.settingsFile.addEventListener('change', () => this.guard(() => this.importSettings()));
    this.refs.savedName.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        this.guard(() => this.saveSettings());
      }
    });
  }

  handleKey(event) {
    if (this.refs.viewer.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      this.closeViewer();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      this.moveViewer(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      this.moveViewer(1);
    }
  }

  handleAction(action) {
    const actions = {
      close: () => this.dialog.close(),
      cancel: () => this.controller?.abort(new Error('検査を中止しました。')),
      'restore-view': () => this.applyToA(this.savedView),
      'load-settings': () => this.loadSettings(),
      'delete-settings': () => this.deleteSettings(),
      'save-settings': () => this.saveSettings(),
      'export-settings': () => this.exportSettings(),
      'viewer-close': () => this.closeViewer(),
      'viewer-prev': () => this.moveViewer(-1),
      'viewer-next': () => this.moveViewer(1),
      'viewer-save': () => this.saveViewerImage(),
      'viewer-apply': () => this.applyToA(this.viewerItems[this.viewerIndex]?.view)
    };
    return actions[action]?.();
  }

  async guard(task) {
    try {
      await task();
    } catch (error) {
      this.showStatus(error?.message || '処理に失敗しました。', 'error');
    }
  }

  open() {
    loadStyle();
    document.body.append(this.dialog);
    this.dialog.showModal();
    this.writeForm(DEFAULTS);
    this.guard(() => this.refreshPanels());
    this.guard(() => this.refreshSavedList());
    this.selectTab(this.tab);
    this.guard(() => this.capturePreview());
    this.timer = setInterval(() => this.watchPanels(), WATCH_INTERVAL);
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.controller?.abort(new Error('検証画面を閉じました。'));
    Object.keys(this.results).forEach(tab => this.releaseResult(tab));
    this.viewerItems = [];
    this.files = [];
    this.preview = null;
    this.dialog.remove();
  }

  showStatus(text, type = 'info') {
    this.refs.status.textContent = text;
    this.refs.status.dataset.type = type;
  }

  showProgress(text, done = null, total = null) {
    this.showStatus(text, 'running');
    if (total) {
      this.refs.progress.max = total;
      this.refs.progress.value = done;
    } else {
      this.refs.progress.removeAttribute('value');
    }
  }

  setRunning(running) {
    this.refs.fields.disabled = running;
    this.refs.savedFields.disabled = running;
    this.refs.cancel.hidden = !running;
    this.refs.progress.hidden = !running;
    this.refs.run.disabled = running || !modelReady(this.a);
    for (const tab of this.refs.tabs.children) tab.disabled = running;
  }

  /* モデルの監視 */

  refreshPanels() {
    this.snapshots = [snapshot(this.a), snapshot(this.b)];
    this.partsA = [];
    const kindB = panelKind(this.b);
    const kindText = {model: 'モデル', artwork: '設定画'};
    this.refs.nameA.textContent = modelReady(this.a)
      ? panelName(this.a)
      : 'モデルを表示できていません';
    this.refs.nameB.textContent = kindB === 'none'
      ? 'なし'
      : `${panelName(this.b)}（${kindText[kindB]}）`;
    this.refs.run.disabled = Boolean(this.controller) || !modelReady(this.a);
    if (modelReady(this.a)) this.partsA = parts(this.a);
    else this.showStatus('Aにモデルを表示してから検査してください。', 'error');
    this.refreshChoices();
    this.updateForm();
  }

  panelsChanged(reference = this.snapshots) {
    return !sameSnapshot(reference[0], snapshot(this.a))
      || !sameSnapshot(reference[1], snapshot(this.b));
  }

  watchPanels() {
    if (this.closed || !this.panelsChanged()) return;
    this.controller?.abort(new Error('検査中に表示モデルが変わったため中止しました。'));
    for (const result of Object.values(this.results)) result.stale = true;
    this.preview = null;
    this.closeViewer();
    this.guard(() => {
      this.refreshPanels();
      if (modelReady(this.a)) {
        this.capturePreview();
        if (!this.controller) this.showStatus('表示モデルの変更を反映しました。');
      }
    });
    this.renderOutput();
  }

  capturePreview() {
    if (!modelReady(this.a)) return;
    const camera = view(this.a);
    const canvas = shoot(this.a, {
      ...camera,
      mode: 'color',
      light: 'normal',
      ids: null,
      size: IMAGE_SIZE
    });
    this.preview = {canvas: squareCopy(canvas), label: angleLabel(camera)};
    if (!this.results[this.tab]) this.renderOutput();
  }

  /* 条件フォーム */

  selectTab(tab) {
    if (this.controller) return;
    this.tab = tab;
    for (const node of this.refs.tabs.children) {
      node.setAttribute('aria-selected', String(node.dataset.tab === tab));
    }
    this.updateForm();
    this.renderOutput();
  }

  readForm() {
    const controls = this.controls;
    const settings = {tab: this.tab, view: this.savedView ? copyView(this.savedView) : null};
    for (const key of ['target', 'other', 'preset', 'angleText', 'framing',
      'layout', 'mode', 'light', 'cvMode', 'alignment']) {
      settings[key] = controls[key].value;
    }
    settings.diff = controls.diff.checked;
    settings.selfOnly = controls.selfOnly.checked;
    for (const key of Object.keys(RANGES)) {
      settings[key] = controls[key].value.trim() === '' ? NaN : Number(controls[key].value);
    }
    return settings;
  }

  readValidForm() {
    const settings = this.readForm();
    for (const [key, {label, min, max}] of Object.entries(RANGES)) {
      const value = settings[key];
      if (Number.isInteger(value) && value >= min && value <= max) continue;
      if (settings.tab === 'compare' && usesDiff(settings)) {
        throw new Error(`${label}は${min}〜${max}の整数で指定してください。`);
      }
      settings[key] = DEFAULTS[key];
    }
    return settings;
  }

  writeForm(settings) {
    this.savedView = settings.view ? copyView(settings.view) : null;
    for (const key of ['target', 'other', 'preset', 'angleText', 'framing', 'layout',
      'mode', 'light', 'cvMode', 'alignment', 'threshold', 'tolerance']) {
      this.controls[key].value = settings[key];
    }
    this.controls.diff.checked = settings.diff;
    this.controls.selfOnly.checked = settings.selfOnly;
  }

  updateForm() {
    if (!this.snapshots) return;
    const settings = this.readForm();
    for (const group of this.refs.form.querySelectorAll('[data-tabs]')) {
      group.hidden = !group.dataset.tabs.split(' ').includes(this.tab);
    }
    const {layout} = settings;
    if (this.tab === 'cross' && settings.selfOnly) this.refs.otherGroup.hidden = true;
    this.refs.fileGroup.hidden = layout !== 'files';
    this.refs.modeGroup.hidden = layout === 'clay' || layout === 'wire';
    this.refs.lightGroup.hidden = layout === 'lights';
    this.refs.diffGroup.hidden = !['ab', 'files'].includes(layout);
    this.refs.cvGroup.hidden = !usesDiff(settings);
    this.refs.angleGroup.hidden = settings.preset !== 'custom';
    this.refs.framingGroup.hidden = this.tab !== 'compare' && !this.savedView;
    this.refs.restoreView.hidden = !this.savedView;
    this.controls.framing.querySelector('[value="saved"]').disabled = !this.savedView;
    this.refs.viewHint.textContent = this.savedView
      ? `保存した視点：${angleLabel(this.savedView)}`
      : '条件を保存すると、そのときのAの視点も記録します。';
    this.refs.layoutHint.textContent = this.layoutHint(layout);
    this.updateAngleHint(settings);
    this.updateFilter('target', settings.target);
    this.updateFilter('other', settings.other);
    this.renderFiles(settings);
  }

  layoutHint(layout) {
    if (layout === 'files') return '資料画像を角度と同じ順番・同じ枚数で割り当てます。';
    if (layout !== 'ab') return '';
    return {
      model: 'Bのモデルを、Aと同じ角度・画角・部位名の条件で撮影します。',
      artwork: 'Bの設定画1枚を、すべての角度で繰り返し並べます。',
      none: 'Bにモデルか設定画を表示すると比較できます。'
    }[this.snapshots[1].kind];
  }

  updateAngleHint(settings) {
    if (!modelReady(this.a)) {
      this.refs.angleHint.textContent = '';
      return;
    }
    try {
      const angles = this.resolveAngles(settings);
      this.refs.angleHint.textContent = `${angles.length}方向：${angles.map(angleLabel).join('、')}`;
    } catch (error) {
      this.refs.angleHint.textContent = error.message;
    }
  }

  updateFilter(name, text) {
    const {status, names} = this.filters[name];
    const match = matchParts(this.partsA, text);
    if (!match.tokens.length) {
      status.textContent = name === 'target'
        ? `全体（全${this.partsA.length}個）`
        : '未入力';
      names.textContent = '';
      return;
    }
    const missed = match.missed.length ? `　一致なし：${match.missed.join('、')}` : '';
    status.textContent = `${match.hits.length}個が一致${missed}`;
    const shown = match.hits.slice(0, MAX_NAMES_SHOWN).map(
      part => meshVisible(part.mesh) ? part.name : `${part.name}（非表示）`
    );
    const rest = match.hits.length - shown.length;
    names.textContent = shown.join('、') + (rest > 0 ? ` ほか${rest}個` : '');
  }

  refreshChoices() {
    for (const name of ['target', 'other']) {
      this.filters[name].choices.replaceChildren(...this.partsA.map(part =>
        button(part.name || '名称なし', () => this.guard(() => this.addPart(name, part)))
      ));
    }
  }

  exactToken(part) {
    if (!part.name || SEPARATOR.test(part.name)) {
      throw new Error(`「${part.name || '名称なし'}」は名前にカンマを含むか空のため、完全一致で指定できません。`);
    }
    return `=${part.name}`;
  }

  setFilter(name, text) {
    this.filters[name].input.value = text;
    this.updateForm();
  }

  addPart(name, part) {
    const token = this.exactToken(part);
    const tokens = this.filters[name].input.value.split(SEPARATOR)
      .map(item => item.trim()).filter(Boolean);
    if (!tokens.includes(token)) tokens.push(token);
    this.setFilter(name, tokens.join(', '));
  }

  useVisibleParts(name) {
    const visible = this.partsA.filter(part => meshVisible(part.mesh));
    if (!visible.length) throw new Error('表示中のメッシュがありません。');
    const tokens = new Set(visible.map(part => this.exactToken(part)));
    this.setFilter(name, [...tokens].join(', '));
  }

  previewFilter(name) {
    this.requireModel();
    const settings = this.readForm();
    const match = matchParts(this.partsA, settings[name]);
    if (name === 'other' && !match.tokens.length) {
      throw new Error('相手メッシュの名前を入力してください。');
    }
    if (!match.hits.length) throw new Error('一致するメッシュがありません。');
    const title = name === 'target' ? '対象メッシュの確認' : '相手メッシュの確認';
    this.showParts(match.tokens.length ? match.hits : null, title);
  }

  requireModel() {
    if (!modelReady(this.a)) throw new Error('Aにモデルを表示してから検査してください。');
  }

  camera(settings) {
    return settings.framing === 'saved' && settings.view ? settings.view : view(this.a);
  }

  resolveAngles(settings) {
    return validateAngles(presetAngles(settings, this.camera(settings)));
  }

  framingParts(list, settings) {
    const match = matchParts(list, settings.target);
    const useTarget = settings.framing === 'target' && match.tokens.length;
    return useTarget
      ? match.hits
      : list.filter(part => meshVisible(part.mesh));
  }

  resolveFrame(settings, angles, partsB = []) {
    if (settings.framing === 'whole' || settings.framing === 'target') {
      const listA = this.framingParts(this.partsA, settings);
      if (!listA.length) throw new Error('画角を合わせるメッシュがありません。');
      const listB = partsB.length ? this.framingParts(partsB, settings) : [];
      return fitFrame([...listA, ...listB], angles);
    }
    const {focus, span} = this.camera(settings);
    return {focus: Array.from(focus), span};
  }

  /* 資料画像 */

  addFiles() {
    const selected = Array.from(this.refs.files.files);
    this.refs.files.value = '';
    if (this.files.length + selected.length > MAX_ANGLES) {
      throw new Error(`資料画像は最大${MAX_ANGLES}枚です。`);
    }
    this.files.push(...selected);
    this.updateForm();
  }

  renderFiles(settings) {
    let angles = [];
    try {
      if (modelReady(this.a)) angles = this.resolveAngles(settings);
    } catch {
      angles = [];
    }
    this.refs.fileList.replaceChildren(...this.files.map((file, index) => {
      const up = button('上へ', () => {
        [this.files[index - 1], this.files[index]] = [this.files[index], this.files[index - 1]];
        this.updateForm();
      });
      up.disabled = index === 0;
      const remove = button('外す', () => {
        this.files.splice(index, 1);
        this.updateForm();
      });
      const label = angles[index] ? angleLabel(angles[index]) : '割り当て先なし';
      return element('li', {}, [
        element('span', {text: `${label} ← ${file.name}`}),
        up,
        remove
      ]);
    }));
  }

  /* 条件の保存 */

  refreshSavedList(selected = '') {
    const list = readSaved();
    const options = list.map(({name}) => element('option', {value: name, text: name}));
    if (!options.length) options.push(element('option', {value: '', text: '保存した条件はありません'}));
    this.refs.savedList.replaceChildren(...options);
    if (selected) this.refs.savedList.value = selected;
  }

  settingsForSave() {
    const settings = this.readValidForm();
    if (settings.framing !== 'saved') {
      this.requireModel();
      settings.view = copyView(view(this.a));
    }
    return settings;
  }

  saveSettings() {
    const name = this.refs.savedName.value.trim();
    if (!name) throw new Error('保存名を入力してください。');
    const list = readSaved();
    const index = list.findIndex(item => item.name === name);
    if (index < 0 && list.length >= MAX_SAVED) {
      throw new Error(`保存できる条件は${MAX_SAVED}件までです。`);
    }
    const item = {name, settings: this.settingsForSave()};
    if (index >= 0) {
      if (!window.confirm(`保存済みの条件「${name}」を上書きしますか？`)) return;
      list[index] = item;
    } else {
      list.push(item);
    }
    writeSaved(list);
    this.refreshSavedList(name);
    this.showStatus(`条件「${name}」を保存しました。`);
  }

  loadSettings() {
    const name = this.refs.savedList.value;
    const item = readSaved().find(entry => entry.name === name);
    if (!item) throw new Error('呼び出す条件を選んでください。');
    this.useSettings(item.settings);
    this.refs.savedName.value = name;
    this.showStatus(`条件「${name}」を呼び出しました。`);
  }

  deleteSettings() {
    const name = this.refs.savedList.value;
    if (!name) throw new Error('削除する条件を選んでください。');
    if (!window.confirm(`保存済みの条件「${name}」を削除しますか？`)) return;
    writeSaved(readSaved().filter(item => item.name !== name));
    this.refreshSavedList();
    this.showStatus(`条件「${name}」を削除しました。`);
  }

  useSettings(raw) {
    const settings = normalizeSettings(raw);
    if (settings.framing === 'keep' && settings.view) settings.framing = 'saved';
    this.writeForm(settings);
    this.selectTab(settings.tab);
  }

  exportSettings() {
    const content = {type: SETTINGS_TYPE, version: 1, settings: this.settingsForSave()};
    const name = this.refs.savedName.value.trim() || TABS[this.tab];
    download(jsonBlob(content), `検証条件_${safeName(name)}.json`);
    this.showStatus('検査条件を書き出しました。');
  }

  async importSettings() {
    const [file] = this.refs.settingsFile.files;
    this.refs.settingsFile.value = '';
    if (!file) return;
    if (file.size > 1024 * 1024) throw new Error('条件ファイルが大きすぎます。');
    let content;
    try {
      content = JSON.parse(await file.text());
    } catch {
      throw new Error('条件ファイルをJSONとして読み取れませんでした。');
    }
    if (this.closed || this.controller) return;
    if (content?.type !== SETTINGS_TYPE || content.version !== 1) {
      throw new Error('この画面で書き出した条件ファイルではありません。');
    }
    this.useSettings(content.settings);
    this.showStatus(`条件ファイル「${file.name}」を読み込みました。`);
  }

  /* 検査の実行 */

  async start() {
    if (this.controller || this.exporting || this.closed) return;
    const tab = this.tab;
    const controller = new AbortController();
    this.controller = controller;
    this.closeViewer();
    this.releaseResult(tab);
    this.renderOutput();
    this.setRunning(true);
    try {
      this.requireModel();
      if (this.panelsChanged()) this.refreshPanels();
      const settings = this.readValidForm();
      const run = this.createRun(settings, controller.signal);
      const runners = {
        compare: () => this.runCompare(run),
        mesh: () => this.runMesh(run),
        cross: () => this.runCross(run),
        sight: () => this.runSight(run)
      };
      const output = await runners[tab]();
      const record = await this.createRecord(run, output.details);
      run.check();
      this.storeResult(tab, {...output, record, stale: false});
      this.showStatus('検査が完了しました。', 'success');
    } catch (error) {
      this.showStatus(error?.message || '検査に失敗しました。', 'error');
    } finally {
      this.controller = null;
      if (!this.closed) {
        this.setRunning(false);
        this.renderOutput();
      }
    }
  }

  createRun(settings, signal) {
    const snapshots = [snapshot(this.a), snapshot(this.b)];
    const describe = (panel, state) => ({
      id: state.kind === 'model' ? state.id : null,
      name: panelName(panel),
      kind: state.kind
    });
    return {
      settings,
      signal,
      kindB: snapshots[1].kind,
      models: {
        a: describe(this.a, snapshots[0]),
        b: snapshots[1].kind === 'none' ? null : describe(this.b, snapshots[1])
      },
      digests: [this.a, this.b].map((panel, index) => (
        snapshots[index].kind === 'model' ? readDigest(panel) : null
      )),
      createdAt: new Date().toISOString(),
      check: () => {
        signal.throwIfAborted();
        if (this.panelsChanged(snapshots)) {
          throw new Error('検査中に表示モデルが変わったため中止しました。');
        }
      }
    };
  }

  async createRecord(run, details) {
    this.showProgress('モデルの識別値を確認しています。');
    const [digestA, digestB] = await abortable(Promise.all(run.digests), run.signal);
    return {
      type: 'inspection-result',
      version: 1,
      kind: run.settings.tab,
      createdAt: run.createdAt,
      memo: '',
      models: {
        a: {...run.models.a, digest: digestA},
        b: run.models.b && {...run.models.b, digest: digestB}
      },
      conditions: describeSettings(run.settings),
      settings: run.settings,
      scope: '静止状態の観察結果です。数値だけで良否を判定するものではありません。',
      ...details
    };
  }

  async runCompare(run) {
    const {settings} = run;
    const angles = this.resolveAngles(settings);
    const columns = comparisonColumns(settings, run.kindB);
    const total = angles.length * columns.length;
    if (total > MAX_IMAGES) {
      throw new Error(`画像は最大${MAX_IMAGES}枚です（現在の条件では${total}枚）。`);
    }
    const files = [...this.files];
    if (settings.layout === 'files' && files.length !== angles.length) {
      throw new Error(`資料画像は角度と同じ枚数にしてください（角度${angles.length}、画像${files.length}）。`);
    }
    const usesB = settings.layout === 'ab' && run.kindB === 'model';
    const partsB = usesB ? parts(this.b) : [];
    const job = {
      run,
      columns,
      files,
      frame: this.resolveFrame(settings, angles, partsB),
      idsA: shootingIds(this.partsA, settings.target, 'A'),
      idsB: usesB ? shootingIds(partsB, settings.target, 'B') : null,
      worker: usesDiff(settings) ? openWorker('./vision-worker.js', run.signal) : null,
      done: 0,
      total
    };
    try {
      const frames = [];
      for (const [index, angle] of angles.entries()) {
        frames.push(await this.captureFrame(job, angle, index));
      }
      return {
        frames,
        details: {
          imageSize: IMAGE_SIZE,
          view: job.frame,
          targets: this.targetRecord(settings.target),
          frames: frames.map(frame => ({
            label: frame.label,
            yaw: frame.view.yaw,
            pitch: frame.view.pitch,
            images: frame.cells.map(cell => cell.info)
          }))
        }
      };
    } finally {
      job.worker?.close();
    }
  }

  targetRecord(text) {
    const match = matchParts(this.partsA, text);
    return {
      whole: !match.tokens.length,
      names: match.hits
        .filter(part => match.tokens.length || meshVisible(part.mesh))
        .map(part => part.name),
      missed: match.missed
    };
  }

  async captureFrame(job, angle, index) {
    const frameView = {...angle, ...job.frame};
    const label = angleLabel(angle);
    const canvases = [];
    const cells = [];
    for (const column of job.columns) {
      this.showProgress(`${label}：${column.title}（${job.done + 1} / ${job.total}枚）`, job.done, job.total);
      await pause();
      job.run.check();
      const {canvas, ...extra} = await this.captureCell(job, column, frameView, index, canvases);
      job.run.check();
      canvases.push(canvas);
      job.done += 1;
      const number = String(job.done).padStart(3, '0');
      const angleName = `yaw${Math.round(angle.yaw)}_pitch${Math.round(angle.pitch)}`;
      cells.push({
        blob: await canvasBlob(canvas),
        info: {
          title: column.title,
          source: column.source,
          mode: column.mode ?? null,
          light: column.light ?? null,
          file: `frames/${number}_${column.source}_${angleName}.png`,
          ...extra
        }
      });
    }
    return {label, view: frameView, cells};
  }

  async captureCell(job, column, frameView, index, canvases) {
    const {settings, signal} = job.run;
    switch (column.source) {
      case 'A':
      case 'B': {
        const isA = column.source === 'A';
        const canvas = shoot(isA ? this.a : this.b, {
          ...frameView,
          mode: column.mode,
          light: column.light,
          ids: isA ? job.idsA : job.idsB,
          size: IMAGE_SIZE
        });
        return {canvas: squareCopy(canvas)};
      }
      case 'artwork':
        return {
          canvas: squareCopy(artwork(this.b, IMAGE_SIZE)),
          note: job.total > job.columns.length ? '同じ設定画を全角度で使用' : ''
        };
      case 'file': {
        const file = job.files[index];
        return {
          canvas: await abortable(fileCanvas(file), signal),
          referenceName: file.name,
          note: `資料：${file.name}`
        };
      }
      default: {
        const answer = await job.worker.run({
          a: imageData(canvases[0]),
          b: imageData(canvases[1]),
          options: {
            mode: settings.cvMode,
            alignment: settings.alignment,
            threshold: settings.threshold,
            tolerance: settings.tolerance,
            region: null,
            pointsA: [],
            pointsB: []
          }
        });
        return {
          canvas: squareCopy(dataCanvas(answer.image)),
          metrics: answer.metrics ?? {},
          warning: answer.warning ?? '',
          legend: answer.legend ?? ''
        };
      }
    }
  }

  async analyze(run, kind, selected, message) {
    this.showProgress('形状データを準備しています。');
    await pause();
    run.check();
    const meshes = geometry(this.a, selected.map(part => part.id));
    if (!meshes.length) throw new Error('検査できる形状データがありません。');
    const worker = openWorker('./inspection-worker.js', run.signal);
    try {
      this.showProgress(`${meshes.length}個のメッシュを検査しています。`);
      const answer = await worker.run({kind, meshes, a: [], b: [], angles: [], ...message});
      if (!Array.isArray(answer.rows)) throw new Error('検査結果の形式が正しくありません。');
      return {answer, meshes};
    } finally {
      worker.close();
    }
  }

  async runMesh(run) {
    const match = matchParts(this.partsA, run.settings.target);
    if (!match.hits.length) throw new Error('対象メッシュに一致する名前がありません。');
    const ids = match.hits.map(part => part.id);
    const {answer, meshes} = await this.analyze(run, 'mesh', match.hits, {a: ids});
    const withoutUv = meshes.filter(mesh => !mesh.uv).map(mesh => mesh.id);
    return {
      parts: match.hits,
      details: {
        targets: this.groupRecord(match.hits),
        missed: match.missed,
        withoutUv,
        rows: answer.rows
      }
    };
  }

  groupRecord(list) {
    return list.map(part => ({
      id: part.id,
      name: part.name,
      visible: meshVisible(part.mesh)
    }));
  }

  async runCross(run) {
    const selfOnly = run.settings.selfOnly === true;
    const groups = selfOnly
      ? {target: selectSelfTargets(this.partsA, run.settings), other: []}
      : selectGroups(this.partsA, run.settings);
    const selected = [...groups.target, ...groups.other];
    const {answer} = await this.analyze(run, 'cross', selected, {
      a: groups.target.map(part => part.id),
      b: groups.other.map(part => part.id),
      selfOnly
    });
    return {
      parts: selected,
      details: {
        selfOnly,
        targets: this.groupRecord(groups.target),
        others: this.groupRecord(groups.other),
        tested: answer.tested ?? null,
        truncated: answer.truncated ?? null,
        rows: answer.rows
      }
    };
  }

  async runSight(run) {
    const angles = this.resolveAngles(run.settings);
    const groups = selectGroups(this.partsA, run.settings);
    const selected = [...groups.target, ...groups.other];
    const {answer} = await this.analyze(run, 'sight', selected, {
      a: groups.target.map(part => part.id),
      b: groups.other.map(part => part.id),
      angles
    });
    return {
      parts: selected,
      details: {
        targets: this.groupRecord(groups.target),
        others: this.groupRecord(groups.other),
        angles,
        rows: answer.rows
      }
    };
  }

  /* 結果の保持と表示 */

  storeResult(tab, result) {
    for (const frame of result.frames ?? []) {
      for (const cell of frame.cells) cell.url = URL.createObjectURL(cell.blob);
    }
    this.results[tab] = result;
    if (result.record) this.remember(result.record);
  }

  releaseResult(tab) {
    for (const frame of this.results[tab]?.frames ?? []) {
      for (const cell of frame.cells) URL.revokeObjectURL(cell.url);
    }
    delete this.results[tab];
  }

  renderOutput() {
    if (this.closed) return;
    const result = this.results[this.tab];
    if (!result) {
      this.refs.output.replaceChildren(this.renderGuide());
      return;
    }
    const renderers = {
      compare: () => this.renderCompare(result),
      mesh: () => this.renderMesh(result),
      cross: () => this.renderCross(result),
      sight: () => this.renderSight(result)
    };
    const nodes = [this.renderToolbar(result), this.renderSummary(result.record)];
    if (result.stale) {
      nodes.unshift(element('p', {
        class: 'ins-stale',
        text: 'この結果は、表示モデルが変わる前のものです。現在のモデルは再検査してください。'
      }));
    }
    this.refs.output.replaceChildren(...nodes, ...renderers[this.tab]());
  }

  renderGuide() {
    const children = [
      element('h3', {text: `${TABS[this.tab]}の手順`}),
      element('ol', {}, GUIDES[this.tab].map(text => element('li', {text})))
    ];
    if (this.preview) {
      children.push(element('figure', {class: 'ins-preview'}, [
        this.preview.canvas,
        element('figcaption', {text: `Aの現在の角度：${this.preview.label}`})
      ]));
    }
    return element('div', {class: 'ins-guide'}, children);
  }

  renderToolbar(result) {
    const memo = element('textarea', {
      rows: 2,
      value: result.record.memo,
      placeholder: '気づいた点や判断理由',
      maxLength: 5000
    });
    memo.addEventListener('input', () => {
      result.record.memo = memo.value;
    });
    const actions = [];
    if (result.frames) {
      const save = button('比較シートと画像をZIP保存', () => this.guard(() => this.saveZip(result)), 'ins-primary');
      save.dataset.save = 'zip';
      save.disabled = this.exporting;
      actions.push(save);
    }
    actions.push(button('記録をJSON保存', () => this.guard(() => this.saveJson(result))));
    return element('div', {class: 'ins-toolbar'}, [
      element('label', {class: 'ins-memo', text: 'メモ'}, [memo]),
      element('div', {class: 'ins-actions'}, actions)
    ]);
  }

  renderSummary(record) {
    const model = item => {
      if (!item) return 'なし';
      return `${item.name}　SHA-256：${item.digest ?? '未取得'}`;
    };
    const rows = [
      ['A', model(record.models.a)],
      ['B', model(record.models.b)],
      ['条件', record.conditions.join(' / ')],
      ['時刻', new Date(record.createdAt).toLocaleString('ja-JP')]
    ];
    return element('details', {class: 'ins-summary', open: true}, [
      element('summary', {text: '検査したモデルと条件'}),
      element('dl', {}, rows.map(([term, text]) => element('div', {}, [
        element('dt', {text: term}),
        element('dd', {text})
      ])))
    ]);
  }

  renderCompare(result) {
    const items = result.frames.flatMap(frame => frame.cells.map(cell => ({
      title: `${frame.label}　${cell.info.title}`,
      url: cell.url,
      blob: cell.blob,
      info: cell.info,
      view: frame.view,
      fileName: safeName(`${result.record.models.a.name}_${cell.info.file.split('/').pop()}`)
    })));
    let position = 0;
    const articles = result.frames.map(frame => {
      const figures = frame.cells.map(cell => {
        const index = position;
        position += 1;
        return this.renderCell(frame, cell, () => this.openViewer(items, index));
      });
      const grid = element('div', {class: 'ins-cells'}, figures);
      grid.style.setProperty('--columns', String(figures.length));
      return element('article', {class: 'ins-frame'}, [
        element('header', {}, [
          element('h4', {text: frame.label}),
          button('部位拡大・輪郭解析', () => this.guard(() => openDetail(frame, result.record, this.remember))),
          button('この視点をAに反映', () => this.guard(() => this.applyToA(frame.view)))
        ]),
        grid
      ]);
    });
    return [element('div', {class: 'ins-sheet'}, articles)];
  }

  renderCell(frame, cell, open) {
    const {info} = cell;
    const image = element('img', {
      src: cell.url,
      alt: `${frame.label} ${info.title}`,
      width: IMAGE_SIZE,
      height: IMAGE_SIZE
    });
    const enlarge = element('button', {
      type: 'button',
      class: 'ins-image',
      title: '拡大して確認',
      onclick: open
    }, [image]);
    return element('figure', {}, [
      enlarge,
      element('figcaption', {}, [element('strong', {text: info.title}), ...this.infoNodes(info)])
    ]);
  }

  infoNodes(info) {
    const nodes = [];
    if (info?.note) nodes.push(element('p', {class: 'ins-note', text: info.note}));
    if (info?.warning) nodes.push(element('p', {class: 'ins-warning', text: info.warning}));
    if (info?.legend) nodes.push(element('p', {class: 'ins-legend', text: info.legend}));
    if (info?.metrics) nodes.push(metricList(info.metrics));
    return nodes;
  }

  /* 検査時の部位を表示する。モデルが変わった後の古い結果では使わない。 */
  partButton(result, ids, title) {
    const selected = result.parts.filter(part => ids.includes(part.id));
    const show = button('表示', () => this.guard(() => {
      if (result.stale || this.panelsChanged()) {
        throw new Error('表示モデルが変わっています。再検査してください。');
      }
      this.showParts(selected, title);
    }));
    show.disabled = result.stale || !selected.length;
    return show;
  }

  /* 代表の交点を拡大する。古い結果の扱いは部位の表示と同じ。 */
  pointButton(result, ids, sample, title) {
    const selected = result.parts.filter(part => ids.includes(part.id));
    const valid = Array.isArray(sample) && sample.length === 3 && sample.every(Number.isFinite);
    const zoom = button('交点を拡大', () => this.guard(() => {
      if (result.stale || this.panelsChanged()) {
        throw new Error('表示モデルが変わっています。再検査してください。');
      }
      this.showPoint(selected, sample, title);
    }));
    zoom.disabled = result.stale || !selected.length || !valid;
    return zoom;
  }

  /* 渡した表を見出しボタンで切り替える。最初の表を初期表示にする。 */
  switchTables(entries) {
    const bar = element('div', {class: 'ins-table-switch'});
    const items = entries.map(([label, content]) => {
      const box = element('div', {class: 'ins-table-box'});
      box.append(content);
      const control = button(label, () => select(label));
      return {label, box, control};
    });
    const select = current => {
      for (const {label, box, control} of items) {
        const active = label === current;
        box.hidden = !active;
        control.setAttribute('aria-pressed', String(active));
        control.style.fontWeight = active ? 'bold' : '';
      }
    };
    bar.append(...items.map(item => item.control));
    select(items[0].label);
    return [bar, ...items.map(item => item.box)];
  }

  renderMesh(result) {
    const {rows, withoutUv} = result.record;
    if (!rows.length) return [element('p', {text: '検査結果がなく、判定できませんでした。'})];
    const noUv = new Set(withoutUv);
    const size = row => {
      const bounds = row.bounds;
      if (!Array.isArray(bounds) || bounds.length !== 6 || !bounds.every(Number.isFinite)) {
        return '判定不能';
      }
      return [0, 1, 2].map(axis => formatValue(bounds[axis + 3] - bounds[axis])).join(' × ');
    };
    const shapeRows = rows.map(row => [
      row.name || '名称なし',
      ...SHAPE_COLUMNS.map(([key]) => key === 'size' ? size(row) : formatValue(row[key])),
      sampleDetails(row.samples),
      this.partButton(result, [row.id], row.name || '名称なし')
    ]);
    const uvRows = rows.map(row => [
      row.name || '名称なし',
      ...UV_COLUMNS.map(([key]) => {
        const empty = row[key] === null || row[key] === undefined;
        return empty && noUv.has(row.id) ? 'UVなし' : formatValue(row[key]);
      })
    ]);
    const triangles = rows.reduce((sum, row) => sum + row.triangles, 0);
    return [
      element('p', {
        class: 'ins-summary',
        text: `合計メッシュ数：${formatValue(rows.length)}　三角形の合計：${formatValue(triangles)}`
      }),
      element('p', {
        class: 'ins-note',
        text: '開放辺、反転向きのUV、範囲外や重なりは意図した作りの場合があります。該当箇所を見て判断してください。'
      }),
      ...this.switchTables([
        ['形状', table(
          '形状',
          ['メッシュ', ...SHAPE_COLUMNS.map(([, label]) => label), '代表箇所', '確認'],
          shapeRows
        )],
        ['UV', table('UV', ['メッシュ', ...UV_COLUMNS.map(([, label]) => label)], uvRows)]
      ])
    ];
  }

  renderCross(result) {
    const {rows, tested, truncated, targets, others, selfOnly} = result.record;
    const names = new Map([...targets, ...others].map(part => [part.id, part.name || '名称なし']));
    const nodes = [element('p', {
      class: 'ins-note',
      text: `${selfOnly ? '自己交差を検査したメッシュ' : '検査したメッシュの組'}：${tested === null ? '不明' : formatValue(tested)}　接触と同一平面の重なりは対象外です。`
    })];
    if (truncated) {
      nodes.push(element('p', {
        class: 'ins-warning',
        text: '計算量の上限で打ち切りました。未検査の箇所があります。対象を絞って再検査してください。'
      }));
    }
    if (!rows.length) {
      const text = truncated || tested === null
        ? '検査できた範囲では交差が見つかりませんでした。全体の有無は判定できません。'
        : `静止状態で${selfOnly ? '各メッシュ内に' : ''}三角形の交差は見つかりませんでした。`;
      nodes.push(element('p', {class: 'ins-empty', text}));
      return nodes;
    }
    nodes.push(table(
      selfOnly ? '自己交差があるメッシュ' : '交差した組',
      ['対象', '相手', '交差数', '代表座標（形状データの座標）', '確認'],
      rows.map(row => {
        const target = names.get(row.a) ?? `ID ${row.a}`;
        const isSelf = row.a === row.b;
        const other = isSelf ? '同じメッシュ内' : names.get(row.b) ?? `ID ${row.b}`;
        const title = isSelf ? `${target}（自己交差）` : `${target} × ${other}`;
        const ids = [...new Set([row.a, row.b])];
        const actions = element('div', {class: 'ins-row-actions'});
        actions.append(
          this.partButton(result, ids, title),
          this.pointButton(result, ids, row.samples?.[0], title)
        );
        return [
          target,
          other,
          formatValue(row.count),
          sampleDetails(row.samples, '座標'),
          actions
        ];
      })
    ));
    return nodes;
  }

  renderSight(result) {
    const {rows} = result.record;
    if (!rows.length) return [element('p', {text: '検査結果がなく、判定できませんでした。'})];
    return [
      element('p', {
        class: 'ins-note',
        text: '相手メッシュだけを遮るものとして扱った、投影面積の割合です。透過やテクスチャは考慮しません。'
      }),
      table(
        '角度別の見える割合',
        ['角度', '見える割合', '見えた画素 / 対象画素', '視点'],
        rows.map(row => [
          angleLabel(row),
          this.sightBar(row.percent),
          `${formatValue(row.visible)} / ${formatValue(row.pixels)}`,
          button('Aに反映', () => this.guard(() => {
            this.requireModel();
            this.applyToA({...view(this.a), yaw: row.yaw, pitch: row.pitch});
          }))
        ])
      )
    ];
  }

  sightBar(percent) {
    if (!Number.isFinite(percent)) {
      return element('span', {text: '判定不能（対象が映っていません）'});
    }
    const value = Math.min(100, Math.max(0, percent));
    const fill = element('span', {class: 'ins-bar-fill'});
    fill.style.width = `${value}%`;
    return element('div', {class: 'ins-bar-row'}, [
      element('div', {class: 'ins-bar', 'aria-hidden': 'true'}, [fill]),
      element('span', {text: `${percent.toFixed(1)}%`})
    ]);
  }

  /* 拡大表示と視点 */

  /* 検査座標はルートの回転だけを含むため、残りの変換を加える。 */
  sampleToWorld(sample) {
    const {root} = this.a;
    const point = root.position.clone().fromArray(sample)
      .multiply(root.scale)
      .add(root.position);
    if (root.parent) {
      root.parent.updateWorldMatrix(true, false);
      point.applyMatrix4(root.parent.matrixWorld);
    }
    return point;
  }

  /* 画像の中心に、白縁付きの中抜き赤丸を重ねる。 */
  markCenter(canvas) {
    const context = canvas.getContext('2d');
    const unit = canvas.width / 100;
    context.save();
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.globalAlpha = 1;
    context.globalCompositeOperation = 'source-over';
    context.beginPath();
    context.arc(canvas.width / 2, canvas.height / 2, unit * 1.8, 0, Math.PI * 2);
    context.lineWidth = unit * 0.8;
    context.strokeStyle = '#ffffff';
    context.stroke();
    context.lineWidth = unit * 0.4;
    context.strokeStyle = '#e00000';
    context.stroke();
    context.restore();
    return canvas;
  }

  showPoint(list, sample, title) {
    this.requireModel();
    const {yaw, pitch} = view(this.a);
    const sideYaw = ((yaw + 270) % 360 + 360) % 360 - 180;
    const point = this.sampleToWorld(sample);
    const ids = [...new Set(list.map(part => part.id))];
    const shots = [
      {label: '現在の角度・カラー', yaw, mode: 'color'},
      {label: '現在の角度・ワイヤ', yaw, mode: 'wire'},
      {label: '水平+90°・カラー', yaw: sideYaw, mode: 'color'}
    ];
    const items = shots.map((shot, index) => {
      const frame = fitFrame(list, [{yaw: shot.yaw, pitch}]);
      const frameView = {
        yaw: shot.yaw,
        pitch,
        ...frame,
        focus: point.toArray(),
        span: Math.min(0.16, frame.span)
      };
      const canvas = this.markCenter(squareCopy(shoot(this.a, {
        ...frameView,
        mode: shot.mode,
        light: 'normal',
        ids,
        size: IMAGE_SIZE
      })));
      return {
        title: `${title}　${shot.label}　${angleLabel(frameView)}`,
        canvas,
        info: {
          note: '赤丸は代表の交点を画面に投影した位置です。交点そのものは手前の面に隠れている場合があります。'
        },
        view: frameView,
        fileName: `${safeName(title)}_交点${index + 1}.png`
      };
    });
    this.openViewer(items, 0);
  }

  showParts(list, title) {
    this.requireModel();
    const {yaw, pitch} = view(this.a);
    const visible = this.partsA.filter(part => meshVisible(part.mesh));
    const frame = fitFrame(list ?? visible, [{yaw, pitch}]);
    const frameView = {yaw, pitch, ...frame};
    const canvas = squareCopy(shoot(this.a, {
      ...frameView,
      mode: 'color',
      light: 'normal',
      ids: list ? list.map(part => part.id) : null,
      size: IMAGE_SIZE
    }));
    const names = (list ?? visible).map(part => part.name || '名称なし');
    const shown = names.slice(0, MAX_NAMES_SHOWN).join('、');
    const rest = names.length > MAX_NAMES_SHOWN ? ` ほか${names.length - MAX_NAMES_SHOWN}個` : '';
    this.openViewer([{
      title: `${title}　${angleLabel(frameView)}`,
      canvas,
      info: {note: shown + rest},
      view: frameView,
      fileName: `${safeName(title)}.png`
    }], 0);
  }

  openViewer(items, index) {
    if (this.refs.viewer.hidden) this.viewerOrigin = document.activeElement;
    this.viewerItems = items;
    this.viewerIndex = index;
    this.refs.main.inert = true;
    this.refs.viewer.hidden = false;
    this.renderViewer();
    this.refs.viewerClose.focus();
  }

  renderViewer() {
    const item = this.viewerItems[this.viewerIndex];
    const image = item.canvas ?? element('img', {src: item.url, alt: item.title});
    this.refs.viewerTitle.textContent = item.title;
    this.refs.viewerImage.replaceChildren(image);
    this.refs.viewerInfo.replaceChildren(...this.infoNodes(item.info));
    this.refs.viewerPrev.disabled = this.viewerIndex === 0;
    this.refs.viewerNext.disabled = this.viewerIndex === this.viewerItems.length - 1;
    this.refs.viewerApply.hidden = !item.view;
    this.refs.viewerApply.textContent = 'この視点をAに反映';
  }

  moveViewer(step) {
    const next = this.viewerIndex + step;
    if (next < 0 || next >= this.viewerItems.length) return;
    this.viewerIndex = next;
    this.renderViewer();
  }

  closeViewer() {
    if (this.refs.viewer.hidden) return;
    this.refs.viewer.hidden = true;
    this.refs.main.inert = false;
    this.refs.viewerImage.replaceChildren();
    this.viewerItems = [];
    if (this.viewerOrigin?.isConnected) this.viewerOrigin.focus();
    this.viewerOrigin = null;
  }

  async saveViewerImage() {
    const item = this.viewerItems[this.viewerIndex];
    if (!item) return;
    const blob = item.blob ?? await canvasBlob(item.canvas);
    download(blob, item.fileName);
    this.showStatus('画像をPNGで保存しました。');
  }

  applyToA(value) {
    this.requireModel();
    if (this.controller) throw new Error('検査が終わってから視点を変更してください。');
    if (!validView(value)) throw new Error('反映できる視点がありません。');
    applyView(this.a, copyView(value));
    this.updateForm();
    this.refs.viewerApply.textContent = 'Aに反映しました';
    this.showStatus(`Aの視点を${angleLabel(value)}に変更しました。`);
  }

  /* 結果の保存 */

  resultName(record) {
    const date = timestamp(new Date(record.createdAt));
    return `検証_${safeName(record.models.a.name)}_${TABS[record.kind]}_${date}`;
  }

  saveJson(result) {
    download(jsonBlob(result.record), `${this.resultName(result.record)}.json`);
    this.showStatus('検査記録をJSONで保存しました。');
  }

  setExporting(exporting) {
    this.exporting = exporting;
    const save = this.refs.output.querySelector('[data-save="zip"]');
    if (save) save.disabled = exporting;
    this.refs.run.disabled = exporting || !modelReady(this.a);
  }

  async saveZip(result) {
    if (this.exporting || this.controller) return;
    this.setExporting(true);
    const stopIfClosed = () => {
      if (this.closed) throw new Error('検証画面を閉じたため保存を中止しました。');
    };
    try {
      const snapshotResult = {
        frames: result.frames,
        record: structuredClone(result.record)
      };
      const sheets = await renderSheets(snapshotResult, async (page, count) => {
        stopIfClosed();
        this.showStatus(`比較シートを作成しています（${page + 1} / ${count}ページ）。`, 'running');
        await pause();
      });
      const entries = {};
      const add = async (name, blob) => {
        stopIfClosed();
        entries[name] = new Uint8Array(await blob.arrayBuffer());
      };
      snapshotResult.record.sheets = sheets.map(
        (_, index) => `sheets/sheet_${String(index + 1).padStart(2, '0')}.png`
      );
      for (const [index, sheet] of sheets.entries()) {
        await add(snapshotResult.record.sheets[index], sheet);
      }
      for (const frame of snapshotResult.frames) {
        for (const cell of frame.cells) await add(cell.info.file, cell.blob);
      }
      entries['inspection.json'] = strToU8(JSON.stringify(snapshotResult.record, null, 2));
      this.showStatus('ZIPファイルをまとめています。', 'running');
      await pause();
      stopIfClosed();
      const archive = zipSync(entries, {level: 0});
      download(
        new Blob([archive], {type: 'application/zip'}),
        `${this.resultName(snapshotResult.record)}.zip`
      );
      this.showStatus(`比較シート${sheets.length}ページと画像をZIPで保存しました。`, 'success');
    } finally {
      if (!this.closed) this.setExporting(false);
    }
  }
}

const suites = new WeakMap();

export function getSuite(panels, bridge) {
  if (!Array.isArray(panels) || !panels[0]) {
    throw new Error('検査するパネルがありません。');
  }

  let entry = suites.get(panels);
  if (!entry) {
    const created = {bridge: null, suite: null};
    const helpers = {
      matchParts,
      requireMatches,
      openWorker,
      listModels: () => created.bridge ? created.bridge.listModels() : [],
      loadModel: async options => {
        if (!created.bridge) {
          throw new Error('この環境ではライブラリからモデルを読み込めません。');
        }
        return created.bridge.loadModel(options);
      }
    };
    created.suite = createSuite(panels, helpers);
    suites.set(panels, created);
    entry = created;
  }

  if (bridge) {
    entry.bridge = bridge;
  }
  return entry.suite;
}

export function openInspection(panels) {
  const current = document.getElementById('inspection');
  if (current?.open) {
    current.focus();
    return;
  }
  if (!Array.isArray(panels) || !panels[0]) {
    throw new Error('検査するパネルがありません。');
  }
  new InspectionDialog(panels).open();
}
