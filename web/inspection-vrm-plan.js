// VRMの揺れ・突き抜けの検査で使う設定を読み、試す条件の並びを作る。画面や three.js に頼らない。
// 部品の名前や角度は、すべて設定(JSON)で受け取る。

export const LIMITS = { conditions: 200, parts: 60, checks: 40, selectors: 60, seconds: 30, layout: 5000 };

// 戻ったとみなす近さ(mm と、束の長さに対する割合)、戻るまでの秒数、止まったとみなす動き、立ち姿から離れてよい割合。
const DEFAULT_SPRING = { returnMm: 30, returnRatio: 0.1, returnSeconds: 2, movingMm: 5, restRatio: 0.5 };
const DEFAULT_SAMPLE = { everyFrameSeconds: 0.1, every: 0.1, tail: 0.5 };
export const EYES = [0, 50, 90, 130, 180, 230, 270, 310];
export const GROUPS = {
  open: '開いた直後', arms: '腕を下ろす', place: '1コマで置き場所や向きを変える', walk: '歩かせる・運ぶ',
  quick: '急に動く・回る', pose: '座る・お辞儀', scale: '大きさを変える', custom: '設定で足した条件',
};

// 人型の骨の名前。つづりの違いで、骨が動かないまま合格になるのを防ぐ。
const BONE = /^(?:hips|spine|chest|upperChest|neck|head|jaw|(?:left|right)(?:Eye|UpperLeg|LowerLeg|Foot|Toes|Shoulder|UpperArm|LowerArm|Hand|Thumb(?:Metacarpal|Proximal|Distal)|(?:Index|Middle|Ring|Little)(?:Proximal|Intermediate|Distal)))$/;

const fail = (message) => { throw new Error(`VRM の検査の設定: ${message}`); };
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function only(value, keys, name) {
  if (!isObject(value)) fail(`${name} はオブジェクトで書いてください。`);
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) fail(`${name} に知らない項目「${unknown.slice(0, 60)}」があります。使えるのは ${keys.join('・')} です。`);
  return value;
}
function number(value, min, max, name) {
  if (typeof value !== 'number' || !(value >= min && value <= max)) fail(`${name} は ${min}〜${max} の数で書いてください。`);
  return value;
}
function vector(value, name, limit = 1000) {
  if (!Array.isArray(value) || value.length !== 3) fail(`${name} は数 3 つの配列で書いてください。`);
  return value.map((item) => number(item, -limit, limit, name));
}
function text(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) fail(`${name} は 1〜200 文字で書いてください。`);
  return value.trim();
}
const flag = (value, name) => (typeof value === 'boolean' ? value : fail(`${name} は true か false で書いてください。`));
const list = (value, name, max) => (Array.isArray(value) && value.length <= max ? value : fail(`${name} は ${max} 個までの配列で書いてください。`));
const names = (value, name) => (Array.isArray(value) ? list(value, name, 500) : [value]).map((item) => text(item, name));
const given = (value, fallback, read) => (value === undefined ? fallback : read(value));

/* ---------- 部品と調べ方 ---------- */

const SELECTOR = ['mesh', 'primitive', 'material', 'part', 'vertices', 'bones', 'minWeight', 'box', 'except'];

function readSelector(raw, name, layout) {
  only(raw, SELECTOR, name);
  const out = {};
  for (const key of ['mesh', 'material', 'part', 'bones']) if (raw[key] !== undefined) out[key] = names(raw[key], `${name}.${key}`);
  if (out.part && !layout) fail(`${name}.part を使うには、区分け表 layout が要ります。`);
  if (raw.primitive !== undefined) out.primitive = number(raw.primitive, 0, 10000, `${name}.primitive`);
  if (raw.minWeight !== undefined) out.minWeight = number(raw.minWeight, 0, 1, `${name}.minWeight`);
  if (raw.vertices !== undefined) {
    if (!Array.isArray(raw.vertices) || raw.vertices.length !== 2) fail(`${name}.vertices は [始まりの番号, 点の数] で書いてください。`);
    out.vertices = raw.vertices.map((item) => number(item, 0, 1e8, `${name}.vertices`));
  }
  if (raw.box !== undefined) {
    const corner = (value) => {
      if (!Array.isArray(value) || value.length !== 3) fail(`${name}.box は [[x,y,z],[x,y,z]] で書いてください。限りを付けない所は null にします。`);
      return value.map((item) => (item === null ? null : number(item, -1000, 1000, `${name}.box`)));
    };
    if (!Array.isArray(raw.box) || raw.box.length !== 2) corner(null);
    out.box = raw.box.map(corner);
  }
  if (raw.except !== undefined) out.except = readSelectors(raw.except, `${name}.except`, layout);
  if (!Object.keys(out).length) fail(`${name} が空です。`);
  return out;
}

function readSelectors(raw, name, layout) {
  const items = list(Array.isArray(raw) ? raw : [raw], name, LIMITS.selectors);
  if (!items.length) fail(`${name} が空です。`);
  return items.map((item, i) => readSelector(typeof item === 'string' ? { mesh: item } : item, `${name}[${i}]`, layout));
}

function readLayout(raw) {
  return list(raw, 'layout', LIMITS.layout).map((row, i) => {
    const valid = Array.isArray(row) && row.length === 5 && typeof row[0] === 'string' && typeof row[2] === 'string'
      && [row[1], row[3], row[4]].every((item) => Number.isInteger(item) && item >= 0);
    return valid ? row : fail(`layout[${i}] は [形の名前, 材質ごとの番号, 部品名, 始まりの点, 点の数] で書いてください。`);
  });
}

const CHECKS = {
  outside: ['part', 'cloth'], inside: ['part', 'cloth'], cross: ['part', 'other'], hidden: ['part'],
};
const CHECK_KEYS = ['name', 'type', 'part', 'cloth', 'other', 'behind', 'minMm', 'rangeMm', 'outer', 'eyes', 'pitch', 'allow'];

function readCheck(raw, index, parts) {
  const name = `checks[${index}]`;
  only(raw, CHECK_KEYS, name);
  if (!Object.hasOwn(CHECKS, raw.type)) fail(`${name}.type は ${Object.keys(CHECKS).join(' / ')} から選んでください。`);
  const out = { type: raw.type, name: given(raw.name, `${raw.type} ${index + 1}`, (value) => text(value, `${name}.name`)) };
  const part = (key) => {
    const value = text(raw[key] ?? '', `${name}.${key}`);
    return Object.hasOwn(parts, value) ? value : fail(`${name}.${key} の「${value}」が parts にありません。`);
  };
  for (const key of CHECKS[raw.type]) out[key] = part(key);
  if (raw.type === 'hidden' && raw.behind !== undefined) out.behind = part('behind');
  out.minMm = given(raw.minMm, 0.5, (value) => number(value, 0, 1000, `${name}.minMm`));
  out.rangeMm = given(raw.rangeMm, 40, (value) => number(value, 1, 1000, `${name}.rangeMm`));
  out.outer = given(raw.outer, raw.type === 'outside' || raw.type === 'inside', (value) => flag(value, `${name}.outer`));
  if (raw.type === 'hidden') {
    out.eyes = given(raw.eyes, EYES, (value) => list(value, `${name}.eyes`, 72).map((item) => number(item, -360, 360, `${name}.eyes`)));
    if (!out.eyes.length) fail(`${name}.eyes が空です。`);
    // 目は、水平より下には置かない。下からのぞく向きは、この検査では扱わない。
    out.pitch = given(raw.pitch, 10, (value) => number(value, 0, 89, `${name}.pitch`));
  }
  const allow = only(raw.allow ?? {}, ['points', 'seconds'], `${name}.allow`);
  out.allow = {
    points: given(allow.points, 0, (value) => number(value, 0, 1e7, `${name}.allow.points`)),
    seconds: given(allow.seconds, 0, (value) => number(value, 0, 60, `${name}.allow.seconds`)),
  };
  return out;
}

/* ---------- 条件 ---------- */

const CONDITION_KEYS = ['name', 'group', 'fps', 'pre', 'scale', 'updateMatrix', 'extended', 'directBones', 'pose', 'root', 'settle'];

function readKeys(raw, name, kind) {
  if (raw === undefined) return [];
  let last = -1;
  return list(raw, name, 2000).map((key, i) => {
    const label = `${name}[${i}]`;
    only(key, kind === 'pose' ? ['t', 'bones', 'hips', 'ease'] : ['t', 'move', 'turn', 'ease'], label);
    const out = { t: number(key.t ?? 0, 0, LIMITS.seconds, `${label}.t`), ease: key.ease ?? (kind === 'pose' ? 'smooth' : 'linear') };
    if (out.t <= last) fail(`${label}.t は、前の時刻より後にしてください。`);
    last = out.t;
    if (!['smooth', 'linear', 'step'].includes(out.ease)) fail(`${label}.ease は smooth / linear / step から選んでください。`);
    if (kind === 'pose') {
      out.bones = {};
      if (key.bones !== undefined && !isObject(key.bones)) fail(`${label}.bones はオブジェクトで書いてください。`);
      for (const [bone, value] of Object.entries(key.bones ?? {})) {
        if (!BONE.test(bone)) fail(`${label}.bones の「${bone.slice(0, 60)}」は、人型の骨の名前ではありません。`);
        out.bones[bone] = vector(value, `${label}.bones.${bone}`, 360);
      }
      out.hips = given(key.hips, [0, 0, 0], (value) => vector(value, `${label}.hips`, 10));
    } else {
      out.move = given(key.move, [0, 0, 0], (value) => vector(value, `${label}.move`, 1000));
      out.turn = given(key.turn, 0, (value) => number(value, -36000, 36000, `${label}.turn`));
    }
    return out;
  });
}

export function readCondition(raw, index = 0) {
  const name = `conditions[${index}]`;
  only(raw, CONDITION_KEYS, name);
  const pose = readKeys(raw.pose, `${name}.pose`, 'pose');
  const root = readKeys(raw.root, `${name}.root`, 'root');
  if (raw.directBones === true && pose.length) fail(`${name}: directBones: true のときは pose を使えません。`);
  return {
    name: given(raw.name, `条件 ${index + 1}`, (value) => text(value, `${name}.name`)),
    group: Object.hasOwn(GROUPS, raw.group ?? '') ? raw.group : 'custom',
    fps: given(raw.fps, 60, (value) => number(value, 10, 240, `${name}.fps`)),
    pre: given(raw.pre, 0, (value) => number(value, 0, LIMITS.seconds, `${name}.pre`)),
    scale: given(raw.scale, 1, (value) => number(value, 0.05, 20, `${name}.scale`)),
    updateMatrix: given(raw.updateMatrix, false, (value) => flag(value, `${name}.updateMatrix`)),
    extended: given(raw.extended, true, (value) => flag(value, `${name}.extended`)),
    directBones: given(raw.directBones, false, (value) => flag(value, `${name}.directBones`)),
    settle: given(raw.settle, 3, (value) => number(value, 0.1, LIMITS.seconds, `${name}.settle`)),
    pose, root, own: true,
    motionEnd: Math.max(0, pose.at(-1)?.t ?? 0, root.at(-1)?.t ?? 0),
  };
}

/** 決まった条件。寸法は m、角度は度。人型の骨の名前だけを使うので、どのモデルでも試せる。 */
export function standardConditions({ armDeg = 75, scales = [0.7, 0.8, 1.3, 2], hipsHeight = 0.9, set = 'standard' } = {}) {
  const arms = { leftUpperArm: [0, 0, -armDeg], rightUpperArm: [0, 0, armDeg] };
  const down = [{ t: 0, bones: arms }];
  const a = armDeg;
  const out = [];
  const add = (group, name, condition) => out.push({ group, name, ...condition });
  const jump = (move, turn = 0) => [{ t: 0, move, turn }];
  const run = (velocity, seconds) => [{ t: 0 }, { t: seconds, move: velocity.map((value) => value * seconds) }];

  for (const fps of [60, 30, 120]) add('open', `開くだけ ${fps}コマ/秒`, { fps, settle: 4 });
  add('open', '開くだけ 30コマ/秒(骨を直接)', { fps: 30, directBones: true, settle: 4 });
  add('open', '開くだけ 60コマ/秒(板を知らないアプリ)', { extended: false, settle: 4 });
  for (const fps of [60, 30, 120]) add('arms', `腕${a}度をすぐ ${fps}コマ/秒`, { fps, pose: down, settle: 4 });
  add('arms', `腕${a}度を1秒で 60コマ/秒`, { pose: [{ t: 0, ease: 'linear' }, { t: 1, bones: arms, ease: 'linear' }] });
  add('arms', `腕${a}度をすぐ 30コマ/秒(板を知らないアプリ)`, { fps: 30, extended: false, pose: down, settle: 4 });

  const far = jump([1.5, 0, -2], 180);
  add('place', '開いてすぐ置き直し 60コマ/秒', { root: far });
  add('place', `開いてすぐ置き直し・腕${a}度 30コマ/秒`, { fps: 30, root: far, pose: down });
  add('place', '開いてすぐ置き直し(行列を更新) 60コマ/秒', { root: far, updateMatrix: true });
  for (const fps of [60, 30]) add('place', `途中で置き直し・腕${a}度 ${fps}コマ/秒`, { fps, pre: 2, root: far, pose: down });
  add('place', `その場で180度・腕${a}度 60コマ/秒`, { root: jump([0, 0, 0], 180), pose: down });
  add('place', `途中で180度・腕${a}度 30コマ/秒`, { fps: 30, pre: 1, root: jump([0, 0, 0], 180), pose: down });
  add('place', `途中で横へ1m・腕${a}度 60コマ/秒`, { pre: 1, root: jump([1, 0, 0]), pose: down });
  add('place', `途中で前へ1m・腕${a}度 30コマ/秒`, { fps: 30, pre: 1, root: jump([0, 0, 1]), pose: down });
  if (set === 'full') {
    const places = [
      ...[0.2, 0.35, 0.5, 0.75, 1, 1.5, 2, 4].map((d) => [`横${d}m`, [d, 0, 0], 0]),
      ...[0.35, 0.75, 1.5].map((d) => [`前${d}m`, [0, 0, d], 0]),
      ...[0.35, 1].map((d) => [`後ろ${d}m`, [0, 0, -d], 0]),
      ...[30, 45, 60, 90, 120, 135, 150, 180].map((d) => [`${d}度`, [0, 0, 0], d]),
    ];
    for (const [label, move, degrees] of places) {
      add('place', `途中で${label}・腕${a}度 60コマ/秒`, { pre: 1, root: jump(move, degrees), pose: down });
      add('place', `途中で${label}・腕${a}度 30コマ/秒`, { fps: 30, pre: 1, root: jump(move, degrees), pose: down });
      add('place', `開いてすぐ${label} 60コマ/秒`, { root: jump(move, degrees) });
    }
  }

  add('walk', `前へ秒速1.5m・腕${a}度 60コマ/秒`, { root: run([0, 0, 1.5], 3), pose: down });
  add('walk', `前へ秒速4m・腕${a}度 30コマ/秒`, { fps: 30, root: run([0, 0, 4], 3), pose: down });
  add('walk', `横へ秒速2m・腕${a}度 60コマ/秒`, { root: run([2, 0, 0], 3), pose: down });
  add('walk', `後ろへ秒速1.5m・腕${a}度 30コマ/秒`, { fps: 30, root: run([0, 0, -1.5], 3), pose: down });
  for (const fps of [60, 30]) add('walk', `歩く動き 110歩/分 ${fps}コマ/秒`, { fps, ...walking(arms, 4) });

  const quick = (seconds, move, turn) => [{ t: 0.2 }, { t: 0.2 + seconds, move, turn }];
  add('quick', `0.3秒で180度・腕${a}度 60コマ/秒`, { root: quick(0.3, [0, 0, 0], 180), pose: down });
  add('quick', `0.2秒で90度・腕${a}度 30コマ/秒`, { fps: 30, root: quick(0.2, [0, 0, 0], 90), pose: down });
  add('quick', `0.2秒で前へ30cm・腕${a}度 30コマ/秒`, { fps: 30, root: quick(0.2, [0, 0, 0.3], 0), pose: down });
  add('quick', `0.2秒で後ろへ30cm・腕${a}度 60コマ/秒`, { root: quick(0.2, [0, 0, -0.3], 0), pose: down });
  add('quick', `0.1秒で横へ30cm・腕${a}度 60コマ/秒`, { root: quick(0.1, [0.3, 0, 0], 0), pose: down });
  add('quick', `1コマで横へ30cm・腕${a}度 60コマ/秒`, { root: quick(1 / 60, [0.3, 0, 0], 0), pose: down });
  add('quick', `1コマで90度・腕${a}度 30コマ/秒`, { fps: 30, root: quick(1 / 30, [0, 0, 0], 90), pose: down });

  const bend = (z) => ({ leftUpperArm: [0, 0, -z], rightUpperArm: [0, 0, z] });
  const bow = { spine: [14, 0, 0], chest: [10, 0, 0], ...bend(a - 5) };
  const seated = {
    leftUpperLeg: [-86, 0, 0], rightUpperLeg: [-86, 0, 0], leftLowerLeg: [86, 0, 0], rightLowerLeg: [86, 0, 0], ...bend(a - 7),
  };
  const drop = [0, -Number((hipsHeight * 0.29).toFixed(3)), 0];
  for (const fps of [60, 30]) {
    add('pose', `お辞儀 ${fps}コマ/秒`, {
      fps, pose: [{ t: 0, bones: arms }, { t: 0.9, bones: bow }, { t: 1.5, bones: bow }, { t: 2.4, bones: arms }],
    });
    add('pose', `座って立つ ${fps}コマ/秒`, {
      fps, pose: [{ t: 0, bones: arms }, { t: 1.1, bones: seated, hips: drop }, { t: 1.6, bones: seated, hips: drop }, { t: 2.7, bones: arms }],
    });
  }
  for (const scale of scales) add('scale', `${scale}倍・腕${a}度 60コマ/秒`, { scale, pose: down, settle: 4 });
  return out;
}

// 歩く動き。1周(2歩)を12こまの形でつなぐ。前へ振る向きは、太ももの x が負。
function walking(arms, seconds) {
  const cycle = 60 / 55;
  const steps = 12;
  const pose = [{ t: 0, bones: arms }];
  for (let i = 1; (i / steps) * cycle <= seconds - 0.4; i += 1) {
    const t = (i / steps) * cycle;
    const strength = Math.min(1, t / 0.6);
    const phase = (i / steps) * 2 * Math.PI;
    const leg = (angle) => [(-22 * Math.sin(angle) + 3) * strength, 0, 0];
    const knee = (angle) => [(6 + 26 * Math.max(0, Math.cos(angle))) * strength, 0, 0];
    const swing = (base, angle) => [base[0], 18 * Math.sin(angle) * strength * Math.sign(base[2]), base[2]];
    pose.push({
      t: Number(t.toFixed(4)), ease: 'linear',
      hips: [0, -0.012 * strength * (1 - Math.cos(phase * 2)) / 2, 0],
      bones: {
        leftUpperLeg: leg(phase), rightUpperLeg: leg(phase + Math.PI),
        leftLowerLeg: knee(phase), rightLowerLeg: knee(phase + Math.PI),
        leftUpperArm: swing(arms.leftUpperArm, phase), rightUpperArm: swing(arms.rightUpperArm, phase),
        spine: [2 * strength, -3 * Math.sin(phase) * strength, 0],
      },
    });
  }
  pose.push({ t: seconds, bones: arms });
  return { pose, root: [{ t: 0 }, { t: seconds, move: [0, 0, 1.2 * seconds] }] };
}

/* ---------- 全体 ---------- */

const PLAN_KEYS = ['parts', 'layout', 'checks', 'conditions', 'set', 'groups', 'scales', 'armDeg', 'spring', 'rules', 'sample', 'workers', 'note'];

export function readPlan(raw = {}, { needsChecks = false } = {}) {
  only(raw, PLAN_KEYS, '設定');
  if (raw.note !== undefined && typeof raw.note !== 'string') fail('note は文字列で書いてください。');
  const layout = raw.layout === undefined ? null : readLayout(raw.layout);
  if (raw.parts !== undefined && !isObject(raw.parts)) fail('parts はオブジェクトで書いてください。');
  const entries = Object.entries(raw.parts ?? {});
  if (entries.length > LIMITS.parts) fail(`parts は ${LIMITS.parts} 個までです。`);
  const parts = Object.fromEntries(entries.map(([name, value]) => [name, readSelectors(value, `parts.${name}`, layout)]));
  const checks = list(raw.checks ?? [], 'checks', LIMITS.checks).map((item, i) => readCheck(item, i, parts));
  if (new Set(checks.map((item) => item.name)).size !== checks.length) fail('checks の name が重なっています。');
  if (needsChecks && !checks.length) fail('突き抜けの検査には、parts(部品)と checks(調べ方)が要ります。');

  const set = raw.set ?? (raw.conditions === undefined ? 'standard' : 'none');
  if (!['standard', 'full', 'none'].includes(set)) fail('set は standard / full / none から選んでください。');
  const extra = list(raw.conditions ?? [], 'conditions', LIMITS.conditions).map((item, i) => readCondition(item, i));
  const groups = given(raw.groups, null, (value) => names(value, 'groups').map((name) => (
    Object.hasOwn(GROUPS, name) ? name : fail(`groups の「${name}」は使えません。使えるのは ${Object.keys(GROUPS).join('・')} です。`))));
  const armDeg = given(raw.armDeg, 75, (value) => number(value, 0, 110, 'armDeg'));
  const scales = given(raw.scales, undefined, (value) => list(value, 'scales', 20).map((item) => number(item, 0.05, 20, 'scales')));
  const spring = only(raw.spring ?? {}, [...Object.keys(DEFAULT_SPRING), 'ignore'], 'spring');
  const sample = only(raw.sample ?? {}, Object.keys(DEFAULT_SAMPLE), 'sample');
  const rules = only(raw.rules ?? {}, ['insideMm', 'poseDeg'], 'rules');
  const plan = {
    layout, parts, checks, rules,
    workers: given(raw.workers, 4, (value) => number(value, 1, 6, 'workers')),
    spring: { ...DEFAULT_SPRING, ignore: given(spring.ignore, [], (value) => names(value, 'spring.ignore')) },
    sample: { ...DEFAULT_SAMPLE },
    conditions(hipsHeight) {
      const base = set === 'none' ? [] : standardConditions({ armDeg, scales, hipsHeight, set }).map((item, i) => ({ ...readCondition(item, i), own: false }));
      // groups は標準の条件だけを絞る。自分で書いた条件は、いつも試す。
      const all = [...base.filter((item) => !groups || groups.includes(item.group)), ...extra];
      if (!all.length) fail('試す条件がありません。');
      if (all.length > LIMITS.conditions) fail(`条件は ${LIMITS.conditions} 個までです。`);
      return all;
    },
  };
  for (const [key, max] of [['returnMm', 1000], ['returnRatio', 1], ['returnSeconds', 30], ['movingMm', 1000], ['restRatio', 2]]) {
    if (spring[key] !== undefined) plan.spring[key] = number(spring[key], 0, max, `spring.${key}`);
  }
  for (const key of Object.keys(DEFAULT_SAMPLE)) if (sample[key] !== undefined) plan.sample[key] = number(sample[key], 0, 10, `sample.${key}`);
  for (const [key, max] of [['insideMm', 1000], ['poseDeg', 180]]) if (rules[key] !== undefined) number(rules[key], 0, max, `rules.${key}`);
  return plan;
}

/* ---------- 動きの途中の値 ---------- */

function between(keys, t) {
  if (!keys.length) return null;
  if (t <= keys[0].t) return [keys[0], keys[0], 0];
  for (let i = 1; i < keys.length; i += 1) {
    if (t > keys[i].t) continue;
    const ratio = (t - keys[i - 1].t) / (keys[i].t - keys[i - 1].t);
    const { ease } = keys[i];
    return [keys[i - 1], keys[i], ease === 'step' ? (ratio >= 1 ? 1 : 0) : ease === 'smooth' ? ratio * ratio * (3 - 2 * ratio) : ratio];
  }
  return [keys.at(-1), keys.at(-1), 0];
}

const mix = (a, b, k) => a.map((value, i) => value + (b[i] - value) * k);

export function poseAt(condition, t) {
  const found = between(condition.pose, t);
  if (!found) return { bones: {}, hips: [0, 0, 0] };
  const [a, b, k] = found;
  const bones = {};
  // この条件で一度でも動かす骨は、書いていない時刻では立ち姿(0度)に戻す。
  for (const name of new Set(condition.pose.flatMap((key) => Object.keys(key.bones)))) {
    bones[name] = mix(a.bones[name] ?? [0, 0, 0], b.bones[name] ?? [0, 0, 0], k);
  }
  return { bones, hips: mix(a.hips, b.hips, k) };
}

export function rootAt(condition, t) {
  const found = between(condition.root, t);
  if (!found) return { move: [0, 0, 0], turn: 0 };
  const [a, b, k] = found;
  return { move: mix(a.move, b.move, k), turn: a.turn + (b.turn - a.turn) * k };
}

/** 面を調べるコマ。始まりと、動き終わった直後はすべてのコマ、ほかは間を空ける。 */
export function sampleFrames(condition, sample) {
  const { fps, motionEnd, settle } = condition;
  const total = Math.round((motionEnd + settle) * fps);
  const step = (seconds) => Math.max(1, Math.round(seconds * fps));
  const frames = new Set([total]);
  // 自分で書いた動きは、どこで急に動くか分からないので、動いている間をすべて調べる。
  if (condition.own) for (let i = 1; i <= Math.min(total, Math.ceil(motionEnd * fps) + 1); i += 1) frames.add(i);
  const dense = Math.max(3, step(sample.everyFrameSeconds));
  const calm = Math.round((motionEnd + 1.2) * fps);
  // 最初の点が急な動きのとき、動き出しもすべて調べる。
  const starts = [0, ...condition.root.slice(1).map((key, i) => (key.t - condition.root[i].t < 0.5 ? condition.root[i].t * fps : 0)), motionEnd * fps];
  for (const start of starts) for (let i = 1; i <= dense; i += 1) frames.add(Math.min(total, Math.round(start) + i));
  for (let i = step(sample.every); i <= Math.min(calm, total); i += step(sample.every)) frames.add(i);
  for (let i = calm; i <= total; i += step(sample.tail)) frames.add(i);
  return [...frames].sort((x, y) => x - y);
}

/** 調べたコマの記録から、続いた秒数と、いちばん悪いコマを求める。
 * rows は [コマ, 秒, 点の数, 深さmm, 布が離れて分からないか] の並び。
 * 突き抜けた後に布が離れて分からなくなったコマは、直ったとみなさず、続いていると数える。 */
export function summarize(rows, fps, allowPoints = 0) {
  const bad = (row) => row[2] > allowPoints;
  let worst = null;
  let longest = 0;
  let total = 0;
  let current = 0;
  let onset = null;
  let resolved = null;
  rows.forEach((row, i) => {
    // 調べたコマは、次に調べるコマまで続いたとみなす。最後のコマは1コマ分とする。
    const span = i + 1 < rows.length ? rows[i + 1][1] - row[1] : 1 / fps;
    if (row[2] && (!worst || row[2] > worst[2] || (row[2] === worst[2] && row[3] > worst[3]))) worst = row;
    if (!bad(row) && !(current && row[4])) {
      if (current) resolved = row[1];
      current = 0;
      return;
    }
    onset ??= row[1];
    current += span;
    total += span;
    longest = Math.max(longest, current);
  });
  const maxMm = rows.reduce((max, row) => Math.max(max, row[3] ?? 0), 0);
  return {
    points: worst?.[2] ?? 0, frame: worst?.[0] ?? null, time: worst?.[1] ?? null, maxMm,
    seconds: longest, totalSeconds: total, onset, resolved: current ? null : resolved, remains: current > 0,
  };
}
