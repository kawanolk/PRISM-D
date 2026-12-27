'use strict';

// 使い方: node tests/compact.cjs
const assert = require('node:assert/strict');
const {readFile} = require('node:fs/promises');
const path = require('node:path');
const {pathToFileURL} = require('node:url');

const REPORT_FILE = path.join(__dirname, '..', 'web', 'inspection-report.js');
const FFLATE = './node_modules/three/examples/jsm/libs/fflate.module.js';
const FFLATE_URL = pathToFileURL(path.join(__dirname, '..', FFLATE)).href;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const IMAGE_URL = `data:image/png;base64,${PNG}`;
const REPORT = {
  type: 'prism-inspection-set',
  version: 1,
  id: 'compact-test',
  name: '軽量出力の検査',
  createdAt: '2026-01-02T03:04:05.000Z',
  models: {a: {name: 'model.glb', id: 'model-a', digest: 'abc123'}, b: null},
  steps: [
    {
      step: {kind: 'layers', label: '材質', size: 256, modes: ['color', 'clay']},
      images: [{label: 'color', url: IMAGE_URL}, {label: 'clay', url: IMAGE_URL}],
      rows: [{label: '面数', value: 12, unit: '面'}],
      warnings: ['確認用の警告'],
      data: {before: [1, 2], after: [3, 4]}
    },
    {step: {kind: 'mesh', label: 'メッシュ'}, images: [{label: 'mesh', url: IMAGE_URL}], rows: [], warnings: [], data: {}}
  ]
};
const IMAGE_PATHS = [
  'images/step-01_image-01.png',
  'images/step-01_image-02.png',
  'images/step-02_image-01.png'
];

// 実行時の node_modules は web からの相対パスだが、実体はリポジトリ直下にあるため、参照先だけを差し替えて読み込む。
async function loadReport() {
  const source = await readFile(REPORT_FILE, 'utf8');
  assert.ok(source.includes(`'${FFLATE}'`), 'fflateの読み込み元が見つかりません');
  const code = source.replace(`'${FFLATE}'`, () => JSON.stringify(FFLATE_URL));
  return import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
}

const bytesOf = result => Buffer.from(result.base64, 'base64');
const sources = html => [...html.matchAll(/<img [^>]*src="([^"]*)"/g)].map(match => match[1]);
const withoutImages = html => html.replace(/ src="[^"]*"/g, '').replace(/img-src [^"]*"/, '"');

async function main() {
  const {makeExport, exportReportAsync} = await loadReport();
  const {unzipSync} = await import(FFLATE_URL);
  const unzip = result => Object.fromEntries(
    Object.entries(unzipSync(bytesOf(result))).map(([name, bytes]) => [name, Buffer.from(bytes)])
  );
  const report = structuredClone(REPORT);

  const html = await makeExport(report, 'html');
  const json = await makeExport(report, 'json');
  assert.deepEqual(await exportReportAsync(report, 'html'), html);
  assert.deepEqual(await exportReportAsync(report, 'json'), json);
  assert.deepEqual(sources(bytesOf(html).toString('utf8')), IMAGE_PATHS.map(() => IMAGE_URL));
  assert.deepEqual(JSON.parse(bytesOf(json).toString('utf8')), REPORT);
  console.log('HTMLとJSONの単体出力: 成功');

  const normalResult = await makeExport(report, 'zip');
  const asyncResult = await exportReportAsync(report, 'zip');
  const normal = unzip(normalResult);
  assert.equal(asyncResult.name, normalResult.name);
  assert.equal(asyncResult.mime, normalResult.mime);
  assert.deepEqual(unzip(asyncResult), normal);
  assert.deepEqual(normal['report.html'], bytesOf(html));
  assert.deepEqual(normal['report.json'], bytesOf(json));
  console.log('通常ZIP: 成功');

  const compactResult = await exportReportAsync(report, 'compact');
  const compact = unzip(compactResult);
  assert.equal(compactResult.name, 'inspection-report-compact-test-compact.zip');
  assert.equal(compactResult.mime, 'application/zip');
  assert.deepEqual(Object.keys(compact).sort(), Object.keys(normal).sort());
  for (const name of Object.keys(normal)) {
    if (!['report.html', 'report.json'].includes(name)) assert.deepEqual(compact[name], normal[name], name);
  }
  for (const name of IMAGE_PATHS) assert.deepEqual(compact[name], Buffer.from(PNG, 'base64'), name);
  const compactHtml = compact['report.html'].toString('utf8');
  assert.deepEqual(sources(compactHtml), IMAGE_PATHS);
  assert.doesNotMatch(compactHtml, /data:image/);
  assert.equal(withoutImages(compactHtml), withoutImages(bytesOf(html).toString('utf8')));
  const parsed = JSON.parse(compact['report.json'].toString('utf8'));
  assert.deepEqual(parsed.steps.flatMap(step => step.images.map(image => image.url)), IMAGE_PATHS);
  for (const image of parsed.steps.flatMap(step => step.images)) image.url = IMAGE_URL;
  assert.deepEqual(parsed, REPORT);
  console.log('軽量ZIP: 成功');

  await assert.rejects(makeExport(report, 'compact'), /出力形式/);
  assert.deepEqual(report, REPORT);
  console.log('入力データの保持: 成功');
}

main().catch(error => {
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
});
