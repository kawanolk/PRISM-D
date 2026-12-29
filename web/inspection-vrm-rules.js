// VRMの中身を読み、決まりを調べる。画面・three.js・ほかのファイルに頼らないので、単体のテストで動かせる。

const GLB_MAGIC = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;

export const REQUIRED_BONES = [
  'hips', 'spine', 'head',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
  'leftUpperArm', 'leftLowerArm', 'leftHand', 'rightUpperArm', 'rightLowerArm', 'rightHand',
];

// 骨 → 親になる骨。親が無いモデルでは、さらに上の骨を親とみなす。
export const BONE_PARENTS = {
  hips: null, spine: 'hips', chest: 'spine', upperChest: 'chest', neck: 'upperChest', head: 'neck',
  leftEye: 'head', rightEye: 'head', jaw: 'head',
};
for (const side of ['left', 'right']) {
  Object.assign(BONE_PARENTS, {
    [`${side}UpperLeg`]: 'hips', [`${side}LowerLeg`]: `${side}UpperLeg`, [`${side}Foot`]: `${side}LowerLeg`,
    [`${side}Toes`]: `${side}Foot`, [`${side}Shoulder`]: 'upperChest', [`${side}UpperArm`]: `${side}Shoulder`,
    [`${side}LowerArm`]: `${side}UpperArm`, [`${side}Hand`]: `${side}LowerArm`,
    [`${side}ThumbMetacarpal`]: `${side}Hand`, [`${side}ThumbProximal`]: `${side}ThumbMetacarpal`,
    [`${side}ThumbDistal`]: `${side}ThumbProximal`,
  });
  for (const finger of ['Index', 'Middle', 'Ring', 'Little']) {
    BONE_PARENTS[`${side}${finger}Proximal`] = `${side}Hand`;
    BONE_PARENTS[`${side}${finger}Intermediate`] = `${side}${finger}Proximal`;
    BONE_PARENTS[`${side}${finger}Distal`] = `${side}${finger}Intermediate`;
  }
}

export const EXPRESSIONS = {
  happy: '喜び', angry: '怒り', sad: '悲しみ', relaxed: 'おだやか', surprised: '驚き',
  aa: 'あ', ih: 'い', ou: 'う', ee: 'え', oh: 'お',
  blink: 'まばたき', blinkLeft: '左目を閉じる', blinkRight: '右目を閉じる',
  lookUp: '上を見る', lookDown: '下を見る', lookLeft: '左を見る', lookRight: '右を見る', neutral: 'ふつう',
};

// そのまま残っていると、作者名を書き忘れたとみなす言葉。
const PLACEHOLDER = /^(?:未設定|未定|未入力|未記入|仮|仮名|名前|作者|作者名|なし|無し|無名|不明|名無し|author|authors|name|your ?name|test|テスト|sample|example|none|null|undefined|unknown|anonymous|no ?name|todo|tbd|n\/?a|xxx+|[-_?？.…*＊・\s]+)$/i;

const asList = (value) => (Array.isArray(value) ? value : []);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const round = (value, digits = 1) => Number(value.toFixed(digits));

/* ---------- GLB ---------- */

export function readGlb(bytes) {
  const view = new DataView(bytes);
  if (view.byteLength < 20 || view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== 2) {
    throw new Error('GLB 2.0 の形式ではありません。');
  }
  const total = view.getUint32(8, true);
  if (total > view.byteLength) throw new Error('ファイルが途中で切れています。');
  let json = null;
  let bin = null;
  for (let at = 12; at + 8 <= total;) {
    const length = view.getUint32(at, true);
    const kind = view.getUint32(at + 4, true);
    if (at + 8 + length > total) throw new Error('ファイルが途中で切れています。');
    if (kind === JSON_CHUNK && !json) json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, at + 8, length)));
    else if (kind === BIN_CHUNK && !bin) bin = new Uint8Array(bytes, at + 8, length);
    at += 8 + length;
  }
  if (!isObject(json)) throw new Error('モデルの情報を読めません。');
  return { json, bin };
}

export function vrmVersion(json) {
  const extensions = json.extensions ?? {};
  if (extensions.VRMC_vrm) return '1.0';
  return extensions.VRM ? '0.x' : null;
}

// 揺れの計算だけに使う、絵を外した GLB を作る。面・骨・表情・揺れの情報は変えない。
export function withoutTextures(bytes) {
  const { json: source, bin } = readGlb(bytes);
  const json = structuredClone(source);
  const images = new Set(asList(json.images).map((image) => image.bufferView).filter(Number.isInteger));
  json.materials = asList(json.materials).map(({ name, doubleSided }) => ({ ...(name && { name }), ...(doubleSided && { doubleSided }) }));
  if (!json.materials.length) delete json.materials;
  for (const key of ['images', 'textures', 'samplers', 'animations']) delete json[key];
  const v1 = json.extensions?.VRMC_vrm;
  if (v1?.meta) delete v1.meta.thumbnailImage;
  const v0 = json.extensions?.VRM;
  if (v0) {
    if (v0.meta) delete v0.meta.texture;
    v0.materialProperties = asList(v0.materialProperties).map(({ name }) => ({
      name, shader: 'VRM_USE_GLTFSHADER', renderQueue: 2000,
      floatProperties: {}, vectorProperties: {}, textureProperties: {}, keywordMap: {}, tagMap: {},
    }));
  }
  const gone = /^(?:KHR_materials_|KHR_texture_|EXT_texture_|VRMC_materials_|MSFT_texture)/;
  for (const key of ['extensionsUsed', 'extensionsRequired']) {
    if (json[key]) json[key] = json[key].filter((name) => !gone.test(name));
    if (json[key] && !json[key].length) delete json[key];
  }

  const chunks = [];
  let size = 0;
  const views = asList(json.bufferViews);
  const oneBuffer = asList(json.buffers).length === 1 && bin
    && views.every((view) => view.buffer === 0 && !view.extensions);
  if (oneBuffer) {
    views.forEach((view, index) => {
      if (images.has(index)) {
        Object.assign(view, { byteOffset: 0, byteLength: 4 });
        return;
      }
      const start = view.byteOffset ?? 0;
      const part = bin.subarray(start, start + view.byteLength);
      chunks.push([size, part]);
      view.byteOffset = size;
      size += (part.length + 3) & ~3;
    });
    size = Math.max(size, 4);
    json.buffers[0].byteLength = size;
  } else if (bin) {
    chunks.push([0, bin]);
    size = (bin.length + 3) & ~3;
  }

  const text = new TextEncoder().encode(JSON.stringify(json));
  const textSize = (text.length + 3) & ~3;
  const result = new ArrayBuffer(20 + textSize + (size ? 8 + size : 0));
  const view = new DataView(result);
  const body = new Uint8Array(result);
  [GLB_MAGIC, 2, result.byteLength, textSize, JSON_CHUNK].forEach((value, i) => view.setUint32(i * 4, value, true));
  body.fill(0x20, 20, 20 + textSize);
  body.set(text, 20);
  if (size) {
    view.setUint32(20 + textSize, size, true);
    view.setUint32(24 + textSize, BIN_CHUNK, true);
    for (const [offset, part] of chunks) body.set(part, 28 + textSize + offset);
  }
  return result;
}

/* ---------- 画面に出す情報 ---------- */

const PERMISSIONS = {
  avatarPermission: ['アバターとして使える人', {
    onlyAuthor: '作者だけ', onlySeparatelyLicensedPerson: '別に許可を得た人だけ', everyone: 'だれでも',
  }],
  allowExcessivelyViolentUsage: ['過度な暴力表現', null],
  allowExcessivelySexualUsage: ['過度な性的表現', null],
  commercialUsage: ['商用利用', {
    personalNonProfit: '個人の非営利だけ', personalProfit: '個人なら営利も可', corporation: '法人も可',
  }],
  allowPoliticalOrReligiousUsage: ['政治・宗教での利用', null],
  allowAntisocialOrHateUsage: ['反社会的・憎悪表現', null],
  creditNotation: ['作者名の表示', { required: '必要', unnecessary: '不要' }],
  allowRedistribution: ['再配布', null],
  modification: ['改変', {
    prohibited: '不可', allowModification: '可(配布は不可)', allowModificationRedistribution: '可(配布も可)',
  }],
};
const DEFAULTS = {
  avatarPermission: 'onlyAuthor', commercialUsage: 'personalNonProfit', creditNotation: 'required', modification: 'prohibited',
};
const OLD_USERS = { OnlyAuthor: '作者だけ', ExplicitlyLicensedPerson: '許可を得た人だけ', Everyone: 'だれでも' };
const OLD_ALLOW = { Allow: '可', Disallow: '不可' };

function humanBones(json) {
  const v1 = json.extensions?.VRMC_vrm?.humanoid?.humanBones;
  if (isObject(v1)) return Object.entries(v1).map(([name, bone]) => ({ name, node: bone?.node }));
  const thumb = { ThumbProximal: 'ThumbMetacarpal', ThumbIntermediate: 'ThumbProximal' };
  return asList(json.extensions?.VRM?.humanoid?.humanBones).map(({ bone, node }) => ({
    name: String(bone).replace(/Thumb(?:Proximal|Intermediate)$/, (key) => thumb[key]), node,
  }));
}

export function describeVrm(json) {
  const version = vrmVersion(json);
  const nodes = asList(json.nodes);
  const bones = humanBones(json);
  const names = new Set(bones.map((bone) => bone.name));
  const info = {
    version,
    title: '', authors: [], rows: [], permissions: [], notes: [], expressions: [],
    bones: bones.map(({ name, node }) => ({ name, node: nodes[node]?.name ?? `節 ${node}` })),
    missingBones: REQUIRED_BONES.filter((name) => !names.has(name)),
    lookAt: null,
    springs: { chains: 0, joints: 0, colliders: 0, groups: 0 },
  };
  if (!version) {
    info.notes.push('VRM の情報がありません。ふつうのモデルとして表示しています。');
    return info;
  }
  const add = (label, value) => value && info.rows.push([label, String(value)]);
  if (version === '1.0') {
    const vrm = json.extensions.VRMC_vrm;
    const meta = vrm.meta ?? {};
    info.title = meta.name ?? '';
    info.authors = asList(meta.authors).map(String);
    add('版', meta.version);
    add('著作権', meta.copyrightInformation);
    add('連絡先', meta.contactInformation);
    add('参考', asList(meta.references).join('、'));
    add('第三者の許諾', meta.thirdPartyLicenses);
    add('許諾の文書', meta.licenseUrl);
    add('ほかの許諾', meta.otherLicenseUrl);
    for (const [key, [label, words]] of Object.entries(PERMISSIONS)) {
      const value = meta[key] ?? DEFAULTS[key] ?? false;
      info.permissions.push([label, words ? words[value] ?? String(value) : value ? '可' : '不可', meta[key] === undefined]);
    }
    for (const custom of [false, true]) {
      const list = vrm.expressions?.[custom ? 'custom' : 'preset'] ?? {};
      for (const name of Object.keys(list)) info.expressions.push({ name, label: custom ? name : EXPRESSIONS[name] ?? name, custom });
    }
    info.lookAt = vrm.lookAt ? (vrm.lookAt.type === 'expression' ? '表情' : '目の骨') : null;
    const spring = json.extensions.VRMC_springBone ?? {};
    info.springs = {
      chains: asList(spring.springs).length,
      joints: asList(spring.springs).reduce((sum, item) => sum + asList(item.joints).length, 0),
      colliders: asList(spring.colliders).length,
      groups: asList(spring.colliderGroups).length,
    };
  } else {
    const vrm = json.extensions.VRM;
    const meta = vrm.meta ?? {};
    info.title = meta.title ?? '';
    info.authors = [meta.author].filter(Boolean).map(String);
    add('版', meta.version);
    add('連絡先', meta.contactInformation);
    add('参考', meta.reference);
    add('許諾', meta.licenseName);
    add('許諾の文書', meta.otherLicenseUrl);
    info.permissions = [
      ['アバターとして使える人', OLD_USERS[meta.allowedUserName] ?? '記入なし', !meta.allowedUserName],
      ['暴力表現', OLD_ALLOW[meta.violentUssageName] ?? '記入なし', !meta.violentUssageName],
      ['性的表現', OLD_ALLOW[meta.sexualUssageName] ?? '記入なし', !meta.sexualUssageName],
      ['商用利用', OLD_ALLOW[meta.commercialUssageName] ?? '記入なし', !meta.commercialUssageName],
    ];
    const groups = asList(vrm.blendShapeMaster?.blendShapeGroups);
    info.expressions = groups.map(({ name, presetName }) => ({
      name: presetName && presetName !== 'unknown' ? presetName : name, label: name || presetName, custom: presetName === 'unknown',
    }));
    info.lookAt = vrm.firstPerson ? (vrm.firstPerson.lookAtTypeName === 'BlendShape' ? '表情' : '目の骨') : null;
    const second = vrm.secondaryAnimation ?? {};
    const roots = asList(second.boneGroups).flatMap((group) => asList(group.bones));
    const count = (index) => 1 + asList(nodes[index]?.children).reduce((sum, child) => sum + count(child), 0);
    info.springs = {
      chains: roots.length,
      joints: roots.reduce((sum, index) => sum + (nodes[index] ? count(index) : 0), 0),
      colliders: asList(second.colliderGroups).reduce((sum, group) => sum + asList(group.colliders).length, 0),
      groups: asList(second.colliderGroups).length,
    };
    info.notes.push('VRM 0.x です。表示と揺れは 1.0 に読み替えています。向きは 180 度回して正面に合わせています。');
    info.notes.push('「VRMの決まり」は 1.0 用です。0.x では、必須の骨・親子・T ポーズ・作者名・揺れの参照だけを調べます。');
  }
  return info;
}

/* ---------- 行列と節 ---------- */

function multiply(a, b) {
  const out = new Array(16);
  for (let c = 0; c < 4; c += 1) {
    for (let r = 0; r < 4; r += 1) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function localMatrix(node) {
  if (Array.isArray(node.matrix) && node.matrix.length === 16) return node.matrix;
  const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

const apply = (m, [x, y, z]) => [0, 1, 2].map((r) => m[r] * x + m[4 + r] * y + m[8 + r] * z + m[12 + r]);
const turn = (m, [x, y, z]) => [0, 1, 2].map((r) => m[r] * x + m[4 + r] * y + m[8 + r] * z);
const minus = (a, b) => a.map((value, i) => value - b[i]);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const length = (a) => Math.hypot(...a);

function readTree(json) {
  const nodes = asList(json.nodes);
  const parent = new Array(nodes.length).fill(-1);
  nodes.forEach((node, index) => asList(node.children).forEach((child) => {
    if (nodes[child]) parent[child] = index;
  }));
  const world = new Array(nodes.length);
  const busy = new Set();
  const matrix = (index) => {
    if (world[index]) return world[index];
    if (busy.has(index)) throw new Error('節の親子が輪になっています。');
    busy.add(index);
    const local = localMatrix(nodes[index]);
    world[index] = parent[index] < 0 ? local : multiply(matrix(parent[index]), local);
    return world[index];
  };
  nodes.forEach((_, index) => matrix(index));
  const isAncestor = (upper, lower) => {
    for (let at = parent[lower]; at >= 0; at = parent[at]) if (at === upper) return true;
    return false;
  };
  return { nodes, parent, world, isAncestor, position: (index) => world[index].slice(12, 15) };
}

/* ---------- 頂点の並びを読む ---------- */

const COMPONENTS = {
  5120: [Int8Array, 127], 5121: [Uint8Array, 255], 5122: [Int16Array, 32767], 5123: [Uint16Array, 65535],
  5125: [Uint32Array, 1], 5126: [Float32Array, 1],
};
const WIDTH = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

// 圧縮や差分表のように、ここでは読めない並びは null を返す。
function readAccessor(json, bin, index) {
  const accessor = json.accessors?.[index];
  const view = json.bufferViews?.[accessor?.bufferView];
  const kind = COMPONENTS[accessor?.componentType];
  const width = WIDTH[accessor?.type];
  if (!bin || !accessor || !view || !kind || !width || accessor.sparse || view.extensions || (view.buffer ?? 0) !== 0) return null;
  const [Type, scale] = kind;
  const size = Type.BYTES_PER_ELEMENT;
  const stride = view.byteStride || size * width;
  const start = bin.byteOffset + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  if (start + stride * (accessor.count - 1) + size * width > bin.byteOffset + bin.byteLength) return null;
  let data;
  if (stride === size * width && start % size === 0) data = new Type(bin.buffer, start, accessor.count * width);
  else {
    data = new Type(accessor.count * width);
    const bytes = new Uint8Array(data.buffer);
    const source = new Uint8Array(bin.buffer);
    for (let i = 0; i < accessor.count; i += 1) bytes.set(source.subarray(start + i * stride, start + i * stride + size * width), i * size * width);
  }
  return { data, width, count: accessor.count, scale: accessor.normalized ? 1 / scale : 1 };
}

/* ---------- 決まり ---------- */

// 当たりの表面までの距離。負なら中に入っている(m)。
function colliderDistance(shape, world, point, hitRadius) {
  const at = (offset) => apply(world, offset ?? [0, 0, 0]);
  if (shape.sphere) {
    const distance = length(minus(point, at(shape.sphere.offset)));
    const radius = shape.sphere.radius ?? 0;
    return shape.sphere.inside ? radius - hitRadius - distance : distance - radius - hitRadius;
  }
  if (shape.capsule) {
    const head = at(shape.capsule.offset);
    const axis = minus(at(shape.capsule.tail), head);
    const ratio = Math.min(1, Math.max(0, dot(minus(point, head), axis) / (dot(axis, axis) || 1)));
    const distance = length(minus(point, head.map((value, i) => value + axis[i] * ratio)));
    const radius = shape.capsule.radius ?? 0;
    return shape.capsule.inside ? radius - hitRadius - distance : distance - radius - hitRadius;
  }
  if (shape.plane) {
    const normal = turn(world, shape.plane.normal ?? [0, 0, 1]);
    return dot(minus(point, at(shape.plane.offset)), normal) / (length(normal) || 1) - hitRadius;
  }
  return Infinity;
}

// 揺れの設定を、1.0 と 0.x で同じ形にそろえる。
function readSprings(json, tree) {
  const extension = json.extensions?.VRMC_springBone;
  if (extension) {
    const colliders = asList(extension.colliders).map((collider) => ({
      node: collider.node,
      shape: collider.extensions?.VRMC_springBone_extended_collider?.shape ?? collider.shape,
    }));
    const groups = asList(extension.colliderGroups).map((group, i) => ({ name: group.name || `当たりの組 ${i}`, colliders: group.colliders }));
    const springs = asList(extension.springs).map((spring, i) => ({
      name: spring.name || `束 ${i}`, joints: asList(spring.joints), groups: asList(spring.colliderGroups), center: spring.center,
    }));
    return { colliders, groups, springs };
  }
  const second = json.extensions?.VRM?.secondaryAnimation;
  if (!second) return null;
  const colliders = [];
  const groups = asList(second.colliderGroups).map((group, i) => ({
    name: `当たりの組 ${i}`,
    colliders: asList(group.colliders).map(({ offset = {}, radius }) => {
      // 0.x の当たりは、z の向きが逆に書かれている。
      const place = [offset.x ?? 0, offset.y ?? 0, -(offset.z ?? 0)];
      return colliders.push({ node: group.node, shape: { sphere: { offset: place, radius } } }) - 1;
    }),
  }));
  const springs = [];
  asList(second.boneGroups).forEach((group, i) => asList(group.bones).forEach((root) => {
    const joints = [];
    for (let at = root; tree.nodes[at]; at = asList(tree.nodes[at].children)[0]) {
      joints.push({
        node: at, hitRadius: group.hitRadius, stiffness: group.stiffiness, gravityPower: group.gravityPower,
        dragForce: group.dragForce,
        gravityDir: group.gravityDir && [group.gravityDir.x ?? 0, group.gravityDir.y ?? 0, group.gravityDir.z ?? 0],
      });
    }
    springs.push({
      name: group.comment || tree.nodes[root]?.name || `束 ${i}`, joints: joints.length ? joints : [{ node: root }],
      groups: asList(group.colliderGroups), center: group.center >= 0 ? group.center : undefined,
    });
  }));
  return { colliders, groups, springs };
}

/**
 * 決まりを調べる。level は error(不合格)・warn(要確認)・ok(合格)。
 * options.insideMm: 立ち姿で当たりの中に入っていてもよい深さ(mm)。options.poseDeg: 腕と脚の傾きの許し(度)。
 */
export function checkVrm(json, bin = null, options = {}) {
  const insideMm = options.insideMm ?? 1;
  const poseDeg = options.poseDeg ?? 10;
  const version = vrmVersion(json);
  const items = [];
  // 見つかった物(details)が空なら合格とする。
  const report = (id, title, level, details, passed = '問題なし') => {
    const list = details.map(String);
    items.push({
      id, title, level: list.length ? level : 'ok', count: list.length,
      message: list.length ? `${list.slice(0, 8).join(' / ')}${list.length > 8 ? ` ほか${list.length - 8}件` : ''}` : passed,
      details: list.slice(0, 200),
    });
  };
  const finish = () => {
    const errors = items.filter((item) => item.level === 'error').length;
    const warnings = items.filter((item) => item.level === 'warn').length;
    return { version, items, errors, warnings, verdict: errors ? 'fail' : warnings ? 'warn' : 'pass' };
  };
  if (!version) {
    report('version', 'VRM の版', 'error', ['VRM の情報がありません']);
    return finish();
  }

  let tree;
  try {
    tree = readTree(json);
  } catch (error) {
    report('nodes', '節の親子', 'error', [error.message]);
    return finish();
  }
  const { nodes, world, isAncestor, position } = tree;
  const nodeName = (index) => nodes[index]?.name || `節 ${index}`;
  const isNode = (index) => Number.isInteger(index) && index >= 0 && index < nodes.length;
  const v1 = json.extensions.VRMC_vrm;

  if (v1) {
    const wrong = [];
    if (v1.specVersion !== '1.0') wrong.push(`specVersion が ${v1.specVersion ?? '空'}`);
    const used = new Set(asList(json.extensionsUsed));
    const placed = new Set(Object.keys(json.extensions));
    for (const item of [...nodes, ...asList(json.materials)]) Object.keys(item?.extensions ?? {}).forEach((name) => placed.add(name));
    placed.forEach((name) => used.has(name) || wrong.push(`${name} が extensionsUsed にありません`));
    report('version', 'VRM の版と拡張の宣言', 'error', wrong, 'VRM 1.0');
  } else {
    report('version', 'VRM の版', 'warn', ['VRM 0.x です。1.0 だけの決まりは調べていません']);
  }

  // 作者名と許諾
  const info = describeVrm(json);
  const title = String(info.title).trim();
  const authors = info.authors.map((name) => name.trim());
  report('author', '作者名', 'warn', [
    ...(authors.length && authors.some(Boolean) ? [] : ['作者名がありません']),
    ...authors.filter((name) => name && PLACEHOLDER.test(name)).map((name) => `作者名が仮のままです(${name})`),
  ], authors.join('、'));
  if (v1) {
    report('meta', '名前と許諾の文書', 'error', [
      ...(title ? [] : ['モデル名がありません']),
      ...(authors.length ? [] : ['authors が空です']),
      ...(v1.meta?.licenseUrl ? [] : ['licenseUrl がありません']),
    ], title);
    const image = v1.meta?.thumbnailImage;
    report('thumbnail', '見出しの絵', 'warn', image === undefined ? ['見出しの絵がありません'] : json.images?.[image] ? [] : ['見出しの絵の番号が範囲外です']);
  }

  // 人型の骨
  const bones = new Map();
  const boneErrors = [];
  for (const { name, node } of humanBones(json)) {
    if (!isNode(node)) boneErrors.push(`${name}: 節の番号が範囲外です`);
    else bones.set(name, node);
    if (!Object.hasOwn(BONE_PARENTS, name)) boneErrors.push(`${name}: 決まりに無い骨の名前です`);
  }
  report('requiredBones', '必須の骨', 'error', REQUIRED_BONES.filter((name) => !bones.has(name)).map((name) => `${name} がありません`),
    `${REQUIRED_BONES.length}本そろっています(全部で${bones.size}本)`);
  const owners = new Map();
  for (const [name, node] of bones) {
    if (owners.has(node)) boneErrors.push(`${name} と ${owners.get(node)} が同じ節です`);
    owners.set(node, name);
    let upper = BONE_PARENTS[name];
    while (upper && !bones.has(upper)) upper = BONE_PARENTS[upper];
    if (upper && !isAncestor(bones.get(upper), node)) boneErrors.push(`${name} が ${upper} の下にありません`);
  }
  report('boneTree', '骨の親子と重なり', 'error', boneErrors);

  // T ポーズ。1.0 はキャラの左手が +X、0.x は -X の側にある。
  const pose = [];
  const angle = (from, to, axis) => {
    const direction = minus(position(bones.get(to)), position(bones.get(from)));
    return (Math.acos(Math.min(1, Math.max(-1, dot(direction, axis) / (length(direction) || 1)))) * 180) / Math.PI;
  };
  const facing = v1 ? 1 : -1;
  for (const [side, sign] of [['left', facing], ['right', -facing]]) {
    for (const [from, to, axis, label] of [
      ['UpperArm', 'LowerArm', [sign, 0, 0], '上腕'], ['LowerArm', 'Hand', [sign, 0, 0], '前腕'],
      ['UpperLeg', 'LowerLeg', [0, -1, 0], '太もも'], ['LowerLeg', 'Foot', [0, -1, 0], 'すね'],
    ]) {
      if (!bones.has(side + from) || !bones.has(side + to)) continue;
      const degrees = angle(side + from, side + to, axis);
      if (degrees > poseDeg) pose.push(`${side === 'left' ? '左' : '右'}の${label}が ${round(degrees)}度 傾いています`);
    }
  }
  report('tpose', 'T ポーズ', 'error', pose, `腕は水平、脚はまっすぐ(${poseDeg}度以内)`);
  const size = [];
  let lowest = Infinity;
  let highest = -Infinity;
  nodes.forEach((node, index) => {
    if (!json.meshes?.[node.mesh]) return;
    for (const primitive of asList(json.meshes[node.mesh].primitives)) {
      const { min, max } = json.accessors?.[primitive.attributes?.POSITION] ?? {};
      if (!min || !max) continue;
      const place = node.skin === undefined ? (y) => apply(world[index], [0, y, 0])[1] : (y) => y;
      lowest = Math.min(lowest, place(min[1]));
      highest = Math.max(highest, place(max[1]));
    }
  });
  if (Number.isFinite(lowest)) {
    if (Math.abs(lowest) > 0.03) size.push(`いちばん下が床から ${round(lowest * 1000, 0)}mm`);
    if (highest - lowest < 0.3 || highest - lowest > 4) size.push(`高さが ${round(highest - lowest, 2)}m(単位の取り違えかもしれません)`);
  }
  report('ground', '床の高さと大きさ', 'warn', size, `高さ ${round(highest - lowest, 2)}m`);

  if (v1) {
    checkExpressions();
    checkLookAt();
  }
  checkSprings();
  if (v1) checkConstraints();
  checkMeshes();
  return finish();

  function checkExpressions() {
    const wrong = [];
    const presets = v1.expressions?.preset ?? {};
    const all = [...Object.entries(presets), ...Object.entries(v1.expressions?.custom ?? {})];
    for (const name of Object.keys(presets)) if (!Object.hasOwn(EXPRESSIONS, name)) wrong.push(`${name}: 決まりに無い表情の名前です`);
    const range = (value) => value === undefined || (typeof value === 'number' && value >= 0 && value <= 1);
    for (const [name, expression] of all) {
      for (const { node, index, weight } of asList(expression.morphTargetBinds)) {
        const mesh = json.meshes?.[nodes[node]?.mesh];
        const count = mesh?.primitives?.[0]?.targets?.length ?? 0;
        if (!mesh) wrong.push(`${name}: 形の無い節 ${node} を指しています`);
        else if (!(Number.isInteger(index) && index >= 0 && index < count)) wrong.push(`${name}: 変形の番号 ${index} が範囲外です(0〜${count - 1})`);
        if (!range(weight)) wrong.push(`${name}: 強さ ${weight} が 0〜1 ではありません`);
      }
      for (const bind of [...asList(expression.materialColorBinds), ...asList(expression.textureTransformBinds)]) {
        if (!json.materials?.[bind.material]) wrong.push(`${name}: 材質の番号 ${bind.material} が範囲外です`);
      }
    }
    report('expressions', '表情', 'error', wrong, `${all.length}種類`);
    const wanted = ['aa', 'ih', 'ou', 'ee', 'oh', 'blink', 'happy', 'angry', 'sad', 'relaxed'];
    report('expressionSet', 'よく使う表情', 'warn', wanted.filter((name) => {
      const item = presets[name];
      return !item || !['morphTargetBinds', 'materialColorBinds', 'textureTransformBinds'].some((key) => asList(item[key]).length);
    }).map((name) => `${EXPRESSIONS[name]}(${name})が無いか、空です`), 'そろっています');
  }

  function checkLookAt() {
    const lookAt = v1.lookAt;
    const wrong = [];
    if (!lookAt) wrong.push('目線の設定がありません');
    else if (lookAt.type === 'expression') {
      for (const name of ['lookUp', 'lookDown', 'lookLeft', 'lookRight']) {
        if (!v1.expressions?.preset?.[name]) wrong.push(`${name} の表情がありません`);
      }
    } else for (const name of ['leftEye', 'rightEye']) if (!bones.has(name)) wrong.push(`${name} の骨がありません`);
    report('lookAt', '目線', 'warn', wrong, lookAt?.type === 'expression' ? '表情で動かす' : '目の骨で動かす');
  }

  function checkSprings() {
    const data = readSprings(json, tree);
    if (!data || !data.springs.length) {
      report('springs', '揺れの束', 'warn', ['揺れの設定がありません']);
      return;
    }
    const { colliders, groups, springs } = data;
    const wrong = [];
    const values = [];
    const usedBy = new Map();
    colliders.forEach(({ node, shape }, i) => {
      if (!isNode(node)) wrong.push(`当たり ${i}: 節の番号が範囲外です`);
      const body = shape?.sphere ?? shape?.capsule ?? shape?.plane;
      if (!body) wrong.push(`当たり ${i}: 形がありません`);
      else if (!shape.plane && !(body.radius >= 0)) values.push(`当たり ${i}: 半径が ${body.radius}`);
      if (shape?.plane && Math.abs(length(shape.plane.normal ?? [0, 0, 1]) - 1) > 0.01) values.push(`当たり ${i}: 板の向きの長さが 1 ではありません`);
    });
    const members = groups.map((group) => {
      asList(group.colliders).forEach((index) => colliders[index] || wrong.push(`${group.name}: 当たりの番号 ${index} が範囲外です`));
      if (!asList(group.colliders).length) values.push(`${group.name}: 当たりが 1 つもありません`);
      return asList(group.colliders).filter((index) => colliders[index]);
    });
    const inside = [];
    let deepest = 0;
    for (const spring of springs) {
      const { name, joints } = spring;
      if (joints.length < 2) wrong.push(`${name}: 骨が ${joints.length} 本しかありません`);
      spring.groups.forEach((index) => groups[index] || wrong.push(`${name}: 当たりの組の番号 ${index} が範囲外です`));
      if (spring.center !== undefined && spring.center !== null) {
        if (!isNode(spring.center)) wrong.push(`${name}: 中心の節が範囲外です`);
        else if (isNode(joints[0]?.node) && spring.center !== joints[0].node && !isAncestor(spring.center, joints[0].node)) {
          wrong.push(`${name}: 中心の節が、束の上にありません`);
        }
      }
      const own = new Set(joints.map((joint) => joint.node));
      joints.forEach((joint, i) => {
        if (!isNode(joint.node)) {
          wrong.push(`${name}: 骨 ${i} の番号が範囲外です`);
          return;
        }
        const label = nodeName(joint.node);
        if (usedBy.has(joint.node) && usedBy.get(joint.node) !== spring) wrong.push(`${label} が 2 つの束に入っています`);
        usedBy.set(joint.node, spring);
        if (i && isNode(joints[i - 1].node) && !isAncestor(joints[i - 1].node, joint.node)) {
          wrong.push(`${name}: ${label} が ${nodeName(joints[i - 1].node)} の下にありません`);
        }
        const last = i === joints.length - 1;
        if (!last && !((joint.hitRadius ?? 0) >= 0)) values.push(`${label}: 太さ ${joint.hitRadius}`);
        if (!last && !((joint.stiffness ?? 1) >= 0)) values.push(`${label}: 固さ ${joint.stiffness}`);
        if (!last && !((joint.dragForce ?? 0.5) >= 0 && (joint.dragForce ?? 0.5) <= 1)) values.push(`${label}: 抵抗 ${joint.dragForce}`);
        if (!last && joint.gravityDir && Math.abs(length(joint.gravityDir) - 1) > 0.01) values.push(`${label}: 重力の向きの長さが 1 ではありません`);
      });
      // 節 i の先端は、節 i+1 の位置。太さは節 i の値を使う。
      for (let i = 1; i < joints.length; i += 1) {
        if (!isNode(joints[i].node)) continue;
        const point = position(joints[i].node);
        const radius = joints[i - 1].hitRadius ?? 0;
        let depth = 0;
        let by = '';
        for (const group of spring.groups) {
          for (const index of members[group] ?? []) {
            const { node, shape } = colliders[index];
            if (!isNode(node) || !shape) continue;
            if (own.has(node)) {
              const text = `${name}: 自分の骨 ${nodeName(node)} に付いた当たりを使っています`;
              if (!values.includes(text)) values.push(text);
              continue;
            }
            const distance = colliderDistance(shape, world[node], point, radius);
            if (-distance * 1000 > depth) [depth, by] = [-distance * 1000, nodeName(node)];
          }
        }
        deepest = Math.max(deepest, depth);
        if (depth > insideMm) inside.push([depth, `${nodeName(joints[i].node)}(${name})が ${by} の当たりに ${round(depth)}mm`]);
      }
    }
    report('springs', '揺れの束と当たりの参照', 'error', wrong, `束 ${springs.length}、当たり ${colliders.length}、組 ${groups.length}`);
    report('springValues', '揺れの設定の値', 'warn', values);
    report('insideColliders', '立ち姿で当たりの中に入っている骨', 'warn',
      inside.sort((a, b) => b[0] - a[0]).map(([, text]) => text), `最大 ${round(deepest, 2)}mm(${insideMm}mm まで)`);
  }

  function checkConstraints() {
    const wrong = [];
    let count = 0;
    nodes.forEach((node, index) => {
      const constraint = node.extensions?.VRMC_node_constraint?.constraint;
      if (!constraint) return;
      count += 1;
      const kinds = ['roll', 'aim', 'rotation'].filter((key) => constraint[key]);
      if (kinds.length !== 1) wrong.push(`${nodeName(index)}: 追従の種類が ${kinds.length} 個です`);
      for (const kind of kinds) {
        const { source, weight } = constraint[kind];
        if (!isNode(source)) wrong.push(`${nodeName(index)}: 追従の元が範囲外です`);
        else if (source === index || isAncestor(index, source)) wrong.push(`${nodeName(index)}: 自分か、自分より下の節を追っています`);
        if (weight !== undefined && !(weight >= 0 && weight <= 1)) wrong.push(`${nodeName(index)}: 追従の強さ ${weight}`);
      }
    });
    report('constraints', '骨の追従', 'error', wrong, `${count}本`);
  }

  function checkMeshes() {
    const wrong = [];
    let vertices = 0;
    let skipped = 0;
    nodes.forEach((node) => {
      const mesh = json.meshes?.[node.mesh];
      if (!mesh) return;
      const joints = json.skins?.[node.skin]?.joints?.length ?? 0;
      asList(mesh.primitives).forEach((primitive, part) => {
        const label = `${mesh.name || `形 ${node.mesh}`}[${part}]`;
        const place = readAccessor(json, bin, primitive.attributes?.POSITION);
        if (!place) {
          skipped += 1;
          return;
        }
        vertices += place.count;
        if (place.data.some((value) => !Number.isFinite(value))) wrong.push(`${label}: 位置に数でない値があります`);
        const index = primitive.indices === undefined ? null : readAccessor(json, bin, primitive.indices);
        if (index?.data.some((value) => value >= place.count)) wrong.push(`${label}: 頂点の番号が範囲外です`);
        const normal = readAccessor(json, bin, primitive.attributes?.NORMAL);
        if (!normal) wrong.push(`${label}: 法線がありません`);
        if (!joints) return;
        const joint = readAccessor(json, bin, primitive.attributes?.JOINTS_0);
        const weight = readAccessor(json, bin, primitive.attributes?.WEIGHTS_0);
        if (!joint || !weight) {
          wrong.push(`${label}: 骨の割り当てがありません`);
          return;
        }
        let outside = 0;
        let unbalanced = 0;
        for (let i = 0; i < place.count; i += 1) {
          let sum = 0;
          for (let c = i * 4; c < i * 4 + 4; c += 1) {
            sum += weight.data[c] * weight.scale;
            if (joint.data[c] >= joints) outside += 1;
          }
          if (!(Math.abs(sum - 1) <= 0.01)) unbalanced += 1;
        }
        if (outside) wrong.push(`${label}: 骨の番号が範囲外 ${outside}か所`);
        if (unbalanced) wrong.push(`${label}: 重みの合計が 1 でない点 ${unbalanced}`);
      });
    });
    report('meshes', '頂点・面・骨の割り当て', 'error', wrong,
      `${vertices}点${skipped ? `(圧縮などで読めない形 ${skipped} は調べていません)` : ''}`);
  }
}
