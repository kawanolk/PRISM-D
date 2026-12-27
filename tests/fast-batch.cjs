'use strict';

// 使い方: node tests/fast-batch.cjs <実行ファイル> <モデルA.glb|fbx> [検査セット.json]
const assert = require('node:assert/strict');
const {execFile} = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const CLI = path.join(__dirname, '..', 'scripts', 'prism-api.cjs');
const RUN_TIMEOUT = 15 * 60_000;
const DEFAULT_SET = {name: 'GPU', steps: [{kind: 'layers', size: 256, modes: ['color', 'clay']}]};

const count = (text, pattern) => text.match(pattern)?.length ?? 0;
const exists = file => fs.access(file).then(() => true, () => false);

async function main() {
  const [binary, fileA, setFile] = process.argv.slice(2);
  if (!binary || !fileA) throw new Error('使い方: node tests/fast-batch.cjs <実行ファイル> <モデルA.glb|fbx> [検査セット.json]');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fast-batch-'));
  const temp = path.join(root, 'temp');
  const work = path.join(root, 'work');
  const at = name => path.join(work, name);
  const env = {...process.env, TMP: temp, TEMP: temp, TMPDIR: temp};
  const run = args => new Promise(resolve => {
    execFile(
      process.execPath,
      [CLI, path.resolve(binary), path.resolve(fileA), ...args],
      {env, timeout: RUN_TIMEOUT, maxBuffer: 64 * 1024 * 1024, windowsHide: true},
      (error, stdout, stderr) => resolve({code: error ? error.code : 0, stdout, stderr})
    );
  });
  const runList = async items => {
    await fs.writeFile(at('batch.json'), JSON.stringify(items));
    return run(['--batch', at('batch.json')]);
  };
  const assertClean = async () => {
    const left = (await fs.readdir(temp)).filter(name => name.startsWith('prism-api-'));
    assert.deepEqual(left, [], '一時フォルダーが残っています。');
  };

  try {
    await fs.mkdir(temp);
    await fs.mkdir(work);
    const set = setFile ? await fs.readFile(setFile, 'utf8') : JSON.stringify(DEFAULT_SET);
    await fs.writeFile(at('set.json'), set);
    await fs.writeFile(at('broken.json'), '{');
    await fs.writeFile(at('kept.zip'), 'keep');

    const good = {set: 'set.json', out: 'new.zip'};
    const rejected = [
      [[], /1〜128件/],
      [Array.from({length: 129}, (_, index) => ({set: 'set.json', out: `${index}.zip`})), /1〜128件/],
      [[good, {set: 'set.json', out: './NEW.zip'}], /2件目: 出力先が他の項目と重複/],
      [[good, {set: 'set.json', out: 'kept.zip'}], /2件目: 出力先のファイルは既に存在/],
      [[{...good, out: 'new.json', compact: true}], /compact は \.zip/],
      [[{...good, fast: 1}], /fast は true または false/],
      [[{...good, set: 'missing.json'}], /検査セットが見つかりません/]
    ];
    for (const [items, message] of rejected) {
      const result = await runList(items);
      assert.equal(result.code, 2, result.stderr);
      assert.match(result.stderr, message);
      assert.equal(result.stdout, '');
    }
    const mixed = await run(['--batch', at('batch.json'), '--set', at('set.json')]);
    assert.equal(mixed.code, 2, mixed.stderr);
    assert.equal(await fs.readFile(at('kept.zip'), 'utf8'), 'keep');
    assert.equal(await exists(at('new.zip')), false);
    await assertClean();
    console.log('事前検証: 成功');

    const batch = await runList([
      {set: 'set.json', out: 'compact.zip', fast: true, compact: true},
      {set: 'set.json', out: 'full.json', fast: true}
    ]);
    assert.equal(batch.code, 0, batch.stderr);
    const lines = batch.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(lines.length, 3);
    assert.equal(lines[0].ready, true);
    assert.deepEqual(lines.slice(1).map(line => [line.ok, line.result.index]), [[true, 0], [true, 1]]);
    assert.equal(count(batch.stderr, /GPUレンダラー: /g), 1, '検査環境が再利用されていません。');
    assert.equal(count(batch.stderr, /起動・読み込み: [\d.]+秒/g), 1);
    assert.equal(count(batch.stderr, /検査: [\d.]+秒 \/ 書き出し: [\d.]+秒 \/ 保存: [\d.]+秒/g), 2);
    assert.equal((await fs.readFile(at('compact.zip'))).subarray(0, 2).toString('latin1'), 'PK');
    JSON.parse(await fs.readFile(at('full.json'), 'utf8'));
    await assertClean();
    console.log('同一プロセスでの一括検査: 成功');

    const failed = await runList([
      {set: 'set.json', out: 'first.json', fast: true},
      {set: 'broken.json', out: 'second.json'},
      {set: 'set.json', out: 'third.json', fast: true}
    ]);
    assert.equal(failed.code, 2, failed.stderr);
    assert.match(failed.stderr, /\[2\/3\] 検査セットをJSONとして読み取れません/);
    assert.doesNotMatch(failed.stderr, /後始末のエラー/);
    assert.equal(await exists(at('first.json')), true);
    assert.equal(await exists(at('second.json')), false);
    assert.equal(await exists(at('third.json')), false);
    await assertClean();
    console.log('途中の失敗と終了処理: 成功');
  } finally {
    await fs.rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 200})
      .catch(error => console.error(`テスト用の一時フォルダーを削除できませんでした: ${error.message}`));
  }
}

main().catch(error => {
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
});
