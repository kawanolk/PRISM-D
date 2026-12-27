'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { withSession } = require('../scripts/prism-api.cjs');

const [binary, fileA, outputArg, fileB] = process.argv.slice(2);
const LIMIT = 300000;
const failures = [];

function check(ok, label) {
  console.log(`${ok ? 'OK' : 'NG'}  ${label}`);
  if (!ok) failures.push(label);
}

async function diagnose(page) {
  const runs = await page.evaluate(async () => {
    window.__prismFastDebug = true;
    const steps = [{ kind: 'layers', size: 256, modes: ['color', 'clay', 'albedo', 'grid'] }];
    const out = [];
    for (let i = 0; i < 2; i += 1) {
      const report = await window.PRISMD.runInspectionSet({ name: '高速検査の診断', steps, fast: true });
      out.push({ performance: report.performance, errors: report.steps.map((step) => step.error).filter(Boolean) });
    }
    return out;
  });
  runs.forEach((run, i) => console.log(`API ${i + 1}回目: ${JSON.stringify(run.performance, null, 2)}`));
  check(runs.every((run) => !run.errors.length), 'API: 検査エラーなし');
  check(runs[0].performance?.cache.misses === 1, 'API: 1回目は再計算');
  check(runs[1].performance?.cache.hits === 1, 'API: 2回目は再利用');
}

async function ui(page, output) {
  const panel = page.locator('#insSuite');
  const act = (name) => panel.locator(`[data-act="${name}"]`);
  const field = (name) => panel.locator(`[data-field="${name}"]`);
  const status = panel.locator('[role="status"]');
  const shot = async (name) => {
    if (output) await page.screenshot({ path: path.join(output, `${name}.png`) });
  };
  const checkStatus = async (label, expected) => {
    const text = (await status.textContent()).trim();
    const failed = (await status.getAttribute('data-error')) === 'true';
    check(!failed && text.includes(expected), `${label}: ${text}`);
  };
  const run = async (label, button = 'run') => {
    await act(button).click();
    await panel.locator('[data-act="run"]:not([disabled])').waitFor({ timeout: LIMIT });
    await checkStatus(label, '検査が終わりました');
    const summary = (await panel.locator('.perf > summary').textContent()).trim();
    const counts = summary.match(/再利用\s*(\d+)件.*?再計算\s*(\d+)件/s);
    assert.ok(counts, `${label}: 計測の要約を読み取れません: ${summary}`);
    console.log(`${label}: ${summary}`);
    return { hits: Number(counts[1]), misses: Number(counts[2]) };
  };
  const clear = async () => {
    await act('clear-cache').click();
    await checkStatus('キャッシュの消去', 'キャッシュを消去しました');
  };
  const layout = async (label) => {
    const size = await panel.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return { left: box.left, right: box.right, extra: el.scrollWidth - el.clientWidth, width: innerWidth };
    });
    console.log(`${label}の寸法: ${JSON.stringify(size)}`);
    check(size.left >= -1 && size.right <= size.width + 1 && size.extra <= 1, `${label}: 横のはみ出しなし`);
  };

  await page.setViewportSize({ width: 1440, height: 920 });
  const opener = page.locator('#insSuiteOpen');
  if (!(await opener.isVisible())) await page.locator('#inspectionOpen').click();
  await opener.waitFor({ state: 'visible' });
  await opener.click();
  await panel.waitFor({ state: 'visible' });

  await field('runMode').selectOption('fast');
  await clear();
  const first = await run('高速1回目');
  check(first.hits === 0 && first.misses === 1, '画面: 1回目は再計算');
  const second = await run('高速2回目');
  check(second.hits === 1 && second.misses === 0, '画面: 2回目は再利用');
  await clear();
  const cleared = await run('消去後');
  check(cleared.hits === 0 && cleared.misses === 1, '画面: 消去後は再計算');

  const parts = await page.evaluate(async () => {
    const seen = new Set();
    return (await window.PRISMD.listParts({ slot: 'a' })).map((part) => part.name).filter((name) => {
      const key = name.toLowerCase();
      if (!name || name !== name.trim() || name.includes(',') || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  });
  assert.ok(parts.length, '選択できるパーツがありません');
  const [changed, unrelated] = parts;
  // 全体の工程に、変更パーツと無関係な工程を加えて絞り込みを確かめる。
  await act('add').click();
  await field('target').fill(`=${unrelated ?? changed}`);
  await field('runMode').selectOption('diff');
  const diffSummary = panel.locator('[data-el="diff"] > summary');
  await diffSummary.click();
  await field('changedParts').selectOption(changed);
  check((await panel.locator('[data-el="diffCount"]').textContent()) === '1件', `差分: 「${changed}」を選択`);
  await shot('diff');
  await diffSummary.click();
  await run('差分');
  const results = panel.locator('article.result');
  const scope = panel.locator('[data-el="results"] > .warn');
  check((await results.count()) === (unrelated ? 1 : 2), '差分: 実行した工程数');
  check((await scope.count()) === (unrelated ? 1 : 0), '差分: 限定範囲の表示');
  if (unrelated) console.log(await scope.textContent());
  else console.log('パーツが1つのため、絞り込みは未確認です');

  const full = await run('全件の再検査', 'run-full');
  check(full.hits === 0 && full.misses === 2, '全件: 全工程を再計算');
  check((await results.count()) === 2 && (await scope.count()) === 0, '全件: 限定範囲ではない');
  await panel.locator('.perf > summary').click();
  const rows = panel.locator('.perf tbody tr');
  await rows.first().waitFor({ state: 'visible' });
  const cells = await rows.evaluateAll((list) => list.map((row) => [...row.cells].map((cell) => cell.textContent)));
  console.log(`計測の内訳: ${JSON.stringify(cells)}`);
  check(cells.some(([name]) => name === 'キャッシュの使用量'), '計測の内訳を表示');

  // ファイルを書き込まないよう、ダウンロードの直前で内容を受け取る。
  await page.evaluate(() => {
    const create = URL.createObjectURL.bind(URL);
    let last;
    URL.createObjectURL = (blob) => {
      last = blob;
      return create(blob);
    };
    HTMLAnchorElement.prototype.click = function click() {
      if (this.download) window.__fastUiSaved = { name: this.download, blob: last };
      else HTMLElement.prototype.click.call(this);
    };
  });
  check((await act('compact').textContent()).trim() === '軽量ZIP', '軽量ZIPの項目');
  await act('compact').click();
  await page.waitForFunction(() => window.__fastUiSaved, null, { timeout: LIMIT });
  await panel.locator('[data-act="compact"]:not([disabled])').waitFor({ timeout: LIMIT });
  await checkStatus('軽量ZIP', 'レポートを書き出しました');
  const saved = await page.evaluate(async () => {
    const { name, blob } = window.__fastUiSaved;
    return { name, size: blob.size, head: [...new Uint8Array(await blob.slice(0, 4).arrayBuffer())] };
  });
  console.log(`軽量ZIP: ${JSON.stringify(saved)}`);
  check(/\.zip$/i.test(saved.name) && saved.head.join() === '80,75,3,4', '軽量ZIPの形式');
  await layout('通常の画面');
  await shot('desktop');

  await page.setViewportSize({ width: 390, height: 844 });
  // 画面幅で実効カメラが変わるため、描画の反映を待ち、1回目は準備として実行する。
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await field('runMode').selectOption('fast');
  await run('狭い画面の準備');
  const narrow = await run('狭い画面');
  check(narrow.hits === 2 && narrow.misses === 0, '狭い画面: 全工程を再利用');
  await layout('狭い画面');
  await shot('narrow');
}

async function main() {
  assert.ok(binary && fileA, '使い方: node tests/fast-ui.cjs 実行ファイル A.glb [新規出力先] [B.glb]');
  const output = outputArg ? path.resolve(outputArg) : null;
  if (output) fs.mkdirSync(output);
  await withSession(binary, fileA, fileB, async (page) => {
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      const text = message.text();
      if (text.includes('[prism-fast]')) console.log(text);
      else if (message.type() === 'error') errors.push(text);
    });
    await diagnose(page);
    await ui(page, output);
    check(!errors.length, `ページエラーなし${errors.length ? `: ${errors.join(' / ')}` : ''}`);
  });
  if (failures.length) throw new Error(`${failures.length}件失敗: ${failures.join('、')}`);
  console.log('すべての検査に合格しました');
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
