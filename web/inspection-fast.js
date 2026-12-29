// 高速検査の結果キャッシュと計測。保持するのは CPU 側の検査結果だけで、GPU の資源は持たない。
const MB = 1024 * 1024;
const LIMITS = { entries: 128, bytes: 96 * MB, entry: 24 * MB, latest: 256, depth: 8, array: 4096 };
const A_ONLY = ['layers', 'measure', 'occlusion', 'mesh', 'vrmRules', 'vrmSprings', 'vrmClip'];
// 描画のたびにレンダラーが書き換える値は除く。光源そのものはシーン側で照合する。
const SKIPPED = ['_listeners', 'userData', 'uniformsNeedUpdate'];
// sunLights と sunLightShadows は three r187 の値。独自の uniform を巻き込まないよう完全一致にする。
const LIGHT_UNIFORM = /^(ambientLightColor|lightProbe|ltc_[12]|sunLights|sunLightShadows|(directional|spot|point|hemisphere|rectArea)(Light|Shadow)\w*)$/;
const DOUBLE_SIDE = 2;

const entries = new Map();
const latest = new Map();
const ids = new WeakMap();
const generations = new WeakMap();
let nextId = 0;
let bytes = 0;

class Unsafe extends Error {}

const unsafe = (reason) => {
  throw new Unsafe(reason);
};

function idOf(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' && typeof value !== 'function') return `${typeof value}:${String(value)}`;
  if (!ids.has(value)) ids.set(value, ++nextId);
  return ids.get(value);
}

function drop(key) {
  bytes -= entries.get(key)?.size ?? 0;
  entries.delete(key);
}

export function clearFastCache() {
  const freed = bytes;
  entries.clear();
  latest.clear();
  bytes = 0;
  return freed;
}

function store(ticket, value, size) {
  if (size > LIMITS.entry) return false;
  drop(ticket.key);
  entries.set(ticket.key, { value, size });
  bytes += size;
  while (entries.size > LIMITS.entries || bytes > LIMITS.bytes) drop(entries.keys().next().value);
  latest.delete(ticket.spec);
  latest.set(ticket.spec, ticket.key);
  if (latest.size > LIMITS.latest) latest.delete(latest.keys().next().value);
  return true;
}

function describeTexture(texture, allowTarget = false) {
  if (texture.isVideoTexture || (texture.isRenderTargetTexture && !allowTarget)) unsafe('state');
  const { source } = texture;
  return [
    idOf(texture), texture.version, idOf(source), idOf(source?.data), source?.version, source?.dataReady,
    texture.mapping, texture.channel, texture.wrapS, texture.wrapT, texture.magFilter, texture.minFilter,
    texture.anisotropy, texture.format, texture.internalFormat, texture.type, texture.colorSpace,
    texture.flipY, texture.generateMipmaps, texture.premultiplyAlpha, texture.unpackAlignment,
    texture.matrixAutoUpdate
      ? [texture.offset, texture.repeat, texture.center, texture.rotation].map((value) => describe(value))
      : describe(texture.matrix),
  ];
}

// 材質などの値を比較用に展開する。中身を確かめられない値があれば再利用を諦める。
function describe(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return ['id', idOf(value)];
  if (value.isTexture) return describeTexture(value);
  if (value.isObject3D) return ['id', idOf(value)];
  if (depth > LIMITS.depth || value instanceof Map || value instanceof Set) unsafe('state');
  if (typeof value.toArray === 'function') return value.toArray();
  if (ArrayBuffer.isView(value) || Array.isArray(value)) {
    if (value.length > LIMITS.array) unsafe('state');
    return Array.from(value, (item) => describe(item, depth + 1));
  }
  return Object.keys(value)
    .filter((key) => !SKIPPED.includes(key) && !LIGHT_UNIFORM.test(key))
    .map((key) => [key, describe(value[key], depth + 1)]);
}

// 両面の透過材質は描画のたびにレンダラーが version を進めるため、その場合だけ除く。内容は個別に照合する。
const isVersionChurned = (material) => material.side === DOUBLE_SIDE
  && ((material.transparent && material.forceSinglePass === false) || material.transmission > 0);

function describeMaterial(material) {
  const userData = Object.entries(material.userData ?? {}).map(([key, value]) => [key, idOf(value)]);
  const skipVersion = isVersionChurned(material);
  const values = describe(material).filter(([key]) => !(skipVersion && key === 'version'));
  return [userData, values];
}

function describeAttribute(attribute) {
  if (!attribute) return null;
  const data = attribute.data ?? attribute;
  return [
    idOf(attribute), idOf(data), idOf(data.array), data.version,
    attribute.count, attribute.itemSize, attribute.normalized, attribute.offset,
  ];
}

function describeGeometry(geometry) {
  const each = (attributes, read) => Object.entries(attributes ?? {}).map(([name, item]) => [name, read(item)]);
  return [
    each(geometry.attributes, describeAttribute),
    each(geometry.morphAttributes, (list) => list.map(describeAttribute)),
    describeAttribute(geometry.index), describe(geometry.drawRange), describe(geometry.groups),
    geometry.morphTargetsRelative,
  ];
}

function transform(node) {
  const local = node.matrixAutoUpdate === false
    ? node.matrix.toArray()
    : [node.position.toArray(), node.quaternion.toArray(), node.scale.toArray()];
  return node.matrixWorldAutoUpdate === false ? [local, node.matrixWorld.toArray()] : [local];
}

const describeSkeleton = (skeleton) => [
  skeleton.bones.map((bone) => [idOf(bone), idOf(bone.parent), bone.name, transform(bone)]),
  skeleton.boneInverses.map((matrix) => matrix.toArray()),
];

function describeNode(node, seen, rig) {
  const once = (value, read) => {
    if (!value) return null;
    if (seen.has(value)) return idOf(value);
    seen.add(value);
    return [idOf(value), read(value)];
  };
  const materials = (value) => [value].flat().map((material) => once(material, describeMaterial));
  // MToon 用の照明の位置と向きは、撮影のたびに視点から決め直すため照合しない。
  const steered = node === rig && node.matrixAutoUpdate !== false;
  const out = [
    idOf(node), idOf(node.parent), node.name, node.type, node.visible, node.layers?.mask, node.renderOrder,
    node.castShadow, node.receiveShadow, node.frustumCulled, steered ? node.scale.toArray() : transform(node),
    describe(node.morphTargetInfluences), once(node.geometry, describeGeometry),
    materials(node.material), materials(node.userData?.original), once(node.skeleton, describeSkeleton),
    describe(node.bindMatrix), node.bindMode, describeAttribute(node.instanceMatrix), node.count,
  ];
  if (node.isLight) {
    const { shadow } = node;
    out.push(
      describe(node.color), describe(node.groundColor), node.intensity, node.distance, node.angle, node.penumbra,
      node.decay, node.width, node.height, idOf(node.target), node.target && transform(node.target),
      shadow && [shadow.bias, shadow.normalBias, shadow.radius, describe(shadow.mapSize)],
      describe(node.sh),
    );
  }
  if (node.isScene) {
    const environment = node.environment && describeTexture(node.environment, true);
    out.push(
      environment, node.environmentIntensity, describe(node.environmentRotation), describe(node.background),
      node.backgroundIntensity, describe(node.fog), once(node.overrideMaterial, describeMaterial),
    );
  }
  return out;
}

// コンテキストを失った描画環境の結果は、復旧後も使わない。
function generationOf(renderer) {
  if (!generations.has(renderer)) {
    generations.set(renderer, 0);
    renderer.domElement?.addEventListener('webglcontextlost', () => {
      generations.set(renderer, generations.get(renderer) + 1);
      clearFastCache();
    });
  }
  return generations.get(renderer);
}

function describeRenderer(panel) {
  const renderer = [panel.renderer, ...Object.values(panel)]
    .find((value) => typeof value?.getContext === 'function' && value.capabilities);
  if (!renderer) unsafe('renderer');
  const context = renderer.getContext();
  if (!context || context.isContextLost?.()) unsafe('renderer');
  return [
    idOf(renderer), idOf(context), generationOf(renderer), renderer.outputColorSpace, renderer.toneMapping, renderer.toneMappingExposure,
    renderer.sortObjects, renderer.localClippingEnabled, describe(renderer.clippingPlanes),
    renderer.shadowMap?.enabled, renderer.shadowMap?.type, renderer.getPixelRatio?.(),
    renderer.capabilities.precision, renderer.capabilities.maxTextureSize, renderer.capabilities.maxSamples,
  ];
}

// 使用するモデルの内容・姿勢・材質・光源・描画環境を文字列にする。確認できない状態では例外を投げる。
export function readState(step, sources, digests) {
  const used = A_ONLY.includes(step.kind) ? sources.slice(0, 1) : sources;
  return JSON.stringify(used.map(({ panel, id, name, ready }, index) => {
    if (!ready) return [Boolean(panel?.root), Boolean(panel?.missing), Boolean(panel?.reference)];
    if (typeof digests[index] !== 'string' || !digests[index]) unsafe('digest');
    let top = panel.root;
    while (top.parent) top = top.parent;
    const seen = new Set();
    const nodes = [];
    // 検査画像に写らない補助表示は、行列の更新だけで頂点の version が進むため除く。
    const visit = (node) => {
      if (node === panel.helper) return;
      nodes.push(describeNode(node, seen, panel.toonRig));
      node.children.forEach(visit);
    };
    visit(top);
    return [id, name, digests[index], idOf(panel.root), idOf(panel.token), describeRenderer(panel), nodes];
  }));
}

async function hashText(text) {
  if (!globalThis.crypto?.subtle) unsafe('hash');
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// 診断用。利用者が有効にしたときだけ、食い違った項目の場所と短い値を出力する。
const isDebug = () => globalThis.__prismFastDebug === true;

function findChanges(before, after, path = '', out = []) {
  if (before === after || out.length >= 8) return out;
  if (!Array.isArray(before) || !Array.isArray(after)) {
    const short = (value) => (JSON.stringify(value) ?? 'なし').slice(0, 80);
    out.push({ path, before: short(before), after: short(after) });
  } else if (before.length === 2 && after.length === 2 && typeof before[0] === 'string' && before[0] === after[0]) {
    findChanges(before[1], after[1], `${path}.${before[0]}`, out);
  } else {
    for (let i = 0; i < Math.max(before.length, after.length); i += 1) {
      findChanges(before[i], after[i], `${path}[${i}]`, out);
    }
  }
  return out;
}

function explain(phase, before, after) {
  if (!isDebug() || before === null) return;
  console.debug('[prism-fast]', phase, JSON.stringify(findChanges(JSON.parse(before), JSON.parse(after))));
}

// 1 回の高速検査を計測し、手順ごとにキャッシュの照合と保存を行う。
export function createMonitor({ bypass = false } = {}) {
  const started = performance.now();
  const times = {};
  const reasons = {};
  const steps = [];
  let unstored = 0;

  const record = (name, ms) => {
    const item = (times[String(name)] ??= { count: 0, ms: 0 });
    item.count += 1;
    item.ms += Number.isFinite(ms) ? ms : 0;
  };

  function find(ticket, state) {
    const found = entries.get(ticket.key);
    if (found) {
      // ハッシュ計算を待つ間に状態が変わっていれば使わない。
      const current = ticket.read();
      if (current !== state) {
        explain('照合中', state, current);
        return 'changed';
      }
      entries.delete(ticket.key);
      entries.set(ticket.key, found);
      ticket.hit = found.value;
      return null;
    }
    const previous = latest.get(ticket.spec);
    if (!previous) return 'new';
    if (previous === ticket.key) return 'evicted';
    drop(previous);
    return 'changed';
  }

  async function begin(step, referenceSha256, read) {
    const ticket = { started: performance.now(), read, spec: null, state: null, key: null, hit: null, reason: null };
    try {
      const { reference, ...rest } = step;
      if (reference && !referenceSha256) unsafe('hash');
      ticket.spec = JSON.stringify([rest, referenceSha256]);
      const state = read();
      ticket.key = await hashText(`${ticket.spec}\n${state}`);
      if (isDebug()) ticket.state = state;
      ticket.reason = bypass ? 'bypass' : find(ticket, state);
    } catch (error) {
      ticket.key = null;
      ticket.hit = null;
      ticket.reason = error instanceof Unsafe ? error.message : 'state';
    }
    return ticket;
  }

  // 検査の前後で状態が同じだった結果だけを保存する。呼び出し側で元データの照合を終えてから呼ぶ。
  async function keep(ticket, entry, size) {
    if (!ticket.key) return false;
    try {
      const state = ticket.read();
      if ((await hashText(`${ticket.spec}\n${state}`)) !== ticket.key) {
        explain('検査後', ticket.state, state);
        return false;
      }
      return store(ticket, entry, size);
    } catch {
      return false;
    }
  }

  async function end(ticket, entry, size) {
    const cached = Boolean(ticket.hit);
    if (!cached) {
      reasons[ticket.reason] = (reasons[ticket.reason] ?? 0) + 1;
      if (!(await keep(ticket, entry, size))) unstored += 1;
    }
    steps.push({
      cached,
      ms: Math.round(performance.now() - ticket.started),
      ...(!cached && { reason: ticket.reason }),
    });
  }

  function summary() {
    const hits = steps.filter((step) => step.cached).length;
    const rounded = Object.entries(times).map(([name, { count, ms }]) => [name, { count, ms: Math.round(ms * 10) / 10 }]);
    return {
      fast: true,
      totalMs: Math.round(performance.now() - started),
      times: Object.fromEntries(rounded),
      cache: {
        bytes,
        limitBytes: LIMITS.bytes,
        entries: entries.size,
        hits,
        misses: steps.length - hits,
        hitRate: steps.length ? hits / steps.length : 0,
        unstored,
        reasons: { ...reasons },
      },
      steps: [...steps],
    };
  }

  return { record, begin, end, summary };
}
