// 一括検査のうち、VRM だけの工程(決まり・揺れの安定・突き抜け)。
// 条件ごとにファイルを読み込み直し、揺れを初期化せずに、読み込んだ直後の状態から進める。
// 初期化してから見ると、開いた瞬間の崩れを見落とすため。絵は描かず、数だけを残す。
import * as T from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { withVRM } from './vrm.js';
import { checkVrm, readGlb, vrmVersion, withoutTextures } from './inspection-vrm-rules.js';
import { GROUPS, poseAt, readPlan, rootAt, sampleFrames, summarize } from './inspection-vrm-plan.js';

const LIBRARY = `three r${T.REVISION} / three-vrm 3.5.5`;
const LEVELS = { pass: '合格', warn: '要確認', fail: '不合格' };
const RADIANS = Math.PI / 180;
const round = (value, digits = 1) => (value === null || value === undefined ? null : Number(value.toFixed(digits)));
const fail = (message) => { throw new Error(message); };
const pause = () => new Promise((resolve) => { setTimeout(resolve, 0); });
const worstOf = (levels) => (levels.includes('fail') ? 'fail' : levels.includes('warn') ? 'warn' : 'pass');

/* ---------- モデル ---------- */

/** 絵を外した GLB を持ち、条件ごとに新しく読み込む。 */
class Source {
  constructor(bytes) {
    this.original = bytes;
    const { json } = readGlb(bytes);
    this.version = vrmVersion(json);
    if (!this.version) fail('VRM の情報がありません。');
    this.bytes = withoutTextures(bytes);
    this.json = readGlb(this.bytes).json;
    // 0.x は正面が -Z。左右と前後の向きを逆にして、同じ動きを試す。
    this.front = this.version === '0.x' ? -1 : 1;
    if ((json.extensionsUsed ?? []).includes('KHR_draco_mesh_compression')) {
      this.draco = new DRACOLoader().setDecoderPath('/node_modules/three/examples/jsm/libs/draco/');
    }
  }

  async load(extended = true) {
    const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
    if (this.draco) loader.setDRACOLoader(this.draco);
    const gltf = await withVRM(loader, { extended }).parseAsync(this.bytes, '');
    const { vrm } = gltf.userData;
    if (!vrm?.humanoid) fail('VRM として読み込めません。「VRMの決まり」の工程で理由を確かめてください。');
    // 画面に出すアプリと同じように、場面の下に置く。行列はここでは更新しない。
    const scene = new T.Scene();
    scene.add(vrm.scene);
    return { gltf, vrm, scene };
  }

  dispose() {
    this.draco?.dispose();
  }
}

// 骨の行列を、モデルの原点から見た形(拡大縮小なし)に直して取り出す。
function readPalette(vrm, slots) {
  const inverse = vrm.scene.matrixWorld.clone().invert();
  const matrix = new T.Matrix4();
  const out = new Float32Array(slots.length * 12);
  slots.forEach(({ object, bind }, i) => {
    matrix.multiplyMatrices(inverse, object.matrixWorld);
    if (bind) matrix.multiply(bind);
    const e = matrix.elements;
    for (let c = 0; c < 4; c += 1) for (let r = 0; r < 3; r += 1) out[i * 12 + c * 3 + r] = e[c * 4 + r];
  });
  return out;
}

function meshesOf(root) {
  const meshes = [];
  root.traverse((object) => { if (object.isMesh) meshes.push(object); });
  return meshes;
}

function slotsOf(root) {
  return meshesOf(root).flatMap((mesh) => (mesh.isSkinnedMesh
    ? mesh.skeleton.bones.map((object, i) => ({ object, bind: mesh.skeleton.boneInverses[i].clone().multiply(mesh.bindMatrix) }))
    : [{ object: mesh, bind: null }]));
}

/** 立ち姿の点・面・骨の割り当てを、1続きの番号に並べる。 */
function readModel(source, { gltf, vrm }) {
  const { json } = source;
  const parts = [];
  const triangles = [];
  let vertices = 0;
  let slot = 0;
  const meshes = meshesOf(vrm.scene);
  for (const mesh of meshes) {
    const link = gltf.parser.associations.get(mesh) ?? {};
    const primitive = json.meshes?.[link.meshes]?.primitives?.[link.primitives ?? 0];
    const { geometry } = mesh;
    const count = geometry.attributes.position.count;
    parts.push({
      mesh, start: vertices, count, slot,
      names: [json.meshes?.[link.meshes]?.name, mesh.name, mesh.parent?.name].filter(Boolean),
      primitive: link.primitives ?? 0, material: json.materials?.[primitive?.material]?.name ?? '',
    });
    slot += mesh.isSkinnedMesh ? mesh.skeleton.bones.length : 1;
    const size = geometry.index?.count ?? count;
    const index = new Uint32Array(size - (size % 3));
    for (let i = 0; i < index.length; i += 1) index[i] = vertices + (geometry.index ? geometry.index.getX(i) : i);
    triangles.push(index);
    vertices += count;
  }
  const model = { p: new Float32Array(vertices * 3), joints: new Uint32Array(vertices * 4), weights: new Float32Array(vertices * 4) };
  const point = new T.Vector3();
  for (const { mesh, start, count, slot: first } of parts) {
    const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
    const morphs = mesh.geometry.morphAttributes.position ?? [];
    const active = (mesh.morphTargetInfluences ?? []).map((value, i) => [morphs[i], value]).filter(([morph, value]) => morph && value);
    for (let i = 0; i < count; i += 1) {
      point.fromBufferAttribute(position, i);
      const at = start + i;
      model.p.set([point.x, point.y, point.z], at * 3);
      for (const [morph, value] of active) {
        for (let c = 0; c < 3; c += 1) model.p[at * 3 + c] += morph.getComponent(i, c) * value;
      }
      if (!mesh.isSkinnedMesh) {
        model.joints[at * 4] = first;
        model.weights[at * 4] = 1;
      } else for (let c = 0; c < 4; c += 1) {
        const weight = skinWeight.getComponent(i, c);
        model.weights[at * 4 + c] = weight;
        model.joints[at * 4 + c] = weight ? first + skinIndex.getComponent(i, c) : 0;
      }
    }
  }
  const all = new Uint32Array(triangles.reduce((sum, item) => sum + item.length, 0));
  let at = 0;
  for (const item of triangles) {
    all.set(item, at);
    at += item.length;
  }
  return { model, parts, triangles: all, vertices };
}

/* ---------- 部品の選び方 ---------- */

const glob = (pattern) => new RegExp(`^${pattern.split('*').map((item) => item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
const matcher = (patterns) => {
  const tests = patterns.map(glob);
  return (name) => tests.some((test) => test.test(name));
};

// 書いた名前のどれかが、何にも当てはまらなければ断る。つづりの違いや、古い区分け表に気づけるようにする。
function requireNames(label, patterns, names) {
  const missing = (patterns ?? []).filter((pattern) => !names.some((name) => glob(pattern).test(name)));
  if (missing.length) fail(`部品「${label}」の設定にある名前が、モデルに見つかりません：${missing.join('、')}`);
}

// 区分け表の行が、開いているモデルの形と合うか。
function layoutPart(row, parts) {
  const part = parts.find((item) => item.names.includes(row[0]) && item.primitive === row[1]);
  if (!part) fail(`区分け表の「${row[2]}」が指す形 ${row[0]} の ${row[1]} 番が、モデルにありません。`);
  if (row[3] + row[4] > part.count) fail(`区分け表の「${row[2]}」が、形 ${row[0]} の点の数を超えています。区分け表が古いかもしれません。`);
}

function selectVertices(label, selectors, { model, parts, vertices }, rest, vrm, layout) {
  const mask = new Uint8Array(vertices);
  for (const selector of selectors) {
    let picked = 0;
    requireNames(label, selector.mesh, parts.flatMap((part) => part.names));
    requireNames(label, selector.material, parts.map((part) => part.material));
    requireNames(label, selector.part, (layout ?? []).map((row) => row[2]));
    const mesh = selector.mesh && matcher(selector.mesh);
    const material = selector.material && matcher(selector.material);
    const area = selector.part && matcher(selector.part);
    if (area) layout.filter((row) => area(row[2])).forEach((row) => layoutPart(row, parts));
    let slots = null;
    if (selector.bones) {
      const wanted = matcher(selector.bones);
      const human = new Set(Object.keys(vrm.humanoid.humanBones).filter(wanted).map((name) => vrm.humanoid.getRawBoneNode(name)));
      const objects = slotsOf(vrm.scene).map(({ object }) => object);
      requireNames(label, selector.bones, [...Object.keys(vrm.humanoid.humanBones), ...objects.map((object) => object.name)]);
      slots = objects.map((object) => human.has(object) || wanted(object.name));
    }
    const skip = selector.except && selectVertices(label, selector.except, { model, parts, vertices }, rest, vrm, layout);
    for (const part of parts) {
      if (mesh && !part.names.some(mesh)) continue;
      if (selector.primitive !== undefined && selector.primitive !== part.primitive) continue;
      if (material && !material(part.material)) continue;
      const ranges = area
        ? layout.filter((row) => part.names.includes(row[0]) && row[1] === part.primitive && area(row[2])).map((row) => [row[3], row[4]])
        : [selector.vertices ?? [0, part.count]];
      for (const [first, count] of ranges) {
        for (let i = first; i < Math.min(first + count, part.count); i += 1) {
          const at = part.start + i;
          if (skip?.[at]) continue;
          if (slots) {
            let weight = 0;
            for (let c = at * 4; c < at * 4 + 4; c += 1) if (slots[model.joints[c]]) weight += model.weights[c];
            if (weight < (selector.minWeight ?? 0.5)) continue;
          }
          if (selector.box) {
            const inside = [0, 1, 2].every((axis) => {
              const value = rest[at * 3 + axis];
              return (selector.box[0][axis] ?? -Infinity) <= value && value <= (selector.box[1][axis] ?? Infinity);
            });
            if (!inside) continue;
          }
          mask[at] = 1;
          picked += 1;
        }
      }
    }
    if (!picked) fail(`部品「${label}」の設定の一部に、当てはまる点がありません：${JSON.stringify(selector).slice(0, 200)}`);
  }
  return mask;
}

/* ---------- 揺れを進める ---------- */

function setPose(vrm, pose, front) {
  const { humanoid } = vrm;
  for (const [name, [x, y, z]] of Object.entries(pose.bones)) {
    const node = humanoid.getNormalizedBoneNode(name);
    node?.quaternion.setFromEuler(new T.Euler(x * RADIANS * front, y * RADIANS, z * RADIANS * front));
  }
  const hips = humanoid.getNormalizedBoneNode('hips');
  if (!hips) return;
  hips.userData.home ??= hips.position.clone();
  hips.position.copy(hips.userData.home).add(new T.Vector3(pose.hips[0] * front, pose.hips[1], pose.hips[2] * front));
}

/**
 * 1つの条件を、読み込んだ直後から最後まで進める。onFrame(コマ, 秒) を毎コマ呼ぶ。
 * コマの番号は、読み込んでからの通し番号。秒は、動きの始まりを0とする。
 */
async function play(source, condition, onStart, onFrame) {
  const instance = await source.load(condition.extended);
  const { vrm, scene } = instance;
  const { fps } = condition;
  if (condition.scale !== 1) vrm.scene.scale.setScalar(condition.scale);
  if (condition.directBones) vrm.humanoid.autoUpdateHumanBones = false;
  onStart?.(instance);
  const place = (t) => {
    if (!condition.root.length) return;
    const { move, turn } = rootAt(condition, t);
    vrm.scene.position.set(move[0] * source.front, move[1], move[2] * source.front);
    vrm.scene.rotation.y = turn * RADIANS;
    if (condition.updateMatrix) vrm.scene.updateMatrixWorld(true);
  };
  // 画面を描くと行列が更新される。絵は要らないので、行列の更新だけを同じ順番で行う。
  const step = (t) => {
    setPose(vrm, poseAt(condition, t), source.front);
    if (t !== null) place(t);
    vrm.update(1 / fps);
    scene.updateMatrixWorld();
  };
  const before = Math.round(condition.pre * fps);
  for (let i = 0; i < before; i += 1) {
    setPose(vrm, poseAt(condition, 0), source.front);
    vrm.update(1 / fps);
    scene.updateMatrixWorld();
  }
  const total = Math.round((condition.motionEnd + condition.settle) * fps);
  for (let i = 1; i <= total; i += 1) {
    const t = (i - 1) / fps;
    step(t);
    onFrame(i, t, before + i);
  }
  return instance;
}

/** 揺れる骨の先端を、束の付け根の親から見た位置で読む。 */
function readJoints(source, { gltf, vrm }) {
  const joints = [...(vrm.springBoneManager?.joints ?? [])];
  const moving = new Set(joints.map((joint) => joint.bone));
  const spring = new Map();
  const extension = source.json.extensions?.VRMC_springBone;
  (extension?.springs ?? []).forEach((item, i) => (item.joints ?? []).forEach(({ node }) => spring.set(node, item.name || `束 ${i}`)));
  return joints.map((joint) => {
    let top = joint.bone;
    let reach = 0;
    const tail = joint.child ? joint.child.position.clone() : joint._initialLocalChildPosition.clone();
    for (let at = joint.bone; moving.has(at); at = at.parent) {
      if (at !== joint.bone) reach += top.position.length();
      top = at;
    }
    return {
      bone: joint.bone, tail, base: top.parent, name: joint.bone.name, reach: reach + tail.length(),
      spring: spring.get(gltf.parser.associations.get(joint.bone)?.nodes) ?? top.name,
    };
  });
}

const POINT = new T.Vector3();
const INVERSE = new T.Matrix4();
function readTails(joints) {
  const out = new Float32Array(joints.length * 3);
  let base = null;
  joints.forEach((joint, i) => {
    if (joint.base !== base) {
      base = joint.base;
      INVERSE.copy(base.matrixWorld).invert();
    }
    POINT.copy(joint.tail).applyMatrix4(joint.bone.matrixWorld).applyMatrix4(INVERSE).toArray(out, i * 3);
  });
  return out;
}
const distanceMm = (a, b, i) => 1000 * Math.hypot(a[i * 3] - b[i * 3], a[i * 3 + 1] - b[i * 3 + 1], a[i * 3 + 2] - b[i * 3 + 2]);

/** 落ち着く先の形。行列を更新して初期化し、ゆっくり同じ姿勢にして、止まるまで待つ。 */
async function settledTails(source, condition) {
  const instance = await source.load(condition.extended);
  const { vrm, scene } = instance;
  vrm.scene.scale.setScalar(condition.scale);
  scene.updateMatrixWorld(true);
  vrm.springBoneManager?.reset();
  const end = poseAt(condition, condition.motionEnd);
  const joints = readJoints(source, instance);
  const { fps } = condition;
  for (let i = 0; i < fps * 6; i += 1) {
    const ratio = Math.min(1, Math.max(0, i / fps - 1));
    setPose(vrm, {
      bones: Object.fromEntries(Object.entries(end.bones).map(([name, value]) => [name, value.map((item) => item * ratio)])),
      hips: end.hips.map((item) => item * ratio),
    }, source.front);
    vrm.update(1 / fps);
    scene.updateMatrixWorld();
  }
  return readTails(joints);
}

/* ---------- 工程 ---------- */

function open(ctx, needsChecks = false) {
  const control = ctx.a.vrm;
  if (!control?.bytes || !control.info.version) fail('VRM のモデルを A に開いてください。');
  return { control, plan: readPlan(ctx.step.config ?? {}, { needsChecks }) };
}

function rendererName(panel) {
  const gl = panel.r.getContext();
  const extension = gl.getExtension('WEBGL_debug_renderer_info');
  return gl.getParameter(extension ? extension.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
}

function record(ctx, verdict, more = {}) {
  const gpu = rendererName(ctx.a);
  ctx.data = { verdict, version: ctx.a.vrm.info.version, gpu, renderer: LIBRARY, ...more };
  ctx.addRow('判定', LEVELS[verdict]);
  return () => {
    ctx.addRow('GPU', gpu);
    ctx.addRow('レンダラー', LIBRARY);
  };
}

export async function runRules(ctx) {
  const { control, plan } = open(ctx);
  const { json, bin } = readGlb(control.bytes);
  const result = checkVrm(json, bin, plan.rules);
  const close = record(ctx, result.verdict, { errors: result.errors, warnings: result.warnings, rules: result.items });
  ctx.addRow('不合格の決まり', result.errors, '件');
  ctx.addRow('要確認の決まり', result.warnings, '件');
  for (const { title, level, message } of result.items) {
    ctx.addRow(title, `${{ ok: '合格', warn: '要確認', error: '不合格' }[level]}：${message}`);
  }
  close();
  ctx.warnings.push(...result.items.filter((item) => item.level !== 'ok').map((item) => `${item.title}：${item.message}`));
}

const hipsHeight = ({ vrm }) => {
  const node = vrm.humanoid.getRawBoneNode('hips');
  return node ? POINT.setFromMatrixPosition(node.matrixWorld).y : 0.9;
};

// モデルに無い骨を動かす条件は、その骨だけ動かない。黙って進めず、知らせる。
function warnMissingBones(ctx, { vrm }, conditions) {
  const used = new Set(conditions.flatMap((item) => item.pose.flatMap((key) => Object.keys(key.bones))));
  const missing = [...used].filter((name) => !vrm.humanoid.getNormalizedBoneNode(name));
  if (missing.length) ctx.warnings.push(`モデルに無いため、動かしていない骨：${missing.join('、')}`);
  // 自分で書いた条件が思ったとおりに動いていないときは、合格にしない。
  return new Set(conditions.filter((item) => item.own && item.pose.some((key) => Object.keys(key.bones).some((name) => missing.includes(name)))).map((item) => item.name));
}

function groupRows(ctx, results) {
  for (const [group, label] of Object.entries(GROUPS)) {
    const own = results.filter((item) => item.group === group);
    if (!own.length) continue;
    const bad = own.filter((item) => item.verdict === 'fail').length;
    const unsure = own.filter((item) => item.verdict === 'warn').length;
    const text = [[bad, '不合格'], [unsure, '要確認'], [own.length - bad - unsure, '合格']].filter(([count]) => count).map(([count, name]) => `${name} ${count}`).join('、');
    ctx.addRow(label, `${text}（${own.length}条件）`);
  }
}

export async function runSprings(ctx) {
  const { control, plan } = open(ctx);
  const source = new Source(control.bytes);
  const began = performance.now();
  try {
    const base = await source.load();
    base.scene.updateMatrixWorld(true);
    const joints = readJoints(source, base);
    if (!joints.length) fail('揺れる骨がありません。');
    const rest = readTails(joints);
    const ignored = plan.spring.ignore.length ? matcher(plan.spring.ignore) : () => false;
    const watched = joints.map((joint, i) => i).filter((i) => !ignored(joints[i].spring) && !ignored(joints[i].name));
    if (!watched.length) fail('spring.ignore で、すべての束が外れています。');
    const limit = joints.map((joint) => Math.max(plan.spring.returnMm, plan.spring.returnRatio * joint.reach * 1000));
    const conditions = plan.conditions(hipsHeight(base));
    const still = warnMissingBones(ctx, base, conditions);
    const settled = new Map();
    const results = [];
    for (const [index, condition] of conditions.entries()) {
      ctx.signal?.throwIfAborted();
      ctx.progress(`揺れ ${index + 1} / ${conditions.length}　${condition.name}`);
      const key = JSON.stringify([condition.fps, condition.scale, condition.extended, poseAt(condition, condition.motionEnd)]);
      if (!settled.has(key)) settled.set(key, await settledTails(source, condition));
      const result = await measureSprings(source, condition, { rest, target: settled.get(key), watched, limit, plan, reach: joints.map((joint) => joint.reach) });
      if (still.has(result.name) && result.verdict === 'pass') result.verdict = 'warn';
      results.push(result);
      await pause();
    }
    const verdict = worstOf(results.map((item) => item.verdict));
    const worst = [...results].sort((x, y) => y.stuckSprings.length - x.stuckSprings.length || y.returnSeconds - x.returnSeconds || y.maxMm - x.maxMm)[0];
    const close = record(ctx, verdict, {
      worst: { condition: worst.name, frame: worst.frame, seconds: worst.time, joint: worst.joint },
      limits: plan.spring, seconds: round((performance.now() - began) / 1000), conditions: results,
    });
    ctx.addRow('試した条件', results.length, '条件');
    ctx.addRow('不合格の条件', results.filter((item) => item.verdict === 'fail').length, '条件');
    groupRows(ctx, results);
    ctx.addRow('いちばん悪い条件', worst.name);
    ctx.addRow('いちばん悪い条件：元の形からの最大のずれ', worst.maxMm, 'mm');
    ctx.addRow('いちばん悪い条件：そのコマ', `${worst.frame}コマ目（動き始めから${worst.time}秒、${worst.joint}）`);
    ctx.addRow('いちばん悪い条件：戻るまで', worst.stuckSprings.length ? '戻らない' : worst.returnSeconds, worst.stuckSprings.length ? '' : '秒');
    const stuck = [...new Set(results.flatMap((item) => item.stuckSprings))];
    ctx.addRow('戻らない束', stuck.length ? stuck.join('、') : 'なし');
    for (const item of results) {
      const back = item.stuckSprings.length ? `戻らない束 ${item.stuckSprings.length}` : `${item.returnSeconds}秒で戻る`;
      ctx.addRow(item.name, `${LEVELS[item.verdict]}：最大 ${item.maxMm}mm（${item.frame}コマ目）、最後 ${item.finalMm}mm、${back}`);
    }
    close();
    ctx.warnings.push('条件ごとに読み込み直し、揺れを初期化せずに数えました。絵は残しません。');
    const far = [...new Set(results.flatMap((item) => item.farSprings))];
    if (far.length) ctx.warnings.push(`作ったときの形から大きく離れて止まる束：${far.join('、')}`);
    if (results.some((item) => item.moving)) ctx.warnings.push(`最後まで揺れが止まらない条件：${results.filter((item) => item.moving).map((item) => item.name).join('、')}`);
  } finally {
    source.dispose();
  }
}

async function measureSprings(source, condition, { rest, target, watched, limit, plan, reach }) {
  const { fps, motionEnd } = condition;
  let joints;
  let tails;
  let maxMm = -1;
  let worst = null;
  const history = [];
  const lastAway = new Map();
  await play(source, condition, (instance) => { joints = readJoints(source, instance); }, (i, t, frame) => {
    tails = readTails(joints);
    history.push(tails);
    if (history.length > Math.ceil(fps / 4)) history.shift();
    for (const j of watched) {
      const away = distanceMm(tails, rest, j);
      if (!(away <= maxMm)) [maxMm, worst] = [away, { frame, time: t, joint: joints[j].name }];
      if (t >= motionEnd && !(distanceMm(tails, target, j) <= limit[j])) lastAway.set(j, t - motionEnd);
    }
  });
  const stuck = watched.filter((j) => !(distanceMm(tails, target, j) <= limit[j]));
  const finals = watched.map((j) => [distanceMm(tails, rest, j), j]).sort((x, y) => y[0] - x[0])[0];
  const shift = Math.max(...watched.map((j) => distanceMm(tails, history[0], j)));
  const returnSeconds = lastAway.size ? Math.max(...lastAway.values()) + 1 / fps : 0;
  const moving = shift > plan.spring.movingMm;
  // 落ち着いた形が、作ったときの形から大きく離れている束。髪などでは正しいこともあるので、要確認にとどめる。
  const far = [...new Set(watched.filter((j) => distanceMm(tails, rest, j) > Math.max(plan.spring.returnMm, plan.spring.restRatio * reach[j] * 1000)).map((j) => joints[j].spring))];
  const bad = stuck.length > 0 || returnSeconds > plan.spring.returnSeconds;
  const bySpring = new Map();
  for (const j of stuck) bySpring.set(joints[j].spring, Math.max(bySpring.get(joints[j].spring) ?? 0, distanceMm(tails, target, j)));
  return {
    name: condition.name, group: condition.group, verdict: bad ? 'fail' : moving || far.length ? 'warn' : 'pass',
    fps, scale: condition.scale, maxMm: round(maxMm), frame: worst.frame, time: round(worst.time, 3), joint: worst.joint,
    finalMm: round(finals[0]), finalJoint: joints[finals[1]].name,
    returnSeconds: round(returnSeconds, 2), stuck: bySpring.size,
    stuckMm: bySpring.size ? round(Math.max(...bySpring.values())) : 0, moving, stuckSprings: [...bySpring.keys()], farSprings: far,
  };
}

/** 計算を分け合う係。空いた係に、次のコマを渡す。 */
class Pool {
  constructor(size, setup, signal) {
    this.signal = signal;
    this.waiting = [];
    this.pending = new Map();
    this.next = 0;
    this.workers = Array.from({ length: size }, () => {
      const worker = new Worker(new URL('./inspection-vrm-worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }) => this.settle(worker, data);
      worker.onerror = (event) => {
        event.preventDefault();
        this.stop(new Error(`突き抜けの計算でエラーが発生しました。${event.message ?? ''}`));
      };
      return worker;
    });
    this.idle = [];
    this.ready = Promise.all(this.workers.map((worker) => this.send(worker, { setup })));
    this.onAbort = () => this.stop(signal.reason);
    signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  send(worker, message, transfer = []) {
    this.next += 1;
    const id = this.next;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ id, ...message }, transfer);
    });
  }

  settle(worker, { id, error, checks }) {
    const task = this.pending.get(id);
    this.pending.delete(id);
    const next = this.waiting.shift();
    if (next) next(worker);
    else this.idle.push(worker);
    if (error) task?.reject(new Error(error));
    else task?.resolve(checks);
  }

  async run(palette) {
    if (this.stopped) throw this.stopped;
    const worker = this.idle.pop() ?? await new Promise((resolve) => { this.waiting.push(resolve); });
    if (this.stopped) throw this.stopped;
    return this.send(worker, { palette }, [palette.buffer]);
  }

  stop(reason) {
    this.stopped ??= reason ?? new Error('検査を中止しました。');
    this.workers.forEach((worker) => worker.terminate());
    this.pending.forEach(({ reject }) => reject(this.stopped));
    this.pending.clear();
    this.waiting.splice(0).forEach((resolve) => resolve(null));
    this.signal?.removeEventListener('abort', this.onAbort);
  }
}

function prepareChecks(source, base, plan) {
  const data = readModel(source, base);
  const slots = slotsOf(base.vrm.scene);
  const palette = readPalette(base.vrm, slots);
  const { p, joints, weights } = data.model;
  const rest = new Float32Array(p.length);
  for (let i = 0; i < data.vertices; i += 1) {
    for (let c = i * 4; c < i * 4 + 4; c += 1) {
      if (!weights[c]) continue;
      const m = joints[c] * 12;
      for (let r = 0; r < 3; r += 1) {
        rest[i * 3 + r] += weights[c] * (palette[m + r] * p[i * 3] + palette[m + 3 + r] * p[i * 3 + 1] + palette[m + 6 + r] * p[i * 3 + 2] + palette[m + 9 + r]);
      }
    }
  }
  const parts = new Map(Object.entries(plan.parts).map(([name, selectors]) => {
    const mask = selectVertices(name, selectors, data, rest, base.vrm, plan.layout);
    const points = Uint32Array.from(mask.keys()).filter((i) => mask[i]);
    const triangles = [];
    for (let i = 0; i < data.triangles.length; i += 3) {
      const face = data.triangles.subarray(i, i + 3);
      if (mask[face[0]] && mask[face[1]] && mask[face[2]]) triangles.push(...face);
    }
    return [name, { mask, points, triangles: Uint32Array.from(triangles) }];
  }));
  const faces = (name) => (parts.get(name).triangles.length ? parts.get(name).triangles : fail(`部品「${name}」に面がありません。`));
  const checks = plan.checks.map((check) => {
    const { points } = parts.get(check.part);
    if (check.type === 'hidden') {
      return { ...check, points, otherTriangles: check.behind ? faces(check.behind) : data.triangles, front: source.front };
    }
    return {
      ...check, points, otherTriangles: faces(check.cloth ?? check.other),
      ...(check.type === 'cross' && { triangles: faces(check.part) }),
    };
  });
  // 同じ部品の組を丸ごと調べる cross があるか。outside の届かない大きな突き抜けを、代わりに見つけられる。
  const within = (inner, outer) => parts.get(inner).points.every((i) => parts.get(outer).mask[i]);
  const crossed = plan.checks.map((check) => Boolean(check.cloth) && plan.checks.some((other) => (
    other.type === 'cross' && within(check.part, other.part) && within(check.cloth, other.other))));
  const hips = base.vrm.humanoid.getRawBoneNode('hips');
  const axis = hips ? POINT.setFromMatrixPosition(hips.matrixWorld) : POINT.set(0, 0, 0);
  return {
    crossed,
    setup: { model: data.model, checks, rest: palette, axis: [axis.x, axis.z] },
    sizes: [...parts].map(([name, item]) => ({ part: name, points: item.points.length, triangles: item.triangles.length / 3 })),
  };
}

export async function runClipping(ctx) {
  const { control, plan } = open(ctx, true);
  const source = new Source(control.bytes);
  const began = performance.now();
  let pool = null;
  try {
    const base = await source.load();
    base.scene.updateMatrixWorld(true);
    const { setup, sizes, crossed } = prepareChecks(source, base, plan);
    const conditions = plan.conditions(hipsHeight(base));
    ctx.progress('突き抜けの計算を準備しています');
    pool = new Pool(plan.workers, setup, ctx.signal);
    // どの係も同じ準備をするので、情報は1つ目だけを使う。
    const info = (await pool.ready)[0].map((item, k) => ({ ...item, crossed: crossed[k] }));
    const still = warnMissingBones(ctx, base, conditions);
    const jobs = [];
    const results = [];
    for (const [index, condition] of conditions.entries()) {
      ctx.signal?.throwIfAborted();
      ctx.progress(`突き抜け ${index + 1} / ${conditions.length}　${condition.name}`);
      const wanted = new Set(sampleFrames(condition, plan.sample));
      const samples = [];
      let slots;
      await play(source, condition, ({ vrm }) => { slots = [vrm, slotsOf(vrm.scene)]; }, (i, t, frame) => {
        if (wanted.has(i)) samples.push([frame, t, readPalette(...slots)]);
      });
      const job = Promise.all(samples.map(([, , palette]) => pool.run(palette))).then((frames) => {
        results[index] = judgeClipping(condition, plan.checks, samples, frames, info);
      });
      job.catch(() => {});
      jobs.push(job);
      // 計算待ちのコマがたまりすぎないよう、2つ前の条件が終わるのを待つ。
      if (jobs.length > 2) await jobs[jobs.length - 3];
      await pause();
    }
    await Promise.all(jobs);
    results.filter((item) => still.has(item.name) && item.verdict === 'pass').forEach((item) => { item.verdict = 'warn'; });
    reportClipping(ctx, plan, results, sizes, began, info);
  } finally {
    pool?.stop();
    source.dispose();
  }
}

function judgeClipping(condition, checks, samples, frames, info) {
  const details = checks.map((check, k) => {
    // 立ち姿で布の近くにあった点の半分以上が布から離れたコマは、突き抜けの有無が分からない。
    const lost = (frame) => Boolean(info[k].near) && frame.near < info[k].near / 2;
    const rows = samples.map(([frame, t], i) => [frame, t, frames[i][k].points, frames[i][k].mm, lost(frames[i][k])]);
    const away = rows.some((row) => row[4]);
    const sum = summarize(rows, condition.fps, check.allow.points);
    const at = sum.frame === null ? null : frames[rows.findIndex((row) => row[0] === sum.frame)][k];
    return {
      check: check.name, verdict: sum.seconds > check.allow.seconds ? 'fail' : away ? 'warn' : 'pass',
      points: sum.points, frame: sum.frame, time: round(sum.time, 3),
      maxMm: check.type === 'hidden' ? null : round(sum.maxMm), seconds: round(sum.seconds, 3), totalSeconds: round(sum.totalSeconds, 3),
      onset: round(sum.onset, 3), resolved: round(sum.resolved, 3), remains: sum.remains, away,
      at: at?.at?.map((value) => round(value, 3)) ?? null,
    };
  });
  return {
    name: condition.name, group: condition.group, verdict: worstOf(details.map((item) => item.verdict)),
    fps: condition.fps, scale: condition.scale, frames: samples.length, checks: details,
  };
}

function reportClipping(ctx, plan, results, sizes, began, info) {
  const unsure = plan.checks.flatMap(({ name }, k) => {
    const { total, excluded, near, crossed } = info[k];
    const reasons = [];
    if (excluded > total / 2) reasons.push(`${name}：立ち姿で当てはまる ${excluded} を除いたため、半分も調べていません。部品の選び方を確かめてください。`);
    else if (excluded > total / 10) ctx.warnings.push(`${name}：立ち姿で当てはまる ${excluded} / ${total} を除いています。`);
    if (near === 0 && !crossed) reasons.push(`${name}：立ち姿で、布から rangeMm より近い点がありません。一度に大きく突き抜けると数えられないため、同じ部品の組で "type": "cross" の調べ方も足してください。`);
    return reasons;
  });
  ctx.warnings.push(...unsure);
  const verdict = worstOf([...results.map((item) => item.verdict), unsure.length ? 'warn' : 'pass']);
  const flat = results.flatMap((item) => item.checks.map((check) => ({ condition: item.name, fps: item.fps, scale: item.scale, ...check })));
  const rank = (list) => [...list].sort((x, y) => (y.verdict === 'fail') - (x.verdict === 'fail') || y.points - x.points || (y.maxMm ?? 0) - (x.maxMm ?? 0))[0];
  const worst = rank(flat);
  const close = record(ctx, verdict, {
    worst: worst.points ? { condition: worst.condition, check: worst.check, frame: worst.frame, seconds: worst.time, points: worst.points, maxMm: worst.maxMm } : null,
    parts: sizes, targets: plan.checks.map((check, k) => ({ check: check.name, ...info[k] })), seconds: round((performance.now() - began) / 1000),
    frames: results.reduce((sum, item) => sum + item.frames, 0),
    conditions: results.map(({ checks, ...item }) => ({ ...item, points: Math.max(...checks.map((check) => check.points)) })),
    details: flat,
  });
  ctx.addRow('試した条件', results.length, '条件');
  ctx.addRow('面を調べたコマ', ctx.data.frames, 'コマ');
  ctx.addRow('不合格の条件', results.filter((item) => item.verdict === 'fail').length, '条件');
  groupRows(ctx, results);
  for (const [k, { name, type }] of plan.checks.entries()) {
    const top = rank(flat.filter((item) => item.check === name));
    const unit = type === 'cross' ? '辺' : '点';
    ctx.addRow(`${name}：調べた数`, `${info[k].total - info[k].excluded}（立ち姿で当てはまる ${info[k].excluded} を除く）`, unit);
    ctx.addRow(`${name}：いちばん悪い数`, top.points, unit);
    if (!top.points) continue;
    ctx.addRow(`${name}：いちばん悪い条件`, top.condition);
    ctx.addRow(`${name}：そのコマ`, `${top.frame}コマ目（動き始めから${top.time}秒）`);
    if (type !== 'hidden') ctx.addRow(`${name}：深さの最大`, Math.max(...flat.filter((item) => item.check === name).map((item) => item.maxMm)), 'mm');
    ctx.addRow(`${name}：続いた秒数`, top.remains ? `${top.seconds}秒（最後まで残る）` : `${top.seconds}秒`);
  }
  for (const item of results) {
    const text = item.checks.map((check) => `${check.check} ${check.points}${check.points && check.maxMm ? `（${check.maxMm}mm）` : ''}`).join('、');
    ctx.addRow(item.name, `${LEVELS[item.verdict]}：${text}`);
  }
  close();
  const away = [...new Set(flat.filter((item) => item.away).map((item) => item.condition))];
  if (away.length) ctx.warnings.push(`布が離れて、突き抜けの有無が分からないコマがある条件：${away.join('、')}`);
  ctx.warnings.push('数だけを残し、絵は残しません。立ち姿ですでに重なっている・見えている点は除いています。');
}
