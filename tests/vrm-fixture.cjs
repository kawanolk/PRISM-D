'use strict';

// 試し用の小さなVRMを、計算だけで作る。実在のモデルの形や名前は使わない。
const zlib = require('node:zlib');

const SEGMENTS = 12;
const BONES = [
  ['hips', null, [0, 1, 0]], ['spine', 'hips', [0, 1.12, 0]], ['head', 'spine', [0, 1.4, 0]],
  ...['left', 'right'].flatMap((side) => {
    const s = side === 'left' ? 1 : -1;
    return [
      [`${side}UpperLeg`, 'hips', [0.07 * s, 0.95, 0]], [`${side}LowerLeg`, `${side}UpperLeg`, [0.07 * s, 0.5, 0]],
      [`${side}Foot`, `${side}LowerLeg`, [0.07 * s, 0.08, 0]],
      [`${side}UpperArm`, 'spine', [0.15 * s, 1.35, 0]], [`${side}LowerArm`, `${side}UpperArm`, [0.4 * s, 1.35, 0]],
      [`${side}Hand`, `${side}LowerArm`, [0.62 * s, 1.35, 0]], [`${side}Eye`, 'head', [0.03 * s, 1.5, 0.08]],
    ];
  }),
];

function png(red, green, blue) {
  const crc = (bytes) => {
    let value = ~0;
    for (const byte of bytes) {
      value ^= byte;
      for (let k = 0; k < 8; k += 1) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
    }
    return ~value >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(8 + body.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), 4 + body.length);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(4, 0);
  head.writeUInt32BE(4, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.from([0, ...Array(4).fill([red, green, blue]).flat()]);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array(4).fill(row)))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// 角柱。rings は [高さ, 半径] を下から順に。面は外を向く。
function tube(center, rings, joint, segments = SEGMENTS) {
  const shape = { p: [], uv: [], joints: [], index: [] };
  rings.forEach(([y, radius], ring) => {
    for (let i = 0; i < segments; i += 1) {
      const angle = (i / segments) * 2 * Math.PI;
      shape.p.push([center + Math.sin(angle) * radius, y, Math.cos(angle) * radius]);
      shape.uv.push([i / segments, ring / rings.length]);
      shape.joints.push(joint(ring, i));
      if (!ring) continue;
      const [a, b] = [(ring - 1) * segments + i, (ring - 1) * segments + ((i + 1) % segments)];
      shape.index.push(a, b, b + segments, a, b + segments, a + segments);
    }
  });
  return shape;
}

/** options.stiffness: 揺れの固さ。options.edit(json): 書き出す前に中身を変える。 */
function makeVrm({ version = '1.0', stiffness = 4, gravity = 0, authors = ['Fixture'], edit = null } = {}) {
  const old = version === '0.x';
  // 0.x は正面が -Z。形と骨を、同じだけ回しておく。
  const face = ([x, y, z]) => (old ? [-x, y, -z] : [x, y, z]);
  const nodes = [];
  const world = [];
  const ids = {};
  const add = (name, parent, place) => {
    const at = face(place);
    const base = parent === null ? [0, 0, 0] : world[parent];
    const id = nodes.push({ name, translation: at.map((value, i) => value - base[i]) }) - 1;
    world[id] = at;
    if (parent !== null) (nodes[parent].children ??= []).push(id);
    return id;
  };
  for (const [name, parent, place] of BONES) ids[name] = add(`J_${name}`, parent && ids[parent], place);
  const chains = Array.from({ length: SEGMENTS }, (_, i) => {
    const angle = (i / SEGMENTS) * 2 * Math.PI;
    const at = (radius, y) => [Math.sin(angle) * radius, y, Math.cos(angle) * radius];
    const top = add(`Cloth${i}_1`, ids.hips, at(0.13, 1));
    return [top, add(`Cloth${i}_2`, top, at(0.32, 0.55))];
  });

  const joints = nodes.map((_, i) => i);
  const shapes = [
    { name: 'Legs', material: 0, parts: [1, -1].map((s) => tube(0.07 * s, [0, 0.3, 0.5, 0.6, 0.7, 0.8, 0.9].map((y) => [y, 0.05]), () => ids[s > 0 ? 'leftUpperLeg' : 'rightUpperLeg'])) },
    { name: 'Inner', material: 1, parts: [tube(0, [[0.78, 0.1], [0.86, 0.12], [0.94, 0.12]], () => ids.hips)] },
    { name: 'Cloth', material: 2, parts: [tube(0, [[0.55, 0.32], [0.7, 0.257], [0.85, 0.193], [1, 0.13]], (ring, i) => (ring === 3 ? ids.hips : chains[i][0]))] },
    { name: 'Head', material: 0, morph: true, parts: [tube(0, [[1.4, 0.08], [1.5, 0.1], [1.6, 0.06]], () => ids.head)] },
  ];

  const views = [];
  const accessors = [];
  const chunks = [];
  let size = 0;
  const store = (data) => {
    const bytes = Buffer.from(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength ?? data.length);
    views.push({ buffer: 0, byteOffset: size, byteLength: bytes.length });
    const filled = Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);
    chunks.push(filled);
    size += filled.length;
    return views.length - 1;
  };
  const accessor = (data, type, componentType, count, more = {}) => accessors.push({ bufferView: store(data), type, componentType, count, ...more }) - 1;
  const range = (points) => ({
    min: [0, 1, 2].map((axis) => Math.fround(Math.min(...points.map((point) => point[axis])))),
    max: [0, 1, 2].map((axis) => Math.fround(Math.max(...points.map((point) => point[axis])))),
  });
  const meshes = shapes.map(({ name, material, morph, parts }) => {
    const all = { p: [], uv: [], joints: [], index: [], normal: [] };
    for (const part of parts) {
      const base = all.p.length;
      const center = part.p.reduce((sum, point) => sum + point[0], 0) / part.p.length;
      all.normal.push(...part.p.map(([x, , z]) => {
        const length = Math.hypot(x - center, z) || 1;
        return face([(x - center) / length, 0, z / length]);
      }));
      all.p.push(...part.p.map(face));
      all.uv.push(...part.uv);
      all.joints.push(...part.joints);
      all.index.push(...part.index.map((index) => index + base));
    }
    const count = all.p.length;
    const primitive = {
      material,
      attributes: {
        POSITION: accessor(new Float32Array(all.p.flat()), 'VEC3', 5126, count, range(all.p)),
        NORMAL: accessor(new Float32Array(all.normal.flat()), 'VEC3', 5126, count),
        TEXCOORD_0: accessor(new Float32Array(all.uv.flat()), 'VEC2', 5126, count),
        JOINTS_0: accessor(new Uint16Array(all.joints.flatMap((joint) => [joint, 0, 0, 0])), 'VEC4', 5123, count),
        WEIGHTS_0: accessor(new Float32Array(all.joints.flatMap(() => [1, 0, 0, 0])), 'VEC4', 5126, count),
      },
      indices: accessor(new Uint16Array(all.index), 'SCALAR', 5123, all.index.length),
    };
    if (morph) {
      const moved = all.p.map(() => [0, 0.01, 0]);
      primitive.targets = [{ POSITION: accessor(new Float32Array(moved.flat()), 'VEC3', 5126, count, range(moved)) }];
    }
    return { name, primitives: [primitive] };
  });
  const inverse = new Float32Array(joints.flatMap((i) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...world[i].map((value) => -value), 1]));
  const skin = { joints, inverseBindMatrices: accessor(inverse, 'MAT4', 5126, joints.length) };
  const meshNodes = meshes.map((mesh, i) => nodes.push({ name: mesh.name, mesh: i, skin: 0 }) - 1);
  const image = store(png(150, 110, 230));

  const json = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [ids.hips, ...meshNodes] }], nodes, meshes, skins: [skin],
    materials: [
      { name: 'Skin', normalTexture: { index: 0 }, pbrMetallicRoughness: { metallicFactor: 0 } },
      { name: 'White', pbrMetallicRoughness: { metallicFactor: 0 } },
      { name: 'Blue', doubleSided: true, normalTexture: { index: 0 }, pbrMetallicRoughness: { metallicFactor: 0, baseColorFactor: [0.2, 0.3, 0.8, 1] } },
    ],
    images: [{ bufferView: image, mimeType: 'image/png' }], textures: [{ source: 0 }],
    bufferViews: views, accessors, buffers: [{ byteLength: 0 }],
  };
  const headNode = meshNodes[3];
  if (old) {
    const place = ([x, y, z]) => ({ x, y, z });
    json.extensionsUsed = ['VRM'];
    json.extensions = { VRM: {
      specVersion: '0.0',
      meta: { title: 'Fixture', author: authors[0], allowedUserName: 'Everyone', commercialUssageName: 'Allow' },
      humanoid: { humanBones: BONES.map(([bone]) => ({ bone, node: ids[bone], useDefaultValues: true })) },
      firstPerson: { lookAtTypeName: 'Bone' },
      blendShapeMaster: { blendShapeGroups: [{ name: 'A', presetName: 'a', binds: [{ mesh: 3, index: 0, weight: 100 }] }] },
      secondaryAnimation: {
        boneGroups: [{
          comment: 'Cloth', stiffiness: stiffness, gravityPower: gravity, gravityDir: { x: 0, y: -1, z: 0 }, dragForce: 0.4,
          center: -1, hitRadius: 0.01, bones: chains.map(([top]) => top), colliderGroups: [0],
        }],
        colliderGroups: [{ node: ids.leftUpperLeg, colliders: [{ offset: place([0, -0.2, 0]), radius: 0.05 }] }],
      },
      materialProperties: json.materials.map(({ name }) => ({
        name, shader: 'VRM_USE_GLTFSHADER', renderQueue: 2000, floatProperties: {}, vectorProperties: {},
        textureProperties: {}, keywordMap: {}, tagMap: {},
      })),
    } };
  } else {
    const bind = { morphTargetBinds: [{ node: headNode, index: 0, weight: 1 }] };
    json.extensionsUsed = ['VRMC_vrm', 'VRMC_springBone'];
    json.extensions = {
      VRMC_vrm: {
        specVersion: '1.0',
        meta: { name: 'Fixture', version: '1', authors, licenseUrl: 'https://vrm.dev/licenses/1.0/', commercialUsage: 'corporation' },
        humanoid: { humanBones: Object.fromEntries(BONES.map(([name]) => [name, { node: ids[name] }])) },
        expressions: { preset: Object.fromEntries(['aa', 'ih', 'ou', 'ee', 'oh', 'blink', 'happy', 'angry', 'sad', 'relaxed'].map((name) => [name, bind])) },
        lookAt: {
          type: 'bone', offsetFromHeadBone: [0, 0.1, 0],
          ...Object.fromEntries(['HorizontalInner', 'HorizontalOuter', 'VerticalDown', 'VerticalUp'].map((name) => [`rangeMap${name}`, { inputMaxValue: 90, outputScale: 10 }])),
        },
      },
      VRMC_springBone: {
        specVersion: '1.0',
        colliders: ['left', 'right'].map((side) => ({ node: ids[`${side}UpperLeg`], shape: { capsule: { offset: [0, 0, 0], tail: [0, -0.4, 0], radius: 0.05 } } })),
        colliderGroups: [{ name: 'Legs', colliders: [0, 1] }],
        springs: chains.map(([top, end], i) => ({
          name: `Cloth${i}`, colliderGroups: [0],
          joints: [{ node: top, hitRadius: 0.01, stiffness, gravityPower: gravity, gravityDir: [0, -1, 0], dragForce: 0.4 }, { node: end }],
        })),
      },
    };
  }
  json.buffers[0].byteLength = size;
  edit?.(json, ids);

  const text = Buffer.from(JSON.stringify(json));
  const padded = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const bin = Buffer.concat(chunks);
  const header = Buffer.alloc(20);
  [0x46546c67, 2, 28 + padded.length + bin.length, padded.length, 0x4e4f534a].forEach((value, i) => header.writeUInt32LE(value, i * 4));
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, padded, binHeader, bin]);
}

// 試し用モデルの部品と調べ方。
const CONFIG = {
  parts: { 脚: { mesh: 'Legs', box: [[null, 0.6, null], [null, null, null]] }, 中の布: 'Inner', 布: 'Cloth' },
  checks: [
    { name: '脚の突き抜け', type: 'outside', part: '脚', cloth: '布', rangeMm: 200 },
    { name: '中の布が見える', type: 'hidden', part: '中の布' },
    { name: '脚と布の交わり', type: 'cross', part: '脚', other: '布' },
  ],
};

module.exports = { makeVrm, CONFIG };
