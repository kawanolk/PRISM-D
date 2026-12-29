'use strict';

const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {chromium} = require('playwright-core');

const START_TIMEOUT = 30_000;
const LOAD_TIMEOUT = 180_000;
const KEEP_ALIVE_INTERVAL = 30_000;
const MAX_LINE_BYTES = 64 * 1024 * 1024;
const MAX_LOG_CHARS = 64 * 1024;
const CHUNK_CHARS = 4 * 1024 * 1024;
const MAX_BATCH_ITEMS = 128;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const FORMATS = {'.zip': 'zip', '.html': 'html', '.json': 'json'};
const BATCH_KEYS = ['set', 'out', 'reference', 'fast', 'compact'];
const METHODS = new Set([
  'listModels', 'proposeLibrary', 'loadModel', 'listParts', 'getCamera', 'setCamera',
  'listBundles', 'selectParts', 'getSelectedParts', 'getLayout', 'setLayout', 'getMemory',
  'setDisplay', 'captureView', 'compareChanges', 'getLiveEdges',
  'runInspectionSet', 'submit', 'getResults', 'cancel',
  'compare', 'measureGap', 'checkCollision', 'inspect', 'exportReport'
]);
const USAGE = [
  '使い方: node scripts/prism-api.cjs <実行ファイル> <モデルA.glb|fbx|vrm> [モデルB.glb|fbx|vrm]',
  '        [--set <検査.json> --out <新規.zip|.html|.json> [--reference <画像.png|jpg>]]',
  '        [--batch <一括検査.json>]'
].join('\n');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function usageError(message) {
  return Object.assign(new Error(`${message}\n${USAGE}`), {exitCode: 2});
}

// 期限内に完了したら true、期限切れなら false を返す。
async function settles(promise, ms) {
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(resolve, ms, false);
  });
  try {
    return await Promise.race([promise.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function requireFile(file, label, extensions) {
  const resolved = path.resolve(file);
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat?.isFile()) throw usageError(`${label}が見つかりません。`);
  if (extensions && !extensions.includes(path.extname(resolved).toLowerCase())) {
    throw usageError(`${label}の拡張子は ${extensions.join(' / ')} にしてください。`);
  }
  return resolved;
}

function startServer(binary, dataDir) {
  const child = spawn(
    binary,
    ['--no-open', '--port', '0', '--idle-seconds', '120', '--data-dir', dataDir],
    {stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true}
  );
  const server = {child, origin: null, output: '', exited: false};
  server.closed = new Promise(resolve => {
    const finish = () => {
      server.exited = true;
      resolve();
    };
    child.once('exit', finish);
    child.on('error', error => {
      server.output += `\n${error.message}`;
      if (child.pid === undefined) finish();
    });
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', text => {
      server.output = (server.output + text).slice(-MAX_LOG_CHARS);
      const match = server.output.match(/http:\/\/127\.0\.0\.1:\d+(?=\/)/);
      if (match) server.origin ??= match[0];
    });
  }
  return server;
}

async function waitForOrigin(server) {
  const limit = Date.now() + START_TIMEOUT;
  while (!server.origin) {
    if (server.exited) throw new Error(`起動直後に終了しました。\n${server.output}`);
    if (Date.now() > limit) throw new Error(`起動URLを検出できません。\n${server.output}`);
    await sleep(100);
  }
  return server.origin;
}

function portIsOpen(port) {
  return new Promise(resolve => {
    const socket = net.connect({host: '127.0.0.1', port});
    const finish = open => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(1000, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function stopServer(server) {
  if (server.origin && !server.exited) {
    await fetch(`${server.origin}/exit`, {
      method: 'POST',
      headers: {'X-Astra': '1'},
      signal: AbortSignal.timeout(5000)
    }).catch(() => {});
    await settles(server.closed, 10_000);
  }
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    if (server.exited) break;
    server.child.kill(signal);
    await settles(server.closed, 5000);
  }
  if (!server.exited) throw new Error('起動したプロセスが終了していません。');
  if (!server.origin) return;
  const port = Number(new URL(server.origin).port);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (!await portIsOpen(port)) return;
    await sleep(500);
  }
  throw new Error(`ポート${port}の待ち受けが残っています。`);
}

function launchBrowser() {
  return chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || undefined,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    ignoreDefaultArgs: ['--enable-unsafe-swiftshader'],
    args: [
      ...(process.platform === 'win32' ? ['--use-angle=d3d11'] : []),
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'
    ]
  });
}

async function openPage(browser, origin) {
  const context = await browser.newContext({
    viewport: {width: 1440, height: 1000},
    locale: 'ja-JP',
    serviceWorkers: 'block'
  });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    const allowed = url.origin === origin || ['data:', 'blob:'].includes(url.protocol);
    return allowed ? route.continue() : route.abort('blockedbyclient');
  });
  return context.newPage();
}

const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|lavapipe|basic render|\bwarp\b|software/i;
const GENERIC_RENDERER = /^(?:|webkit webgl|webgl|mozilla|angle|generic renderer)$/i;

async function assertHardwareRenderer(page) {
  let renderer;
  try {
    const canvas = page.locator('.A .stage canvas').first();
    await canvas.waitFor({state: 'attached', timeout: 30000});
    renderer = await canvas.evaluate(element => {
      const gl = element.getContext('webgl2');
      if (!gl) return null;
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      return String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || '').trim();
    });
  } catch (error) {
    throw new Error(`描画に使うGPUを確認できませんでした: ${error.message}`, {cause: error});
  }
  if (renderer === null) throw new Error('WebGL2を利用できません。GPUドライバーとChromiumの設定を確認してください。');
  console.error(`GPUレンダラー: ${renderer || '不明'}`);
  if (SOFTWARE_RENDERER.test(renderer)) {
    throw new Error(`ソフトウェア描画が使われているため中止しました: ${renderer}。GPUドライバーを確認してください。`);
  }
  if (GENERIC_RENDERER.test(renderer)) {
    throw new Error(`ハードウェアGPUの使用を確認できないため中止しました: ${renderer || '不明'}`);
  }
}

async function importModels(page, origin, fileA, fileB) {
  await page.goto(`${origin}/`);
  await page.waitForLoadState('networkidle');
  await assertHardwareRenderer(page);
  await page.locator('#file').setInputFiles(fileA);
  await page.locator('.A .stats b').first().waitFor({state: 'visible', timeout: LOAD_TIMEOUT});
  if (fileB) {
    await page.locator('#repairMode').click();
    await page.locator('#file').setInputFiles(fileB);
    await page.locator('.B .stats b').first().waitFor({state: 'visible', timeout: LOAD_TIMEOUT});
  }
  const slots = fileB ? ['a', 'b'] : ['a'];
  const limit = Date.now() + LOAD_TIMEOUT;
  while (!await page.evaluate(partsAreReady, slots)) {
    if (Date.now() > limit) throw new Error('検査APIの準備が時間内に完了しませんでした。');
    await sleep(250);
  }
}

// ブラウザー内で実行する。
async function partsAreReady(slots) {
  if (typeof window.PRISMD?.listParts !== 'function') return false;
  try {
    for (const slot of slots) {
      const parts = await window.PRISMD.listParts({slot});
      if (!Array.isArray(parts) || !parts.length) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** 専用の一時環境でモデルを開き、callback(page) の終了後に必ず後始末する。 */
async function withSession(binary, fileA, fileB, callback) {
  const executable = await requireFile(binary, '実行ファイル');
  const modelA = await requireFile(fileA, 'モデルA', ['.glb', '.fbx', '.vrm']);
  const modelB = fileB ? await requireFile(fileB, 'モデルB', ['.glb', '.fbx', '.vrm']) : null;

  let fail;
  const failure = new Promise((_, reject) => {
    fail = reject;
  });
  failure.catch(() => {});
  const interrupt = () => fail(Object.assign(new Error('処理を中断しました。'), {exitCode: 130}));
  for (const signal of SIGNALS) process.on(signal, interrupt);

  let closing = false;
  let dataDir;
  let server;
  let browserLaunch;
  let keepAlive;

  const run = async () => {
    const origin = await waitForOrigin(server);
    if (closing) throw new Error('終了処理中です。');
    keepAlive = setInterval(() => {
      fetch(`${origin}/`, {signal: AbortSignal.timeout(10_000)})
        .then(response => response.arrayBuffer())
        .catch(() => {});
    }, KEEP_ALIVE_INTERVAL);
    browserLaunch = launchBrowser();
    const browser = await browserLaunch;
    browser.once('disconnected', () => {
      if (!closing) fail(new Error('ブラウザーが予期せず終了しました。'));
    });
    const page = await openPage(browser, origin);
    page.once('crash', () => fail(new Error('検査ページがクラッシュしました。')));
    await importModels(page, origin, modelA, modelB);
    return callback(page);
  };

  const errors = [];
  let result;
  try {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-api-'));
    server = startServer(executable, dataDir);
    server.closed.then(() => {
      if (!closing) fail(new Error(`サーバーが予期せず終了しました。\n${server.output}`));
    });
    const work = run();
    work.catch(() => {});
    result = await Promise.race([work, failure]);
  } catch (error) {
    errors.push(error);
  }

  closing = true;
  clearInterval(keepAlive);
  const cleanup = [
    async () => {
      const browser = await browserLaunch?.catch(() => null);
      if (browser && !await settles(browser.close(), 15_000)) {
        throw new Error('ブラウザーを時間内に終了できませんでした。');
      }
    },
    async () => {
      if (server) await stopServer(server);
    },
    async () => {
      if (!dataDir) return;
      await fs.rm(dataDir, {recursive: true, force: true, maxRetries: 10, retryDelay: 200});
    }
  ];
  for (const step of cleanup) {
    await step().catch(error => errors.push(error));
  }
  for (const signal of SIGNALS) process.off(signal, interrupt);

  if (errors.length) {
    for (const error of errors.slice(1)) console.error(`後始末のエラー: ${error.message}`);
    throw errors[0];
  }
  return result;
}

/** 公開メソッドを呼び、結果のJSON文字列を分割して受け取る。 */
async function callRaw(page, method, params = {}) {
  if (!METHODS.has(method)) throw new Error('使用できないメソッドです。');
  const handle = await page.evaluateHandle(async ({method, params}) => {
    try {
      const value = await window.PRISMD[method](params);
      const text = JSON.stringify(value ?? null).replace(
        /[\u0080-\uffff]/g,
        char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
      );
      return {text};
    } catch (error) {
      return {error: String(error?.message ?? error)};
    }
  }, {method, params});
  try {
    const {error, length} = await handle.evaluate(value => ({
      error: value.error ?? null,
      length: value.text?.length ?? 0
    }));
    if (error !== null) throw new Error(error);
    const chunks = [];
    for (let start = 0; start < length; start += CHUNK_CHARS) {
      chunks.push(await handle.evaluate(
        (value, [from, to]) => value.text.slice(from, to),
        [start, start + CHUNK_CHARS]
      ));
    }
    return chunks.join('');
  } finally {
    await handle.dispose().catch(() => {});
  }
}

async function callApi(page, method, params) {
  return JSON.parse(await callRaw(page, method, params));
}

/** 検査セットを実行し、レポート本体を転送せずにIDだけを受け取る。 */
async function runForId(page, params) {
  const {id, error} = await page.evaluate(async params => {
    try {
      const report = await window.PRISMD.runInspectionSet(params);
      return {id: report?.id ?? null};
    } catch (error) {
      return {error: String(error?.message ?? error)};
    }
  }, params);
  if (error !== undefined) throw new Error(error);
  if (id === null) throw new Error('検査結果のIDを取得できませんでした。');
  return id;
}

function writeLine(text) {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${text}\n`, error => (error ? reject(error) : resolve()));
  });
}

// 上限を超えた行は内容を保持せず、null として返す。
async function* readLines(stream) {
  let parts = [];
  let size = 0;
  const take = () => {
    const line = size > MAX_LINE_BYTES ? null : Buffer.concat(parts).toString('utf8');
    parts = [];
    size = 0;
    return line;
  };
  for await (const chunk of stream) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      size += end - start;
      if (size > MAX_LINE_BYTES) parts = [];
      else parts.push(chunk.subarray(start, end));
      if (newline < 0) break;
      yield take();
      start = newline + 1;
    }
  }
  if (size) yield take();
}

async function handleLine(page, line) {
  let id = null;
  try {
    if (line === null) throw new Error('1行のサイズが上限を超えています。');
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      throw new Error('JSONとして読み取れません。');
    }
    if (!isObject(request)) throw new Error('要求はJSONオブジェクトにしてください。');
    const validId = Number.isFinite(request.id)
      || (typeof request.id === 'string' && request.id.length <= 200);
    if (!validId) throw new Error('idは数値または200文字以内の文字列にしてください。');
    id = request.id;
    const {method, params = {}} = request;
    if (!METHODS.has(method)) throw new Error('使用できないメソッドです。');
    if (!isObject(params)) throw new Error('paramsはJSONオブジェクトにしてください。');
    const result = await callRaw(page, method, params);
    return `{"id":${JSON.stringify(id)},"ok":true,"result":${result}}`;
  } catch (error) {
    return JSON.stringify({id, ok: false, error: error.message});
  }
}

async function serve(page) {
  for await (const line of readLines(process.stdin)) {
    const text = line === null ? null : line.trim();
    if (text !== '') await writeLine(await handleLine(page, text));
  }
}

async function readReference(file) {
  const bytes = await fs.readFile(await requireFile(file, '参照画像', ['.png', '.jpg', '.jpeg']));
  const signature = bytes.subarray(0, 8).toString('hex');
  let mime;
  if (signature === '89504e470d0a1a0a') mime = 'image/png';
  else if (signature.startsWith('ffd8ff')) mime = 'image/jpeg';
  else throw usageError('参照画像はPNGまたはJPEGにしてください。');
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

async function readJson(file, label) {
  const source = await fs.readFile(await requireFile(file, label), 'utf8');
  try {
    return JSON.parse(source.trim());
  } catch {
    throw usageError(`${label}をJSONとして読み取れません。`);
  }
}

// config と layoutFile はファイル名でも書ける。場所は、それを書いたファイルから見た位置とする。
async function inlineConfig(step, folder) {
  let base = folder;
  if (typeof step.config === 'string') {
    const file = path.resolve(folder, step.config);
    step.config = await readJson(file, `設定ファイル ${step.config} `);
    base = path.dirname(file);
  }
  if (!isObject(step.config) || step.config.layoutFile === undefined) return;
  const {layoutFile, ...config} = step.config;
  if (typeof layoutFile !== 'string') throw usageError('layoutFile はファイル名で書いてください。');
  step.config = {...config, layout: await readJson(path.resolve(base, layoutFile), `区分け表 ${layoutFile} `)};
}

async function readSet(file, reference, fast) {
  const params = await readJson(file, '検査セット');
  if (!isObject(params)) throw usageError('検査セットはJSONオブジェクトにしてください。');
  if (reference) params.reference = await readReference(reference);
  if (fast) params.fast = true;
  if (Array.isArray(params.steps)) {
    const folder = path.dirname(path.resolve(file));
    for (const step of params.steps) if (isObject(step)) await inlineConfig(step, folder);
  }
  return params;
}

async function checkOutput(file, label) {
  const out = path.resolve(file);
  const format = FORMATS[path.extname(out).toLowerCase()];
  if (!format) throw usageError(`${label} の拡張子は .zip / .html / .json にしてください。`);
  if (await fs.lstat(out).catch(() => null)) throw usageError('出力先のファイルは既に存在します。');
  return {out, format};
}

async function prepareItem(item, index, base, outputs) {
  if (!isObject(item)) throw usageError('各項目はJSONオブジェクトにしてください。');
  const unknown = Object.keys(item).find(key => !BATCH_KEYS.includes(key));
  if (unknown !== undefined) throw usageError(`不明な項目です: ${unknown}`);
  for (const key of ['set', 'out', 'reference']) {
    if (key === 'reference' && item[key] === undefined) continue;
    if (typeof item[key] !== 'string' || !item[key].trim()) {
      throw usageError(`${key} は空でない文字列にしてください。`);
    }
  }
  for (const key of ['fast', 'compact']) {
    if (item[key] !== undefined && typeof item[key] !== 'boolean') {
      throw usageError(`${key} は true または false にしてください。`);
    }
  }
  const {out, format} = await checkOutput(path.resolve(base, item.out), 'out');
  if (item.compact && format !== 'zip') throw usageError('compact は .zip の出力でのみ使用できます。');
  const parent = await fs.realpath(path.dirname(out)).catch(() => null);
  if (!parent) throw usageError('出力先のフォルダーが見つかりません。');
  const key = path.join(parent, path.basename(out)).normalize('NFC').toLowerCase();
  if (outputs.has(key)) throw usageError('出力先が他の項目と重複しています。');
  outputs.add(key);
  const set = await requireFile(path.resolve(base, item.set), '検査セット');
  const reference = item.reference
    && await requireFile(path.resolve(base, item.reference), '参照画像', ['.png', '.jpg', '.jpeg']);
  return {
    out,
    format: item.compact ? 'compact' : format,
    info: {index, out},
    load: () => readSet(set, reference, item.fast)
  };
}

async function prepareList(file) {
  const label = '一括検査ファイル';
  const items = await readJson(file, label);
  if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH_ITEMS) {
    throw usageError(`${label}は1〜${MAX_BATCH_ITEMS}件の配列にしてください。`);
  }
  const base = path.dirname(path.resolve(file));
  const outputs = new Set();
  const jobs = [];
  for (const [index, item] of items.entries()) {
    try {
      jobs.push(await prepareItem(item, index, base, outputs));
    } catch (error) {
      error.message = `${index + 1}件目: ${error.message}`;
      throw error;
    }
  }
  return jobs;
}

async function prepareBatch(options) {
  if (options.batch) {
    if (options.set || options.out || options.reference) {
      throw usageError('--batch は --set / --out / --reference と同時に指定できません。');
    }
    return prepareList(options.batch);
  }
  if (!options.set && !options.out && !options.reference) return null;
  if (!options.set || !options.out) throw usageError('--set と --out は両方指定してください。');
  const {out, format} = await checkOutput(options.out, '--out');
  const params = await readSet(options.set, options.reference);
  return [{out, format, load: async () => params}];
}

const seconds = ms => `${(ms / 1000).toFixed(2)}秒`;

// VRM の工程の判定だけを、画像を運ばずに受け取る。
async function readVerdicts(page, id) {
  return page.evaluate(async id => {
    const {report} = await window.PRISMD.getResults({id});
    const judged = (report?.steps ?? []).filter(({data}) => data?.verdict);
    if (!judged.length) return {};
    const verdicts = judged.map(({step, data}) => ({
      kind: step.kind, label: step.label, verdict: data.verdict, worst: data.worst ?? null
    }));
    return {verdicts, gpu: judged[0].data.gpu, renderer: judged[0].data.renderer};
  }, id);
}

async function runBatch(page, {out, format, info, load}, label) {
  const params = await load();
  const started = performance.now();
  const id = await runForId(page, params);
  const ran = performance.now();
  const exported = await callApi(page, 'exportReport', {id, format});
  const bytes = Buffer.from(exported.base64, 'base64');
  const received = performance.now();
  await fs.writeFile(out, bytes, {flag: 'wx'});
  const written = performance.now();
  console.error([
    `${label} 検査: ${seconds(ran - started)}`,
    `書き出し: ${seconds(received - ran)}`,
    `保存: ${seconds(written - received)}`
  ].join(' / '));
  const result = {...info, reportId: id, mime: exported.mime, bytes: bytes.length, ...await readVerdicts(page, id)};
  await writeLine(JSON.stringify({id: 'batch', ok: true, result}));
}

async function runJobs(page, jobs) {
  for (const [index, job] of jobs.entries()) {
    const label = `[${index + 1}/${jobs.length}]`;
    try {
      await runBatch(page, job, label);
    } catch (error) {
      if (job.info) error.message = `${label} ${error.message}`;
      throw error;
    }
  }
}

function parseArguments(args) {
  const files = [];
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (!argument.startsWith('--')) {
      files.push(argument);
      continue;
    }
    const name = argument.slice(2);
    if (!['set', 'out', 'reference', 'batch'].includes(name)) throw usageError(`不明な指定です: ${argument}`);
    if (Object.hasOwn(options, name)) throw usageError(`${argument} が重複しています。`);
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw usageError(`${argument} の値がありません。`);
    options[name] = value;
    index += 1;
  }
  if (files.length < 2 || files.length > 3) throw usageError('ファイルの指定が正しくありません。');
  return {files, options};
}

async function main() {
  process.stdout.on('error', () => {});
  try {
    const {files: [binary, fileA, fileB], options} = parseArguments(process.argv.slice(2));
    const jobs = await prepareBatch(options);
    const started = performance.now();
    await withSession(binary, fileA, fileB, async page => {
      if (jobs) console.error(`起動・読み込み: ${seconds(performance.now() - started)}`);
      const models = await callApi(page, 'listModels', {});
      await writeLine(JSON.stringify({ready: true, models}));
      await (jobs ? runJobs(page, jobs) : serve(page));
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode ?? 1;
  } finally {
    process.stdin.destroy();
  }
}

module.exports = {withSession, callApi};

if (require.main === module) main();
