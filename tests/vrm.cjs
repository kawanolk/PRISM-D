'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeVrm, CONFIG } = require('./vrm-fixture.cjs');

const root = path.join(__dirname, '..', 'web');
const load = (name) => import(`data:text/javascript;base64,${fs.readFileSync(path.join(root, name)).toString('base64')}`);
const rulesModule = load('inspection-vrm-rules.js');
const planModule = load('inspection-vrm-plan.js');
const workerModule = load('inspection-vrm-worker.js');
const buffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);

async function check(options, limits) {
  const { readGlb, checkVrm } = await rulesModule;
  const { json, bin } = readGlb(buffer(makeVrm(options)));
  const result = checkVrm(json, bin, limits);
  return { ...result, level: Object.fromEntries(result.items.map((item) => [item.id, item.level])), item: (id) => result.items.find((item) => item.id === id) };
}

test('そろったVRMは、不合格の決まりが無い', async () => {
  const result = await check();
  assert.equal(result.version, '1.0');
  assert.deepEqual(result.items.filter((item) => item.level !== 'ok').map((item) => item.id), ['thumbnail']);
  assert.equal(result.verdict, 'warn');
});

const BROKEN = [
  ['必須の骨が無い', 'requiredBones', 'error', (json) => { delete json.extensions.VRMC_vrm.humanoid.humanBones.leftHand; }],
  ['左右の足が同じ節', 'boneTree', 'error', (json) => { const bones = json.extensions.VRMC_vrm.humanoid.humanBones; bones.leftFoot.node = bones.rightFoot.node; }],
  ['腕が下がっている', 'tpose', 'error', (json, ids) => { json.nodes[ids.leftUpperArm].rotation = [0, 0, -0.5, Math.sqrt(0.75)]; }],
  ['表情の番号が範囲外', 'expressions', 'error', (json) => { json.extensions.VRMC_vrm.expressions.preset.aa.morphTargetBinds[0].index = 9; }],
  ['よく使う表情が無い', 'expressionSet', 'warn', (json) => { delete json.extensions.VRMC_vrm.expressions.preset.happy; }],
  ['目の骨が無い', 'lookAt', 'warn', (json) => { delete json.extensions.VRMC_vrm.humanoid.humanBones.leftEye; }],
  ['当たりの組の番号が範囲外', 'springs', 'error', (json) => { json.extensions.VRMC_springBone.springs[0].colliderGroups = [7]; }],
  ['当たりの番号が範囲外', 'springs', 'error', (json) => { json.extensions.VRMC_springBone.colliderGroups[0].colliders.push(50); }],
  ['同じ骨が2つの束にある', 'springs', 'error', (json) => { const { springs } = json.extensions.VRMC_springBone; springs[1].joints = springs[0].joints; }],
  ['抵抗が範囲外', 'springValues', 'warn', (json) => { json.extensions.VRMC_springBone.springs[0].joints[0].dragForce = 3; }],
  ['当たりが布の骨を飲み込む', 'insideColliders', 'warn', (json) => { json.extensions.VRMC_springBone.colliders[0].shape.capsule.radius = 0.4; }],
  ['作者名が仮のまま', 'author', 'warn', (json) => { json.extensions.VRMC_vrm.meta.authors = ['未設定']; }],
  ['作者名が空', 'author', 'warn', (json) => { json.extensions.VRMC_vrm.meta.authors = []; }],
  ['許諾の文書が無い', 'meta', 'error', (json) => { delete json.extensions.VRMC_vrm.meta.licenseUrl; }],
  ['拡張の宣言漏れ', 'version', 'error', (json) => { json.extensionsUsed = ['VRMC_vrm']; }],
  ['床から浮いている', 'ground', 'warn', (json) => { json.accessors.forEach((item) => { if (item.type === 'VEC3' && item.min) item.min[1] = 0.3; }); }],
];
for (const [name, id, level, edit] of BROKEN) {
  test(`決まり: ${name}`, async () => assert.equal((await check({ edit })).level[id], level));
}

test('骨の割り当てのこわれを見つける', async () => {
  const { readGlb, checkVrm } = await rulesModule;
  const { json, bin } = readGlb(buffer(makeVrm()));
  const { bufferView, count } = json.accessors[json.meshes[0].primitives[0].attributes.WEIGHTS_0];
  bin.fill(0, json.bufferViews[bufferView].byteOffset, json.bufferViews[bufferView].byteOffset + 16);
  assert.ok(count > 1);
  const item = checkVrm(json, bin).items.find(({ id }) => id === 'meshes');
  assert.equal(item.level, 'error');
  assert.match(item.message, /重みの合計が 1 でない点 1/);
});

test('0.xは対応していない所を知らせ、向きの違いで不合格にしない', async () => {
  const { readGlb, describeVrm } = await rulesModule;
  const result = await check({ version: '0.x' });
  assert.equal(result.version, '0.x');
  assert.equal(result.errors, 0, JSON.stringify(result.items.filter((item) => item.level === 'error')));
  assert.equal(result.level.version, 'warn');
  const info = describeVrm(readGlb(buffer(makeVrm({ version: '0.x' }))).json);
  assert.match(info.notes.join(), /0\.x/);
  assert.deepEqual(info.springs, { chains: 12, joints: 24, colliders: 1, groups: 1 });
});

test('VRMの情報が無いGLBと、こわれたファイル', async () => {
  const { readGlb, describeVrm, vrmVersion } = await rulesModule;
  const { json } = readGlb(buffer(makeVrm({ edit: (item) => { delete item.extensions; } })));
  assert.equal(vrmVersion(json), null);
  assert.equal(describeVrm(json).missingBones.length, 15);
  assert.throws(() => readGlb(new ArrayBuffer(40)), /GLB 2.0/);
  assert.throws(() => readGlb(buffer(makeVrm().subarray(0, 500))), /途中で切れて/);
});

test('絵を外しても、形・骨・揺れの情報は同じ', async () => {
  const { readGlb, withoutTextures } = await rulesModule;
  for (const version of ['1.0', '0.x']) {
    const before = readGlb(buffer(makeVrm({ version })));
    const after = readGlb(withoutTextures(buffer(makeVrm({ version }))));
    assert.equal(after.json.images, undefined);
    assert.equal(after.json.materials.every((item) => item.normalTexture === undefined), true);
    assert.deepEqual(after.json.nodes, before.json.nodes);
    assert.deepEqual(after.json.extensions.VRMC_springBone, before.json.extensions.VRMC_springBone);
    before.json.accessors.forEach((accessor, i) => {
      const bytes = ({ json, bin }) => {
        const view = json.bufferViews[json.accessors[i].bufferView];
        return Buffer.from(bin.subarray(view.byteOffset, view.byteOffset + view.byteLength));
      };
      assert.ok(bytes(before).equals(bytes(after)), `並び ${i}`);
    });
  }
});

test('設定のまちがいを、場所を示して断る', async () => {
  const { readPlan } = await planModule;
  const bad = [
    [{ foo: 1 }, /foo/], [{ parts: { a: {} } }, /空/], [{ parts: { a: { part: 'x' } } }, /layout/],
    [{ parts: CONFIG.parts, checks: [{ type: 'outside', part: '脚', cloth: '無い' }] }, /無い/],
    [{ parts: CONFIG.parts, checks: [{ type: '??' }] }, /type/], [{ groups: ['x'] }, /groups/],
    [{ parts: CONFIG.parts, checks: [{ type: 'hidden', part: '脚', pitch: -20 }] }, /pitch/],
    [{ conditions: [{ pose: [{ t: 1 }, { t: 1 }] }] }, /前の時刻/], [{ layout: [['a', 0, 'b', 0]] }, /layout\[0\]/],
  ];
  for (const [config, message] of bad) assert.throws(() => readPlan(config), message, JSON.stringify(config));
  assert.throws(() => readPlan({}, { needsChecks: true }), /parts/);
});

test('標準の条件に、求められた試し方がそろっている', async () => {
  const { readPlan, sampleFrames, poseAt, rootAt } = await planModule;
  const plan = readPlan(CONFIG);
  const conditions = plan.conditions(1);
  for (const fps of [30, 60, 120]) assert.ok(conditions.some((item) => item.group === 'open' && item.fps === fps && !item.pose.length));
  assert.deepEqual([...new Set(conditions.map((item) => item.group))], ['open', 'arms', 'place', 'walk', 'quick', 'pose', 'scale']);
  assert.deepEqual(conditions.filter((item) => item.group === 'scale').map((item) => item.scale), [0.7, 0.8, 1.3, 2]);
  assert.equal(new Set(conditions.map((item) => item.name)).size, conditions.length);
  assert.ok(readPlan({ set: 'full' }).conditions(1).length > 100);
  for (const condition of conditions) {
    const frames = sampleFrames(condition, plan.sample);
    assert.deepEqual(frames.slice(0, 3), [1, 2, 3], `${condition.name} は最初のコマから調べる`);
    assert.equal(frames.at(-1), Math.round((condition.motionEnd + condition.settle) * condition.fps));
  }
  const turned = conditions.find((item) => item.group === 'quick');
  assert.equal(rootAt(turned, 0).turn, 0);
  assert.equal(rootAt(turned, 9).turn, 180);
  assert.deepEqual(poseAt(turned, 0).bones.leftUpperArm, [0, 0, -75]);
  assert.deepEqual(readPlan({ conditions: [{ name: 'x' }] }).conditions(1).map((item) => item.name), ['x']);
});

test('続いた秒数と、いちばん悪いコマ', async () => {
  const { summarize } = await planModule;
  const rows = [[1, 0, 5, 2], [2, 0.1, 9, 1], [3, 0.2, 0, 0], [4, 0.5, 3, 7], [5, 0.6, 0, 0]];
  const result = summarize(rows, 10);
  assert.deepEqual([result.points, result.frame, result.maxMm, result.onset, result.resolved, result.remains], [9, 2, 7, 0, 0.6, false]);
  assert.ok(Math.abs(result.seconds - 0.2) < 1e-9 && Math.abs(result.totalSeconds - 0.3) < 1e-9);
  assert.equal(summarize(rows.slice(0, 2), 10).remains, true);
  const allowed = summarize(rows, 10, 9);
  assert.deepEqual([allowed.points, allowed.seconds], [9, 0], '許した数でも、実際の数を出す');
  const lost = summarize([[1, 0, 5, 2, false], [2, 0.1, 0, 0, true], [3, 0.2, 0, 0, true]], 10);
  assert.equal(lost.remains, true, '布が離れて分からないコマを、直ったとみなさない');
  assert.equal(summarize([[1, 0, 0, 0, true]], 10).seconds, 0);
});

// 総当たりの答えと比べる。
function random(seed) {
  let value = seed;
  return () => {
    value = (value * 1103515245 + 12345) % 2147483648;
    return value / 2147483648;
  };
}

test('三角形の木は、総当たりと同じ答えを返す', async () => {
  const { Tree } = await workerModule;
  const next = random(7);
  const points = new Float32Array(Array.from({ length: 900 }, () => next()));
  const triangles = Uint32Array.from({ length: 900 }, () => Math.floor(next() * 300));
  const tree = new Tree(triangles, points);
  for (let k = 0; k < points.length; k += 1) points[k] += next() * 0.3;
  tree.moved();
  const single = Array.from({ length: 300 }, (_, i) => new Tree(triangles.slice(i * 3, i * 3 + 3), points));
  let hits = 0;
  for (let k = 0; k < 300; k += 1) {
    const place = [next(), next(), next()].map((value) => value * 2 - 0.5);
    const ray = [next() - 0.5, next() - 0.5, next() - 0.5].map((value) => value * 0.6);
    const expected = single.some((item) => item.hits(...place, ...ray, 0, 1));
    assert.equal(tree.hits(...place, ...ray, 0, 1), expected);
    hits += expected;
    if (expected) assert.equal(tree.hitsOne(tree.found, ...place, ...ray, 0), true);
    const best = Math.min(...single.map((item) => item.nearest(...place, 9)?.[0] ?? Infinity));
    assert.ok(Math.abs(tree.nearest(...place, 9)[0] - best) < 1e-6);
  }
  assert.ok(hits > 20 && hits < 280);
});

test('一枚の三角形までの距離と、表裏', async () => {
  const { Tree } = await workerModule;
  const tree = new Tree(Uint32Array.of(0, 1, 2), new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  assert.deepEqual(tree.nearest(0.2, 0.2, 0.5, 1), [0.5, 0.5]);
  assert.deepEqual(tree.nearest(0.2, 0.2, -0.5, 1), [0.5, -0.5]);
  assert.equal(tree.nearest(0.2, 0.2, 0.5, 0.4), null);
  assert.ok(Math.abs(tree.nearest(-3, -4, 0, 9)[0] - 5) < 1e-6);
});

// 一辺 0.2m の布の板(z=0、表は +z)と、その後ろの点。骨 1 が点、骨 0 が板を動かす。
function scene(type, more = {}) {
  const n = 4;
  const p = [];
  const cloth = [];
  for (let j = 0; j <= n; j += 1) for (let i = 0; i <= n; i += 1) p.push(-0.1 + (0.2 * i) / n, -0.1 + (0.2 * j) / n, 0);
  for (let j = 0; j < n; j += 1) {
    for (let i = 0; i < n; i += 1) {
      const a = j * (n + 1) + i;
      cloth.push(a, a + 1, a + n + 2, a, a + n + 2, a + n + 1);
    }
  }
  const first = p.length / 3;
  p.push(0.01, 0.01, -0.02, 0.03, 0.012, -0.02, 0.012, 0.03, -0.02);
  const count = p.length / 3;
  const joints = new Uint32Array(count * 4);
  const weights = new Float32Array(count * 4);
  for (let i = 0; i < count; i += 1) {
    joints[i * 4] = i >= first ? 1 : 0;
    weights[i * 4] = 1;
  }
  return {
    model: { p: new Float32Array(p), joints, weights }, axis: [0, -1], rest: pose(0),
    checks: [{
      type, points: Uint32Array.of(first, first + 1, first + 2), triangles: Uint32Array.of(first, first + 1, first + 2),
      otherTriangles: Uint32Array.from(cloth), minMm: 0.5, rangeMm: 40, outer: type === 'outside', eyes: [0], pitch: 10, front: 1, ...more,
    }],
  };
}
function pose(z, tilt = 0) {
  const [c, s] = [Math.cos(tilt), Math.sin(tilt)];
  return new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, c, 0, -s, 0, 1, 0, s, 0, c, 0, 0, z]);
}

test('布の外へ出た点の数と深さ', async () => {
  const { Clipping } = await workerModule;
  const clipping = new Clipping(scene('outside'));
  assert.equal(clipping.frame(pose(0))[0].points, 0);
  const [out] = clipping.frame(pose(0.03));
  assert.equal(out.points, 3);
  assert.ok(Math.abs(out.mm - 10) < 0.01, `${out.mm}`);
  assert.equal(clipping.frame(pose(0.0203))[0].points, 0, '0.5mm より浅い');
  assert.equal(clipping.frame(pose(0.2))[0].points, 0, '40mm より遠い');
  assert.deepEqual(clipping.info, [{ total: 3, excluded: 0, near: 3 }]);
  assert.equal(clipping.frame(pose(0.2))[0].near, 0, '布から離れたことが分かる');
});

test('面どうしの交わりと、見えてはいけない部品', async () => {
  const { Clipping } = await workerModule;
  const crossing = new Clipping(scene('cross'));
  assert.equal(crossing.frame(pose(0))[0].points, 0);
  assert.ok(crossing.frame(pose(0.028, 0.9))[0].points > 0);
  const hidden = new Clipping(scene('hidden'));
  assert.equal(hidden.frame(pose(0))[0].points, 0);
  const [seen] = hidden.frame(pose(0.05));
  assert.deepEqual([seen.points, seen.byEye], [3, [3]]);
});

test('立ち姿で当てはまる点だけを除き、その数を出す', async () => {
  const { Clipping } = await workerModule;
  const mixed = scene('outside');
  mixed.model.p[mixed.model.p.length - 1] = 0.01;
  const clipping = new Clipping(mixed);
  assert.deepEqual(clipping.info[0], { total: 3, excluded: 1, near: 2 });
  assert.equal(clipping.frame(pose(0))[0].points, 0);
  assert.equal(clipping.frame(pose(0.03))[0].points, 2);
});

test('調べる物が残らないときは、合格にせず断る', async () => {
  const { Clipping } = await workerModule;
  assert.throws(() => new Clipping({ ...scene('outside'), rest: pose(0.03) }), /残っていません/);
  assert.throws(() => new Clipping({ ...scene('hidden'), rest: pose(0.03) }), /残っていません/);
  const reversed = scene('outside');
  reversed.checks[0].otherTriangles.reverse();
  assert.throws(() => new Clipping(reversed), /外を向いた面/);
  // 裏地(内側を向いた布)は、inside と outer: false で、外へ出た点を数える。
  Object.assign(reversed.checks[0], { type: 'inside', outer: false });
  const lining = new Clipping(reversed);
  assert.equal(lining.frame(pose(0))[0].points, 0);
  assert.equal(lining.frame(pose(0.03))[0].points, 3);
  const clipping = new Clipping(scene('outside'));
  assert.throws(() => clipping.frame(pose(NaN)), /数でない/);
});

test('自分で書いた条件が、黙って動かなかったり外れたりしない', async () => {
  const { readPlan, readCondition, poseAt, sampleFrames } = await planModule;
  const bones = { leftUpperLeg: [-60, 0, 0] };
  assert.throws(() => readCondition({ pose: [{ bones: { leftUperLeg: [1, 0, 0] } }] }), /leftUperLeg/);
  assert.throws(() => readCondition({ directBones: true, pose: [{ bones }] }), /directBones/);
  assert.throws(() => readPlan({ parts: CONFIG.parts, checks: [{ type: 'hidden', part: '脚', eyes: [] }] }), /eyes/);
  const mixed = readPlan({ set: 'standard', groups: ['open'], conditions: [{ name: '自分' }] }).conditions(1);
  assert.deepEqual([...new Set(mixed.map((item) => item.group))], ['open', 'custom']);
  const kick = readCondition({ pose: [{ t: 0 }, { t: 0.5, bones }, { t: 0.51, ease: 'step' }, { t: 1.5 }] });
  assert.deepEqual(poseAt(kick, 1).bones.leftUpperLeg, [0, 0, 0], '書いていない時刻では立ち姿に戻る');
  const frames = sampleFrames(kick, { everyFrameSeconds: 0.1, every: 0.1, tail: 0.5 });
  for (let i = 1; i <= 90; i += 1) assert.ok(frames.includes(i), `${i}コマ目を調べる`);
  const [grouped] = readPlan({ conditions: [{ group: 'pose', pose: [{ t: 0 }, { t: 1.5, bones }] }] }).conditions(1);
  assert.ok(sampleFrames(grouped, { everyFrameSeconds: 0.1, every: 0.1, tail: 0.5 }).includes(50), 'group を付けても毎コマ調べる');
});
