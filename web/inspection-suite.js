import { parts, view, applyView, targetMemory } from './inspection-render.js';
import { runStep } from './inspection-run.js';
import { exportReportAsync } from './inspection-report.js';
import { clearFastCache, createMonitor, readState } from './inspection-fast.js';
import { readPlan } from './inspection-vrm-plan.js';

const KINDS = ['compare', 'three', 'layers', 'measure', 'silhouette', 'occlusion', 'collision', 'surface', 'mesh', 'vertices', 'lines',
  'vrmRules', 'vrmSprings', 'vrmClip'];
const VRM_KINDS = ['vrmRules', 'vrmSprings', 'vrmClip'];
const MODES = ['color', 'clay', 'wire', 'albedo', 'grid', 'mask', 'normal', 'relief'];
const REFERENCE_KINDS = ['compare', 'three', 'silhouette'];
const VIEW_KEYS = ['yaw', 'pitch', 'focus', 'span'];
const MB = 1024 * 1024;
const LIMITS = {
  steps: 64,
  pending: 10,
  reports: 5,
  otherResults: 20,
  nodes: 1000000,
  depth: 16,
  reference: 32 * MB,
  pendingInput: 128 * MB,
  report: 160 * MB,
  cache: 320 * MB,
};

const fail = (message) => {
  throw new Error(message);
};

// 入力は JSON 相当の値だけを受け取り、呼び出し元と切り離した複製を使う。
function readInput(input) {
  let nodes = 0;
  const read = (value, depth) => {
    if (++nodes > LIMITS.nodes || depth > LIMITS.depth) fail('入力が大きすぎるか、入れ子が深すぎます。');
    if (value === null || value === undefined || ['string', 'boolean'].includes(typeof value)) return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : fail('数値は有限の値で指定してください。');
    if (typeof value !== 'object') fail('関数など、JSON で表せない値は指定できません。');
    if (Array.isArray(value)) return Array.from(value, (item) => read(item, depth + 1));
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && Object.getPrototypeOf(proto) !== null) fail('JSON 形式のオブジェクトだけを指定できます。');
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, read(item, depth + 1)]));
  };
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('引数は JSON オブジェクト 1 つで指定してください。');
  return read(input, 0);
}

// 結果用の複製。文字列は不変なので、画像データの実体は共有される。
function copy(value) {
  if (Array.isArray(value)) return value.map(copy);
  if (ArrayBuffer.isView(value)) return Array.from(value, copy);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]));
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  return ['string', 'boolean'].includes(typeof value) ? value : null;
}

const only = (input, keys) => {
  const unknown = Object.keys(input).find((key) => !keys.includes(key));
  if (unknown !== undefined) fail(`不明な項目です: ${unknown.slice(0, 80)}`);
  return input;
};

const text = (max, min = 0) => (value, name) =>
  typeof value === 'string' && value.length <= max && value.trim().length >= min
    ? value.trim()
    : fail(`${name} は ${min}〜${max} 文字の文字列で指定してください。`);

const number = (min, max) => (value, name) =>
  typeof value === 'number' && value >= min && value <= max
    ? value
    : fail(`${name} は ${min}〜${max} の数値で指定してください。`);

const integer = (min, max) => (value, name) =>
  Number.isInteger(number(min, max)(value, name)) ? value : fail(`${name} は整数で指定してください。`);

const oneOf = (...choices) => (value, name) =>
  choices.includes(value) ? value : fail(`${name} は ${choices.join(' / ')} から指定してください。`);

const flag = (value, name) =>
  typeof value === 'boolean' ? value : fail(`${name} は true か false で指定してください。`);

const list = (min, max, check) => (value, name) =>
  Array.isArray(value) && value.length >= min && value.length <= max
    ? value.map((item, index) => check(item, `${name}[${index}]`))
    : fail(`${name} は ${min === max ? min : `${min}〜${max}`} 個の配列で指定してください。`);

function dataImage(value, name) {
  const prefix = typeof value === 'string' && /^data:image\/(?:png|jpeg);base64,/.exec(value.slice(0, 40))?.[0];
  if (!prefix) fail(`${name} は PNG か JPEG の data URL で指定してください。`);
  if (value.length > LIMITS.reference) fail(`${name} の画像が大きすぎます。`);
  const body = value.slice(prefix.length);
  const content = body.replace(/={1,2}$/, '');
  if (!content || body.length % 4 || /[^A-Za-z0-9+/]/.test(content)) fail(`${name} の base64 が正しくありません。`);
  return value;
}

const checkFields = (fields) => (value, name) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${name} はオブジェクトで指定してください。`);
  only(value, Object.keys(fields));
  const given = Object.entries(value).filter(([, item]) => item !== undefined);
  return Object.fromEntries(given.map(([key, item]) => [key, fields[key](item, `${name}.${key}`)]));
};

const checkView = checkFields({
  yaw: number(-3600, 3600),
  pitch: number(-90, 90),
  focus: list(3, 3, number(-100, 100)),
  span: number(0.001, 100),
});

const points = list(2, 3, list(2, 2, number(-10000, 10000)));

const checkStep = checkFields({
  kind: oneOf(...KINDS),
  label: text(200),
  target: text(500),
  other: text(500),
  targetB: text(500),
  material: text(200),
  view: checkView,
  size: integer(256, 800),
  mode: oneOf(...MODES),
  modes: list(1, MODES.length, oneOf(...MODES)),
  light: oneOf('normal', 'bright', 'weak', 'left', 'right'),
  axis: oneOf('x', 'y'),
  roi: list(4, 4, integer(0, 800)),
  threshold: number(1, 255),
  toleranceMm: number(0, 1000),
  samples: integer(16, 100000),
  textureSize: integer(64, 8192),
  alignment: oneOf('none', 'auto', 'points'),
  pointsA: points,
  pointsB: points,
  cvMode: oneOf('edges', 'overlay', 'distance', 'curve', 'color', 'flow', 'detail'),
  reference: dataImage,
  useB: flag,
  selfOnly: flag,
  config: (value, name) =>
    value && typeof value === 'object' && !Array.isArray(value) ? value : fail(`${name} はオブジェクトで指定してください。`),
});

const isReady = (panel) => Boolean(panel?.root && !panel.busy && !panel.missing && !panel.reference);
const settle = (promise) => Promise.resolve(promise).then((value) => value ?? null, () => null);

function camera(panel) {
  const current = view(panel);
  return { yaw: current.yaw, pitch: current.pitch, focus: Array.from(current.focus), span: current.span };
}

function createId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256(dataUrl) {
  if (!globalThis.crypto?.subtle) return null;
  const binary = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function hashReference(hashes, url) {
  if (!hashes.has(url)) hashes.set(url, await sha256(url));
  return hashes.get(url);
}

const withoutImages = (step) =>
  Object.fromEntries(
    Object.entries(copy(step ?? {})).filter(
      ([key, value]) => key !== 'reference' && !(typeof value === 'string' && value.startsWith('data:')),
    ),
  );

export function createSuite(panels, helpers) {
  const [a, b] = panels;
  const jobs = new Map();
  const queue = [];
  let active = null;
  let loading = false;

  const slotPanel = (slot) => (oneOf('a', 'b')(slot, 'slot') === 'a' ? a : b);
  const requireReady = (panel, label) => {
    if (!isReady(panel)) fail(`${label} のモデルを利用できません。読み込みの完了と表示内容を確認してください。`);
  };
  const requireIdle = () => {
    if (loading) fail('モデルの読み込み中です。完了後にやり直してください。');
    if (active || queue.length) fail('検査の実行中・待機中は画面を変更できません。完了を待つか中止してください。');
  };
  const findJob = (id) =>
    jobs.get(text(100, 1)(id, 'id')) ?? fail('指定した検査が見つかりません。古い結果は自動的に破棄されます。');

  function prepareStep(raw, index, reference) {
    const name = `steps[${index}]`;
    const step = checkStep(raw, name);
    if (!step.kind) fail(`${name}.kind を指定してください。`);
    const acceptsReference = REFERENCE_KINDS.includes(step.kind);
    if (step.reference && !acceptsReference) fail(`${name}: 参照画像は ${REFERENCE_KINDS.join(' / ')} で使えます。`);
    if (step.reference && step.useB === true && step.kind !== 'three') {
      fail(`${name}: 参照画像と useB: true は同時に指定できません。`);
    }
    if (reference && acceptsReference && (step.kind === 'three' || step.useB !== true)) step.reference ??= reference;
    if (step.kind === 'three' && !step.reference) fail(`${name}: 三者比較には参照画像が必要です。`);

    if (VRM_KINDS.includes(step.kind)) {
      if (!a.vrm?.info.version) fail(`${name}: VRM のモデルを A に開いてください。`);
      readPlan(step.config, { needsChecks: step.kind === 'vrmClip' });
    } else if (step.config) fail(`${name}: config は ${VRM_KINDS.join(' / ')} で使えます。`);

    const needsB = ['three', 'surface'].includes(step.kind);
    if (needsB && step.useB === false) fail(`${name}: ${step.kind} には比較対象 B が必要なため、useB: false は指定できません。`);
    const comparesB = ['compare', 'silhouette'].includes(step.kind) && !step.reference && step.useB !== false;
    if (comparesB && !isReady(b)) {
      fail(`${name}: 比較対象 B または参照画像が必要です。compare で A だけを表示する場合は useB: false を指定してください。`);
    }
    if (needsB || step.useB === true || comparesB) requireReady(b, `${name}: 比較対象 B`);
    if (!isReady(b)) step.useB ??= false;

    step.size ??= 512;
    step.view = { ...camera(a), ...step.view };
    if (step.roi) {
      const [x, y, width, height] = step.roi;
      if (width < 1 || height < 1 || x + width > step.size || y + height > step.size) {
        fail(`${name}.roi は画像の範囲内で指定してください。`);
      }
    }
    if ((step.pointsA?.length ?? 0) !== (step.pointsB?.length ?? 0)) fail(`${name}: 対応点の数を A と B で揃えてください。`);
    if (step.alignment === 'points' && (step.pointsA?.length ?? 0) < 2) fail(`${name}: 対応点を 2 組以上指定してください。`);
    return step;
  }

  const inputBytes = (steps) =>
    [...new Set(steps.map((step) => step.reference).filter(Boolean))].reduce((sum, url) => sum + url.length, 0);

  const snapshot = (panel) => ({
    panel,
    root: panel?.root,
    token: panel?.token,
    id: panel?.a?.id,
    name: panel?.a?.name,
    ready: isReady(panel),
    digest: panel?.digest,
  });

  const isSame = ({ panel, root, token, id, ready }) =>
    panel?.root === root && panel?.token === token && panel?.a?.id === id && isReady(panel) === ready;

  function enqueue(input) {
    only(input, ['type', 'version', 'name', 'steps', 'reference', 'fast', 'clearCache']);
    if (input.type !== undefined || input.version !== undefined) {
      if (input.type !== 'prism-inspection-recipe') fail('対応していない検査セットの形式です。');
      if (input.version !== 1) fail('対応していない検査セットのバージョンです。');
    }
    const name = input.name === undefined ? '検査セット' : text(120, 1)(input.name, 'name');
    const fast = input.fast === undefined ? false : flag(input.fast, 'fast');
    const clearCache = input.clearCache === undefined ? false : flag(input.clearCache, 'clearCache');
    if (loading) fail('モデルの読み込み中です。完了後にやり直してください。');
    requireReady(a, '検査対象 A');
    if (b?.busy) fail('比較対象 B を読み込み中です。完了後にやり直してください。');
    const waiting = active ? [active, ...queue] : [...queue];
    if (waiting.length >= LIMITS.pending) fail(`同時に受け付けられる検査は ${LIMITS.pending} 件までです。`);

    const reference = input.reference === undefined ? undefined : dataImage(input.reference, 'reference');
    const rawSteps = list(1, LIMITS.steps, (step) => step)(input.steps, 'steps');
    const steps = rawSteps.map((step, index) => prepareStep(step, index, reference));
    const bytes = inputBytes(steps);
    if (waiting.reduce((sum, job) => sum + job.inputBytes, bytes) > LIMITS.pendingInput) {
      fail('待機中の参照画像の合計が大きすぎます。');
    }

    const job = {
      id: createId(),
      name,
      steps,
      fast,
      clearCache,
      inputBytes: bytes,
      sources: [snapshot(a), snapshot(b)],
      state: 'queued',
      done: 0,
      total: steps.length,
      error: null,
      report: null,
      reportBytes: 0,
      cancelled: false,
      controller: new AbortController(),
    };
    job.finished = new Promise((resolve) => {
      job.resolve = resolve;
    });
    jobs.set(job.id, job);
    queue.push(job);
    pump();
    return job;
  }

  async function pump() {
    if (active) return;
    while (queue.length) {
      active = queue.shift();
      await execute(active);
      active = null;
    }
  }

  function finish(job, state, error = null) {
    Object.assign(job, { state, error, steps: null, sources: null, inputBytes: 0 });
    trimResults();
    job.resolve();
  }

  function trimResults() {
    let reports = 0;
    let bytes = 0;
    let others = 0;
    for (const job of [...jobs.values()].reverse()) {
      if (job.state === 'queued' || job.state === 'running') continue;
      if (job.report) {
        reports += 1;
        bytes += job.reportBytes;
        if (reports > LIMITS.reports || (reports > 1 && bytes > LIMITS.cache)) jobs.delete(job.id);
      } else if (++others > LIMITS.otherResults) {
        jobs.delete(job.id);
      }
    }
  }

  function checkSources(job) {
    if (!job.controller.signal.aborted && !job.sources.every(isSame)) {
      job.controller.abort(new Error('検査中にモデルが変更されたため中断しました。'));
    }
  }

  // モデルの同一性とダイジェストを確認し、確認済みのダイジェストを返す。
  async function verify(job) {
    const { signal } = job.controller;
    checkSources(job);
    signal.throwIfAborted();
    const digests = [];
    for (const source of job.sources) {
      source.digest ??= source.panel?.digest;
      const [expected, current] = await Promise.all([settle(source.digest), settle(source.panel?.digest)]);
      if (expected !== current) fail('検査中にモデルの内容が変更されたため中断しました。');
      digests.push(expected);
    }
    checkSources(job);
    signal.throwIfAborted();
    return digests;
  }

  async function executeStep(job, step, hashes, stepHelpers) {
    const result = await runStep(panels, copy(step), job.controller.signal, stepHelpers, (detail) => {
      job.detail = detail;
    });
    job.detail = null;
    const record = { ...withoutImages(step), ...withoutImages(result.step) };
    if (step.reference) {
      record.referenceSha256 ??= await hashReference(hashes, step.reference);
    }
    const images = (result.images ?? []).map(({ label, url }) => {
      if (typeof url !== 'string' || !url.startsWith('data:image/png;base64,')) fail('検査画像の形式が正しくありません。');
      return { label: String(label ?? ''), url };
    });
    return {
      step: record,
      rows: copy(result.rows ?? []),
      warnings: (result.warnings ?? []).map(String),
      images,
      data: copy(result.data ?? {}),
    };
  }

  async function execute(job) {
    const { signal } = job.controller;
    const watch = setInterval(() => checkSources(job), 200);
    job.state = 'running';
    // 検査中は揺れを止め、途中で形が変わらないようにする。
    const swaying = panels.map((panel) => panel?.vrm).filter(Boolean);
    swaying.forEach((vrm) => vrm.hold());
    try {
      if (job.clearCache) clearFastCache();
      const createdAt = new Date().toISOString();
      const digests = await verify(job);
      const hashes = new Map();
      const results = [];
      let bytes = 0;
      const monitor = job.fast ? createMonitor({ bypass: job.clearCache }) : null;
      const stepHelpers = monitor ? { ...helpers, fast: true, record: monitor.record } : helpers;
      for (const step of job.steps) {
        const referenceHash = monitor && step.reference ? await hashReference(hashes, step.reference) : null;
        const read = () => readState(step, job.sources, digests);
        const ticket = monitor && (await monitor.begin(step, referenceHash, read));
        const entry = ticket?.hit ?? (await executeStep(job, step, hashes, stepHelpers));
        await verify(job);
        const size = entry.images.reduce((sum, image) => sum + image.url.length, 0)
          + JSON.stringify([entry.step, entry.rows, entry.warnings, entry.data]).length;
        bytes += size;
        if (bytes > LIMITS.report) fail('検査結果が大きすぎます。手順数か画像サイズを減らしてください。');
        await monitor?.end(ticket, entry, size);
        results.push(entry);
        job.done += 1;
        await new Promise((resolve) => setTimeout(resolve, 0));
        signal.throwIfAborted();
      }
      const [modelA, modelB] = job.sources.map(({ id, name, ready }, index) =>
        ready ? { id, name: name ?? '', digest: digests[index] } : null,
      );
      job.reportBytes = bytes;
      job.report = {
        type: 'prism-inspection-set',
        version: 1,
        id: job.id,
        name: job.name,
        createdAt,
        models: { a: modelA, b: modelB },
        steps: results,
        ...(monitor && { performance: { ...monitor.summary(), memory: targetMemory([a, b]) } }),
      };
      finish(job, 'completed');
    } catch (error) {
      const reason = signal.aborted ? signal.reason : error;
      finish(job, job.cancelled ? 'cancelled' : 'failed', reason?.message || '検査に失敗しました。');
    } finally {
      clearInterval(watch);
      swaying.forEach((vrm) => vrm.release());
    }
  }

  const progress = ({ id, state, done, total, error, detail }) => ({
    id, state, done, total, ...(error && { error }), ...(state === 'running' && detail && { detail }),
  });

  async function runSet(input) {
    const job = enqueue(input);
    await job.finished;
    return job.report ? copy(job.report) : fail(job.error);
  }

  const runSingle = (kind, title) => (step) => {
    if (kind && step.kind !== undefined && step.kind !== kind) fail(`この操作の kind は ${kind} です。`);
    const name = typeof step.label === 'string' ? step.label.trim().slice(0, 120) : '';
    return runSet({ name: name || title, steps: [kind ? { ...step, kind } : step] });
  };

  const methods = {
    async listModels(input) {
      only(input, []);
      return (await helpers.listModels()).map(({ id, name }) => ({ id, name }));
    },

    async loadModel(input) {
      only(input, ['slot', 'id']);
      const panel = slotPanel(input.slot);
      const id = text(500, 1)(input.id, 'id');
      requireIdle();
      loading = true;
      try {
        const model = (await helpers.listModels()).find((item) => String(item.id) === id);
        if (!model) fail('指定したモデルは一覧にありません。');
        await helpers.loadModel({ id: model.id, slot: input.slot });
        if (!panel?.root || panel.missing || panel.a?.id !== model.id) fail('モデルを読み込めませんでした。');
        return { slot: input.slot, id: model.id, name: model.name };
      } finally {
        loading = false;
      }
    },

    listParts(input) {
      only(input, ['slot']);
      const panel = slotPanel(input.slot);
      requireReady(panel, input.slot.toUpperCase());
      return parts(panel).map(({ id, name, mesh }) => ({
        id,
        name,
        materials: [mesh.userData?.original ?? mesh.material]
          .flat()
          .filter(Boolean)
          .map((material) => material.name || ''),
      }));
    },

    getCamera(input) {
      only(input, []);
      requireReady(a, 'A');
      return camera(a);
    },

    setCamera(input) {
      only(input, VIEW_KEYS);
      const next = checkView(input, 'camera');
      requireIdle();
      requireReady(a, 'A');
      const resolved = { ...camera(a), ...next };
      for (const panel of [a, b].filter(isReady)) applyView(panel, copy(resolved));
      return camera(a);
    },

    runInspectionSet: runSet,
    submit: (input) => ({ id: enqueue(input).id }),

    getResults(input) {
      const job = findJob(only(input, ['id']).id);
      return { ...progress(job), ...(job.report && { report: copy(job.report) }) };
    },

    cancel(input) {
      const job = findJob(only(input, ['id']).id);
      if (job.state === 'queued') {
        queue.splice(queue.indexOf(job), 1);
        finish(job, 'cancelled', '検査を中止しました。');
      } else if (job.state === 'running' && !job.controller.signal.aborted) {
        job.cancelled = true;
        job.controller.abort(new Error('検査を中止しました。'));
      }
      return progress(job);
    },

    compare: runSingle('compare', '新旧比較'),
    measureGap: runSingle('measure', '隙間の計測'),
    checkCollision: runSingle('collision', '貫通の検査'),
    inspect: runSingle(null, '個別検査'),

    async exportReport(input) {
      only(input, ['id', 'report', 'format']);
      const format = input.format === undefined ? 'html' : oneOf('html', 'json', 'zip', 'compact')(input.format, 'format');
      if ((input.id === undefined) === (input.report === undefined)) fail('id と report のどちらか一方を指定してください。');
      const report = input.id === undefined ? input.report : copy(findJob(input.id).report);
      if (!report) fail('検査が完了していないため、レポートを書き出せません。');
      if (report.type !== 'prism-inspection-set' || report.version !== 1) fail('対応していないレポート形式です。');
      const { name, mime, base64 } = await exportReportAsync(report, format);
      return { name, mime, base64 };
    },
  };

  return Object.freeze(
    Object.fromEntries(
      Object.entries(methods).map(([name, method]) => [name, async (input = {}) => method(readInput(input))]),
    ),
  );
}
