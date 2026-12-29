'use strict';

// VRMを画面で開き、情報・操作・検査の工程を通しで確かめる。
// 使い方: node tests/vrm-browser.cjs <ビルドしたサーバー>
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { withSession, callApi } = require('../scripts/prism-api.cjs');
const { makeVrm, CONFIG } = require('./vrm-fixture.cjs');

const [binary] = process.argv.slice(2);
if (!binary) throw new Error('実行ファイルを指定してください。');
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-vrm-'));
const file = (name, settings) => {
  const target = path.join(folder, `${name}.vrm`);
  fs.writeFileSync(target, makeVrm(settings));
  return target;
};
const run = async (page, ...steps) => (await callApi(page, 'runInspectionSet', { name: '試し', steps })).steps;
const row = (step, label) => step.rows.find((item) => item.label === label)?.value;
const calm = { ...CONFIG, groups: ['open', 'arms'], scales: [] };

async function good(page) {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  assert.match(await page.locator('.A .stats').innerText(), /VRM 1\.0[\s\S]*Fixture/);

  // 情報と操作
  await page.locator('.A .vrmButton').click();
  const box = page.locator('.A .vrmPanel');
  const text = await box.innerText();
  for (const word of ['Fixture', '法人も可', '人型の骨　17本', '表情　10種類', '目の骨', '12', '2(1組)']) assert.ok(text.includes(word), `画面に「${word}」が無い`);
  const shot = async () => (await run(page, { kind: 'layers', modes: ['clay'], size: 512 }))[0].images[0].url;
  const before = await shot();
  await box.getByRole('slider').first().fill('1');
  assert.notEqual(await shot(), before, '表情で形が変わる');
  await box.getByRole('button', { name: '表情を戻す' }).click();
  assert.equal(await shot(), before, '表情を戻すと元の形になる');
  await box.getByRole('slider').nth(10).fill('40');
  await box.getByRole('button', { name: '正面を見る' }).click();
  const sway = box.getByRole('checkbox');
  assert.equal(await sway.isChecked(), false, '揺れは切った状態で開く');
  await sway.check();
  await page.waitForTimeout(500);
  await sway.uncheck();
  await box.getByRole('button', { name: '揺れを初期化' }).click();
  assert.equal(await shot(), before, '初期化すると元の形になる');
  await page.locator('.A .vrmButton').click();
  assert.equal(await box.isVisible(), false);

  // 法線マップ
  for (const name of ['法線', '凹凸', '質感']) await page.locator('.A .modes').getByRole('button', { name, exact: true }).click();
  const [layers] = await run(page, { kind: 'layers', modes: ['normal', 'relief'], size: 512 });
  assert.equal(layers.images.length, 2);
  assert.equal(row(layers, '法線マップのある材質'), '2 / 3');
  assert.ok(row(layers, '凹凸だけ：法線マップで変わった画素') > 0);
  assert.match(layers.warnings.join(), /White/);

  // 工程
  const [rules, springs, clip] = await run(page, { kind: 'vrmRules' }, { kind: 'vrmSprings', config: { groups: calm.groups } }, { kind: 'vrmClip', config: calm });
  assert.equal(rules.data.verdict, 'warn');
  assert.equal(springs.data.verdict, 'pass', JSON.stringify(springs.data.conditions.filter((item) => item.verdict !== 'pass')));
  assert.equal(clip.data.verdict, 'pass', JSON.stringify(clip.data.worst));
  for (const step of [rules, springs, clip]) {
    assert.equal(step.images.length, 0, '絵を残さない');
    assert.ok(row(step, 'GPU') && row(step, 'レンダラー'));
  }
  // 1コマで向きを変えると、最初のコマで布がひっくり返る。これを見落とさない。
  const [jump] = await run(page, { kind: 'vrmClip', config: { ...CONFIG, conditions: [{ name: '向き', root: [{ t: 0, turn: 180 }] }] } });
  assert.equal(jump.data.verdict, 'fail');
  assert.equal(jump.data.worst.condition, '向き');
  assert.ok(jump.data.worst.frame >= 1 && jump.data.worst.points > 0 && jump.data.details.every((item) => item.condition === '向き'));
  assert.ok(jump.data.details.some((item) => item.check === '中の布が見える' && item.points > 0 && item.seconds > 0));

  // まちがった設定と中止
  await assert.rejects(run(page, { kind: 'vrmClip' }), /parts/);
  await assert.rejects(run(page, { kind: 'layers', config: {} }), /config/);
  const { id } = await callApi(page, 'submit', { name: '中止', steps: [{ kind: 'vrmClip', config: { ...CONFIG, set: 'full' } }] });
  await callApi(page, 'cancel', { id });
  let state;
  do state = await callApi(page, 'getResults', { id }); while (state.state === 'running');
  assert.equal(state.state, 'cancelled');

  // 書き出し
  const report = await callApi(page, 'runInspectionSet', { name: '書き出し', steps: [{ kind: 'vrmRules' }] });
  const { base64 } = await callApi(page, 'exportReport', { id: report.id, format: 'html' });
  assert.match(Buffer.from(base64, 'base64').toString('utf8'), /VRMの決まり/);
  assert.deepEqual(errors, []);
}

async function bad(page) {
  const [springs, clip] = await run(page, { kind: 'vrmSprings', config: { groups: ['open', 'place'] } }, { kind: 'vrmClip', config: { ...CONFIG, groups: ['place'] } });
  assert.equal(springs.data.verdict, 'fail');
  assert.ok(springs.data.conditions.filter((item) => item.group === 'open').every((item) => item.verdict === 'pass'));
  assert.ok(springs.data.conditions.some((item) => item.stuckSprings.length), '戻らない束を出す');
  assert.match(row(springs, '戻らない束'), /Cloth/);
  assert.equal(clip.data.verdict, 'fail');
  assert.ok(clip.data.details.some((item) => item.remains));
}

// 1つの束だけが戻らず、その骨に名前が無いモデル。
async function unnamed(page) {
  const [springs] = await run(page, { kind: 'vrmSprings', config: { groups: ['place'] } });
  assert.equal(springs.data.verdict, 'fail', '名前の無い骨も調べる');
  // 書いた名前が1つでも見つからなければ断る。
  const wrong = (parts) => run(page, { kind: 'vrmClip', config: { ...CONFIG, parts: { ...CONFIG.parts, ...parts } } });
  await assert.rejects(wrong({ 脚: { mesh: ['Legs', 'Lgs'] } }), /Lgs/);
  await assert.rejects(wrong({ 脚: [{ mesh: 'Legs' }, { mesh: 'Head', box: [[9, 9, 9], [10, 10, 10]] }] }), /当てはまる点がありません/);
  await assert.rejects(run(page, { kind: 'vrmClip', config: { ...CONFIG, layout: [['Legs', 0, 'A', 0, 99999]], parts: { ...CONFIG.parts, 脚: { part: 'A' } } } }), /区分け表/);
  // モデルに無い骨は、動かしていないことを知らせる。
  const [chest] = await run(page, { kind: 'vrmSprings', config: { conditions: [{ pose: [{ bones: { chest: [5, 0, 0] } }] }] } });
  assert.match(chest.warnings.join(), /chest/);
  assert.equal(chest.data.verdict, 'warn', '動かない条件を合格にしない');
  // 布が近くに無い調べ方は、同じ組の cross があるときだけ合格にする。
  const { parts, checks } = CONFIG;
  const near = async (...more) => (await run(page, { kind: 'vrmClip', config: { parts: { ...parts, 頭: 'Head' }, checks: [{ ...checks[0], rangeMm: 1 }, ...more], conditions: [{ name: '立つ', settle: 0.2 }] } }))[0].data;
  assert.equal((await near()).verdict, 'warn');
  assert.equal((await near({ name: '別の組', type: 'cross', part: '頭', other: '布' })).verdict, 'warn');
  const covered = await near(checks[2]);
  assert.deepEqual([covered.verdict, covered.targets[0].near, covered.targets[0].crossed], ['pass', 0, true]);
}

// 布が離れたまま止まるときは、交わりが無くても合格にしない。
async function away(page) {
  const { parts, checks } = CONFIG;
  const [clip] = await run(page, { kind: 'vrmClip', config: { parts, checks: [{ ...checks[0], rangeMm: 120 }], groups: ['place'] } });
  assert.notEqual(clip.data.verdict, 'pass');
  assert.ok(row(clip, '脚の突き抜け：調べた数'));
}

async function old(page) {
  assert.match(await page.locator('.A .stats').innerText(), /VRM 0\.x/);
  await page.locator('.A .vrmButton').click();
  assert.match(await page.locator('.A .vrmPanel').innerText(), /VRM 0\.x です/);
  const [rules, springs, clip] = await run(page, { kind: 'vrmRules' }, { kind: 'vrmSprings', config: { groups: ['open', 'arms'] } }, { kind: 'vrmClip', config: { ...calm, groups: ['open', 'pose'] } });
  assert.equal(rules.data.errors, 0);
  assert.equal(springs.data.verdict, 'pass');
  assert.equal(clip.data.details.filter((item) => item.condition.startsWith('開くだけ')).every((item) => item.points === 0), true);
}

async function plain(page) {
  await page.locator('.A .vrmButton').click();
  assert.match(await page.locator('.A .vrmPanel').innerText(), /VRM の情報がありません/);
  await assert.rejects(run(page, { kind: 'vrmRules' }), /VRM のモデル/);
  assert.equal((await run(page, { kind: 'mesh' }))[0].step.kind, 'mesh');
}

(async () => {
  try {
    for (const [name, settings, work] of [
      ['good', {}, good], ['bad', { stiffness: 0 }, bad], ['away', { stiffness: 0 }, away], ['unnamed', { edit: (json) => {
        const { springs } = json.extensions.VRMC_springBone;
        springs[0].joints[0].stiffness = 0;
        delete springs[0].name;
        springs[0].joints.forEach(({ node }) => { delete json.nodes[node].name; });
      } }, unnamed],
      ['old', { version: '0.x' }, old],
      ['plain', { edit: (json) => { delete json.extensions; delete json.extensionsUsed; } }, plain],
    ]) {
      await withSession(binary, file(name, settings), null, work);
      console.log(`${name}: ok`);
    }
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
