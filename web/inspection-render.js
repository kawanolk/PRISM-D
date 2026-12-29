import * as T from 'three';
import { normalView } from './mtoon.js';

const MAX_VERTICES = 10_000_000;
const MAX_INDICES = 60_000_000;
const MIN_SIZE = 256;
const MAX_SIZE = 800;
const CAMERA_DISTANCE = 10;
const MAX_PITCH = 89.99;
const MODES = ['color', 'clay', 'wire', 'mask', 'albedo', 'grid', 'normal', 'relief'];
const FLAT_MODES = ['mask', 'albedo', 'grid', 'normal', 'relief'];
const CONTEXT_LOST = '3D描画が停止しているため、撮影できません。';

// 高速撮影で使い回す描画先の上限。MSAAの分も含めた概算で管理する。
const POOL_MAX_TARGETS = 4;
const POOL_IDLE_MS = 5000;
const POOL_BYTES = 128 * 1024 * 1024;
const POOL_BYTES_LOW = 48 * 1024 * 1024;

// 陰影なしの表示へ引き継ぐ、描画結果に関わる設定。
const ALBEDO_KEYS = [
  'map',
  'alphaMap',
  'opacity',
  'transparent',
  'alphaTest',
  'alphaHash',
  'alphaToCoverage',
  'premultipliedAlpha',
  'vertexColors',
  'side',
  'forceSinglePass',
  'blending',
  'blendSrc',
  'blendDst',
  'blendEquation',
  'blendSrcAlpha',
  'blendDstAlpha',
  'blendEquationAlpha',
  'depthTest',
  'depthWrite',
  'depthFunc',
  'colorWrite',
  'polygonOffset',
  'polygonOffsetFactor',
  'polygonOffsetUnits',
  'clippingPlanes',
  'clipIntersection',
];

const LIGHTS = {
  normal: { position: [-3.3, 5, 5.8], key: 2.57, fill: 0.59 },
  bright: { position: [-3.3, 5, 5.8], key: 2.89, fill: 0.758 },
  weak: { position: [-3.3, 5, 5.8], key: 1.87, fill: 0.49 },
  left: { position: [-5, 1, 0.6], key: 2.57, fill: 0.59 },
  right: { position: [5, 1, 0.6], key: 2.57, fill: 0.59 },
};

/* ---------- 共通 ---------- */

const colorMaterial = (mesh) => mesh.userData.original ?? mesh.material;

const isOutline = (material) =>
  Boolean(material?.isMToonMaterial && material.isOutline) ||
  material?.name === 'Portrait | Contour';

function isOutlineMesh(mesh) {
  const materials = [colorMaterial(mesh)].flat().filter(Boolean);
  return materials.length > 0 && materials.every(isOutline);
}

const isRenderable = (object) =>
  Boolean(object.isMesh || object.isLine || object.isPoints || object.isSprite);

function selectParts(p, ids) {
  const all = parts(p);
  if (!Array.isArray(ids)) return all;
  const byId = new Map(all.map((part) => [part.id, part]));
  return [...new Set(ids)].map((id) => {
    const part = byId.get(id);
    if (!part) throw new Error(`パーツ番号 ${id} が見つかりません。`);
    return part;
  });
}

function outputSize(size) {
  const value = Math.round(Number(size));
  if (!Number.isFinite(value)) throw new Error('画像サイズが不正です。');
  return T.MathUtils.clamp(value, MIN_SIZE, MAX_SIZE);
}

function createCanvas(size) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('画像用のキャンバスを作成できません。');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, size, size);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  return { canvas, context };
}

/* ---------- パーツと形状 ---------- */

export function parts(p) {
  const result = [];
  p.root.traverse((mesh) => {
    if (!mesh.isMesh || isOutlineMesh(mesh)) return;
    const material = [colorMaterial(mesh)].flat().find((m) => m && !isOutline(m));
    const id = result.length;
    const name = mesh.name || mesh.parent?.name || material?.name || `メッシュ ${id + 1}`;
    result.push({ id, name, mesh });
  });
  return result;
}

// 輪郭用や重複したグループを除いた、実際の面の描画範囲を返す。
function surfaceRanges(mesh, available) {
  const { groups, drawRange } = mesh.geometry;
  const material = colorMaterial(mesh);
  let sources = [{ start: 0, count: available }];

  if (Array.isArray(material) && groups.length) {
    const seen = new Set();
    sources = groups.filter((group) => {
      const groupMaterial = material[group.materialIndex ?? 0];
      const key = `${group.start}:${group.count}`;
      if (!groupMaterial || isOutline(groupMaterial) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  return sources
    .map((source) => {
      const start = Math.max(source.start, drawRange.start, 0);
      const end = Math.min(
        source.start + source.count,
        drawRange.start + drawRange.count,
        available,
      );
      return { start, count: Math.floor(Math.max(0, end - start) / 3) * 3 };
    })
    .filter((range) => range.count > 0);
}

function readIndex(mesh, name, vertexCount, flip) {
  const source = mesh.geometry.index;
  const ranges = surfaceRanges(mesh, source?.count ?? vertexCount);
  const total = ranges.reduce((sum, range) => sum + range.count, 0);
  if (total > MAX_INDICES) throw new Error(`「${name}」の面数が上限を超えています。`);

  const index = new Uint32Array(total);
  let offset = 0;
  for (const { start, count } of ranges) {
    for (let i = 0; i < count; i += 1) {
      const vertex = source ? source.getX(start + i) : start + i;
      if (vertex >= vertexCount) throw new Error(`「${name}」の頂点番号が範囲外です。`);
      index[offset] = vertex;
      offset += 1;
    }
  }

  // 鏡像の変換では、描画時と同じ表裏になるよう頂点順を反転する。
  if (flip) {
    for (let i = 0; i < total; i += 3) {
      [index[i + 1], index[i + 2]] = [index[i + 2], index[i + 1]];
    }
  }
  return index;
}

function readUv(attribute, vertexCount) {
  if (!attribute || attribute.count < vertexCount) return null;
  const uv = new Float32Array(vertexCount * 2);
  for (let i = 0; i < vertexCount; i += 1) {
    uv[i * 2] = attribute.getX(i);
    uv[i * 2 + 1] = attribute.getY(i);
  }
  return uv;
}

// 信頼できる通常のスキンだけを返す。不正な値があれば null とする。
function readSkin(mesh, vertexCount) {
  const bones = mesh.skeleton?.bones;
  const skinIndex = mesh.geometry.getAttribute('skinIndex');
  const skinWeight = mesh.geometry.getAttribute('skinWeight');
  if (!mesh.isSkinnedMesh || !bones?.length || !skinIndex || !skinWeight) return null;
  if (skinIndex.itemSize !== 4 || skinWeight.itemSize !== 4) return null;
  if (skinIndex.count !== vertexCount || skinWeight.count !== vertexCount) return null;

  const joints = new Uint32Array(vertexCount * 4);
  const weights = new Float32Array(vertexCount * 4);
  for (let i = 0; i < vertexCount; i += 1) {
    for (let c = 0; c < 4; c += 1) {
      const weight = skinWeight.getComponent(i, c);
      if (!Number.isFinite(weight) || weight < 0) return null;
      // 重みのない枠の番号は使われないため、0 のままにする。
      if (weight === 0) continue;

      const joint = skinIndex.getComponent(i, c);
      if (!Number.isInteger(joint) || joint < 0 || joint >= bones.length) return null;
      joints[i * 4 + c] = joint;
      weights[i * 4 + c] = weight;
    }
  }
  // 名前のないボーンは対応付けできないため、スキン全体を比較対象から外す。
  if (bones.some((bone) => !bone?.name)) return null;
  const names = bones.map((bone) => bone.name);
  return { names, joints, weights };
}

// 表示用の平行移動と拡縮だけを表す行列。回転は含めない。
function displayMatrix(p) {
  const matrix = new T.Matrix4().compose(p.root.position, new T.Quaternion(), p.root.scale);
  if (p.root.parent) matrix.premultiply(p.root.parent.matrixWorld);
  return matrix;
}

export function geometry(p, ids, withSkin = false) {
  p.scene.updateMatrixWorld(true);
  p.root.updateMatrixWorld(true);

  // 表示用の平行移動と拡縮だけを外し、回転は残す。
  const removeDisplay = displayMatrix(p).invert();

  let totalVertices = 0;
  return selectParts(p, ids).map(({ id, name, mesh }) => {
    if (mesh.isInstancedMesh || mesh.isBatchedMesh) {
      throw new Error(`「${name}」はインスタンス化または一括描画のメッシュのため、検査に対応していません。`);
    }
    const attribute = mesh.geometry?.getAttribute('position');
    if (!attribute) throw new Error(`「${name}」に頂点位置がありません。`);

    const vertexCount = attribute.count;
    totalVertices += vertexCount;
    if (totalVertices > MAX_VERTICES) throw new Error('検査対象の頂点数が上限を超えています。');

    const matrix = new T.Matrix4().multiplyMatrices(removeDisplay, mesh.matrixWorld);
    const positions = new Float32Array(vertexCount * 3);
    const vertex = new T.Vector3();
    for (let i = 0; i < vertexCount; i += 1) {
      mesh.getVertexPosition(i, vertex).applyMatrix4(matrix);
      if (!Number.isFinite(vertex.x + vertex.y + vertex.z)) {
        throw new Error(`「${name}」に不正な頂点位置があります。`);
      }
      vertex.toArray(positions, i * 3);
    }

    return {
      id,
      name,
      p: positions,
      index: readIndex(mesh, name, vertexCount, matrix.determinant() < 0),
      uv: readUv(mesh.geometry.getAttribute('uv'), vertexCount),
      ...(withSkin ? { skin: readSkin(mesh, vertexCount) } : {}),
    };
  });
}

/* ---------- 視点 ---------- */

function checkView({ yaw, pitch, focus, span }) {
  const valid =
    Number.isFinite(yaw) &&
    Number.isFinite(pitch) &&
    Array.isArray(focus) &&
    focus.length === 3 &&
    focus.every(Number.isFinite) &&
    Number.isFinite(span) &&
    span > 0;
  if (!valid) throw new Error('視点の指定が不正です。');
}

function viewDirection(yaw, pitch) {
  const y = T.MathUtils.degToRad(yaw);
  const x = T.MathUtils.degToRad(T.MathUtils.clamp(pitch, -MAX_PITCH, MAX_PITCH));
  return new T.Vector3(Math.sin(y) * Math.cos(x), Math.sin(x), Math.cos(y) * Math.cos(x));
}

export function view(p) {
  const focus = p.orbit.target.clone();
  const direction = p.cam.position.clone().sub(focus).normalize();
  return {
    yaw: T.MathUtils.radToDeg(Math.atan2(direction.x, direction.z)),
    pitch: T.MathUtils.radToDeg(Math.asin(T.MathUtils.clamp(direction.y, -1, 1))),
    focus: focus.toArray(),
    span: (p.cam.top - p.cam.bottom) / p.cam.zoom,
  };
}

export function applyView(p, v) {
  checkView(v);
  const { cam, orbit } = p;
  const { enableDamping, autoRotate } = orbit;
  const distance = cam.position.distanceTo(orbit.target) || CAMERA_DISTANCE;

  try {
    // 残っている慣性を消してから視点を設定する。
    orbit.enableDamping = false;
    orbit.autoRotate = false;
    orbit.update();

    orbit.target.fromArray(v.focus);
    cam.position.copy(orbit.target).addScaledVector(viewDirection(v.yaw, v.pitch), distance);
    cam.zoom = (cam.top - cam.bottom) / v.span;
    cam.lookAt(orbit.target);
    cam.updateProjectionMatrix();
    orbit.update();
    cam.updateMatrixWorld(true);
  } finally {
    orbit.enableDamping = enableDamping;
    orbit.autoRotate = autoRotate;
    p.dirty = true;
  }
}

/* ---------- 撮影 ---------- */

// 一時的な変更を記録し、逆順で元に戻す。
function createChanges() {
  const undo = [];
  return {
    set(object, key, value) {
      const previous = object[key];
      undo.push(() => {
        object[key] = previous;
      });
      object[key] = value;
    },
    copy(target, value) {
      const previous = target.clone();
      undo.push(() => target.copy(previous));
      target.copy(value);
    },
    restore() {
      while (undo.length) undo.pop()();
    },
  };
}

function createCamera(p, { yaw, pitch, focus, span }) {
  const camera = new T.OrthographicCamera().copy(p.cam, false);
  const target = new T.Vector3().fromArray(focus);
  const half = span / 2;
  camera.view = null;
  camera.zoom = 1;
  camera.left = -half;
  camera.right = half;
  camera.top = half;
  camera.bottom = -half;
  camera.near = 0.01;
  camera.far = CAMERA_DISTANCE * 2;
  camera.position.copy(target).addScaledVector(viewDirection(yaw, pitch), CAMERA_DISTANCE);
  camera.lookAt(target);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  return camera;
}

// geometry() と同じ座標の [x, y, z, 距離mm] を、shoot() の画像上の位置へ変換する。
export function projectHeat(p, view, heat, size = 512) {
  checkView(view);
  const pixels = outputSize(size);
  p.scene.updateMatrixWorld(true);

  const camera = createCamera(p, view);
  const display = displayMatrix(p);
  const point = new T.Vector3();
  const result = [];
  for (const [x, y, z, distanceMm] of heat) {
    point.set(x, y, z).applyMatrix4(display).project(camera);
    // 不正な値も、この比較で除かれる。
    if (!(Math.abs(point.x) <= 1 && Math.abs(point.y) <= 1)) continue;
    result.push([((point.x + 1) / 2) * pixels, ((1 - point.y) / 2) * pixels, distanceMm]);
  }
  return result;
}

function createGridTexture() {
  const size = 512;
  const cells = 8;
  const cell = size / cells;
  const { canvas, context } = createCanvas(size);

  for (let y = 0; y < cells; y += 1) {
    for (let x = 0; x < cells; x += 1) {
      context.fillStyle = (x + y) % 2 ? '#8fb4d9' : '#f4f4f4';
      context.fillRect(x * cell, y * cell, cell, cell);
    }
  }
  context.strokeStyle = '#1d3557';
  context.lineWidth = 3;
  context.beginPath();
  for (let i = 1; i < cells; i += 1) {
    context.moveTo(i * cell, 0);
    context.lineTo(i * cell, size);
    context.moveTo(0, i * cell);
    context.lineTo(size, i * cell);
  }
  context.stroke();
  context.strokeStyle = '#d62828';
  context.lineWidth = 12;
  context.strokeRect(0, 0, size, size);

  const texture = new T.CanvasTexture(canvas);
  texture.colorSpace = T.SRGBColorSpace;
  texture.wrapS = T.RepeatWrapping;
  texture.wrapT = T.RepeatWrapping;
  texture.repeat.set(4, 4);
  return texture;
}

function createAlbedoMaterial(source) {
  const material = new T.MeshBasicMaterial({ toneMapped: false, fog: false });
  if (source.color?.isColor) material.color.copy(source.color);
  for (const key of ALBEDO_KEYS) {
    if (source[key] !== undefined) material[key] = source[key];
  }
  return material;
}

// 照明を使わない一時的なマテリアルを用意し、破棄できるよう resources に記録する。
function createFlatMaterials(p, mode, resources) {
  const cache = new Map();
  const track = (resource) => {
    resources.push(resource);
    return resource;
  };
  const cached = (key, create) => {
    if (!cache.has(key)) cache.set(key, track(create()));
    return cache.get(key);
  };
  const solid = (color, map = null) =>
    new T.MeshBasicMaterial({
      color,
      map,
      side: T.DoubleSide,
      toneMapped: false,
      fog: false,
    });

  const hidden = () => cached('hidden', () => new T.MeshBasicMaterial({ visible: false }));
  const gridTexture = () =>
    cached('texture', () => {
      const texture = createGridTexture();
      texture.anisotropy = Math.min(8, p.r.capabilities.getMaxAnisotropy());
      return texture;
    });

  const replace = (source, hasUv) => {
    if (!source || source.visible === false || isOutline(source)) return hidden();
    if (mode === 'mask') return cached('mask', () => solid(0x000000));
    if (mode === 'normal' || mode === 'relief') return cached(source, () => normalView(source, mode));
    if (mode === 'albedo') return cached(source, () => createAlbedoMaterial(source));
    if (!hasUv) return cached('missing', () => solid(0xd8a0c8));
    return cached('grid', () => solid(0xffffff, gridTexture()));
  };

  return (mesh) => {
    const source = colorMaterial(mesh);
    const uv = mesh.geometry.getAttribute('uv');
    const position = mesh.geometry.getAttribute('position');
    const hasUv = Boolean(uv && position && uv.count >= position.count);
    return Array.isArray(source)
      ? source.map((material) => replace(material, hasUv))
      : replace(source, hasUv);
  };
}

function prepareObjects(p, mode, ids, changes, resources) {
  const inRoot = new Set();
  p.root.traverse((object) => inRoot.add(object));

  const selected = Array.isArray(ids)
    ? new Set(selectParts(p, ids).map((part) => part.mesh))
    : null;
  const geometries = new Set([...(selected ?? [])].map((mesh) => mesh.geometry));
  const override = { clay: p.clay, wire: p.wire }[mode];
  const flat = FLAT_MODES.includes(mode) ? createFlatMaterials(p, mode, resources) : null;
  const meshesOnly = mode !== 'albedo' && FLAT_MODES.includes(mode);
  const reveal = [];

  p.scene.traverse((object) => {
    if (!isRenderable(object)) return;
    const outline = object.isMesh && isOutlineMesh(object);
    let shown = inRoot.has(object) && !(outline && (override || flat));
    if (meshesOnly && !object.isMesh) shown = false;

    if (shown && selected) {
      shown = outline
        ? selected.has(object.parent) || geometries.has(object.geometry)
        : selected.has(object);
      if (shown) reveal.push(object);
    }

    // visible と違い、レイヤーなら子の表示に影響しない。
    if (!shown) changes.set(object.layers, 'mask', 0);
    else if (object.isMesh) {
      const material = flat ? flat(object) : (override ?? colorMaterial(object));
      changes.set(object, 'material', material);
    }
  });

  for (const object of reveal) {
    for (let node = object; node; node = node.parent) {
      if (!node.visible) changes.set(node, 'visible', true);
      if (node === p.root) break;
    }
  }
  if (p.helper) changes.set(p.helper, 'visible', false);
}

const lightRoots = (source) => [source].flat().filter(Boolean);

function lightsIn(source) {
  const lights = new Set();
  for (const root of lightRoots(source)) {
    root.traverse((object) => {
      if (object.isLight) lights.add(object);
    });
  }
  return [...lights];
}

function toLocal(object, worldPosition) {
  return object.parent ? object.parent.worldToLocal(worldPosition) : worldPosition;
}

function prepareToonLights(p, setting, camera, changes) {
  const rig = p.toonRig;
  const rotation = camera.quaternion.clone();
  if (rig.parent) {
    rotation.premultiply(rig.parent.getWorldQuaternion(new T.Quaternion()).invert());
  }
  changes.copy(rig.position, toLocal(rig, new T.Vector3()));
  changes.copy(rig.quaternion, rotation);

  for (const light of lightsIn(rig)) {
    if (light.isDirectionalLight) {
      changes.copy(light.position, new T.Vector3().fromArray(setting.position));
      changes.set(light, 'intensity', setting.key);
    } else if (light.isHemisphereLight) {
      changes.set(light, 'intensity', setting.fill);
    }
  }
}

function prepareNormalLights(p, name, camera, changes) {
  if (name === 'normal') return;
  const setting = LIGHTS[name];
  const keyRatio = setting.key / LIGHTS.normal.key;
  const fillRatio = setting.fill / LIGHTS.normal.fill;
  const lights = lightsIn(p.normalLights);

  if (name === 'left' || name === 'right') {
    const [key] = lights
      .filter((light) => light.isDirectionalLight)
      .sort((a, b) => b.intensity - a.intensity);
    if (!key) return;
    const position = new T.Vector3()
      .fromArray(setting.position)
      .applyQuaternion(camera.quaternion)
      .add(key.target.getWorldPosition(new T.Vector3()));
    changes.copy(key.position, toLocal(key, position));
    return;
  }

  for (const light of lights) {
    const isFill = light.isAmbientLight || light.isHemisphereLight || light.isLightProbe;
    changes.set(light, 'intensity', light.intensity * (isFill ? fillRatio : keyRatio));
  }
  changes.set(p.scene, 'environmentIntensity', p.scene.environmentIntensity * fillRatio);
}

function prepareLights(p, mode, name, camera, changes) {
  const useToon = Boolean(p.useMToon && mode === 'color' && p.toonRig);
  for (const root of lightRoots(p.normalLights)) changes.set(root, 'visible', !useToon);
  if (p.toonRig) changes.set(p.toonRig, 'visible', useToon);

  if (useToon) prepareToonLights(p, LIGHTS[name], camera, changes);
  else prepareNormalLights(p, name, camera, changes);
}

// 法線マップの強さを 0 にする。効き目を、ある・なしの差で確かめるために使う。
function flattenNormals(p, changes) {
  const done = new Set();
  for (const { mesh } of parts(p)) {
    for (const material of [colorMaterial(mesh)].flat()) {
      if (!material?.normalMap || !material.normalScale || done.has(material)) continue;
      done.add(material);
      changes.copy(material.normalScale, new T.Vector2(0, 0));
    }
  }
}

// 描画先の設定。使い回すときの照合にも使う。
const targetSettings = (renderer) => ({
  colorSpace: T.SRGBColorSpace,
  internalFormat: 'RGBA8',
  samples: Math.min(4, renderer.capabilities.maxSamples),
  generateMipmaps: false,
});

function createTarget(renderer, size) {
  const target = new T.WebGLRenderTarget(size, size, targetSettings(renderer));
  // 本画面と同じく、シェーダー側でトーンマッピングとsRGB変換を行わせる。
  // RGBA8を明示し、書き込み時の二重変換を防ぐ。
  target.isXRRenderTarget = true;
  return target;
}

function toCanvas(pixels, size) {
  const stride = size * 4;
  const { canvas, context } = createCanvas(size);
  const image = context.createImageData(size, size);
  for (let y = 0; y < size; y += 1) {
    const start = (size - 1 - y) * stride;
    image.data.set(pixels.subarray(start, start + stride), y * stride);
  }
  for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
  context.putImageData(image, 0, 0);
  return canvas;
}

function readTarget(renderer, target) {
  const size = target.width;
  const pixels = new Uint8Array(size * size * 4);
  renderer.readRenderTargetPixels(target, 0, 0, size, size, pixels);
  return toCanvas(pixels, size);
}

// 高速撮影用の描画先を、レンダラーごとに上限付きで保管する。
const pools = new WeakMap();

// 解決先の色と深度、MSAAの色と深度（各4バイト）を合わせた概算。
const targetBytes = (target) => target.width * target.height * 8 * (1 + target.samples);

// 空きVRAMは取得できないため、端末の区分による上限と、実際に使った描画先の大きさから控えめに決める。
const classBudget = () =>
  (navigator.deviceMemory ?? 4) <= 4 ? POOL_BYTES_LOW : POOL_BYTES;

const poolBudget = (pool) => Math.min(classBudget(), (pool.observed || Infinity) * 2);

const poolBytes = (pool) =>
  [...pool.entries].reduce((sum, entry) => sum + targetBytes(entry.target), 0);

function discardTarget(pool, entry) {
  pool.entries.delete(entry);
  entry.target.dispose();
}

function discardIdle(pool) {
  for (const entry of [...pool.entries]) {
    if (!entry.busy) discardTarget(pool, entry);
  }
  if (!pool.entries.size) pool.observed = 0;
}

function getPool(renderer) {
  let pool = pools.get(renderer);
  if (pool) return pool;
  pool = { entries: new Set(), timer: 0, observed: 0 };
  pools.set(renderer, pool);
  // 使用中のものは印だけ付け、返却時に破棄する。
  renderer.domElement.addEventListener('webglcontextlost', () => {
    for (const entry of pool.entries) entry.lost = true;
    clearTimeout(pool.timer);
    discardIdle(pool);
  });
  return pool;
}

// 上限に収まるまで、使われていない描画先を古い順に破棄する。
function trimPool(pool, extraBytes = 0, extraCount = 0) {
  let bytes = extraBytes + poolBytes(pool);
  for (const entry of [...pool.entries]) {
    if (bytes <= poolBudget(pool) && pool.entries.size + extraCount <= POOL_MAX_TARGETS) return;
    if (entry.busy) continue;
    bytes -= targetBytes(entry.target);
    discardTarget(pool, entry);
  }
}

function acquireTarget(renderer, size) {
  const pool = getPool(renderer);
  const key = JSON.stringify([size, targetSettings(renderer)]);
  clearTimeout(pool.timer);
  const idle = [...pool.entries].find((entry) => !entry.busy && entry.key === key);
  if (idle) {
    idle.busy = true;
    return { entry: idle, hit: true };
  }
  const target = createTarget(renderer, size);
  pool.observed = Math.max(pool.observed, targetBytes(target));
  trimPool(pool, targetBytes(target), 1);
  const entry = { key, target, busy: true, lost: false };
  pool.entries.add(entry);
  return { entry, hit: false };
}

function releaseTarget(renderer, entry, reusable) {
  const pool = getPool(renderer);
  entry.busy = false;
  pool.entries.delete(entry);
  if (reusable && !entry.lost) pool.entries.add(entry);
  else entry.target.dispose();
  trimPool(pool);
  clearTimeout(pool.timer);
  if (pool.entries.size) pool.timer = setTimeout(discardIdle, POOL_IDLE_MS, pool);
}

// 報告用。値は描画先の寸法からの概算で、実際のVRAM使用量や空き容量ではない。
export function targetMemory(panels) {
  const renderers = new Set(panels.map((p) => p?.r).filter(Boolean));
  const used = [...renderers].map((renderer) => pools.get(renderer)).filter(Boolean);
  const sum = (read) => used.reduce((total, pool) => total + read(pool), 0);
  return {
    estimated: true,
    deviceMemoryGB: navigator.deviceMemory ?? null,
    targets: sum((pool) => pool.entries.size),
    bytes: sum(poolBytes),
    largestBytes: Math.max(0, ...used.map((pool) => pool.observed)),
    budgetBytes: sum(poolBudget) || classBudget(),
  };
}

// 読み取りを開始する。完了は待たず、呼び出し元が先に画面の状態を戻せるようにする。
function startRead(renderer, target) {
  const size = target.width;
  const pixels = new Uint8Array(size * size * 4);
  if (typeof renderer.readRenderTargetPixelsAsync !== 'function') {
    renderer.readRenderTargetPixels(target, 0, 0, size, size, pixels);
    return { pixels, done: null };
  }
  const done = renderer.readRenderTargetPixelsAsync(target, 0, 0, size, size, pixels);
  // 待つ前に別の処理が失敗しても、未処理の拒否にしない。
  done.catch(() => {});
  // 待機中の同期読み取りを妨げないよう、読み取り用バッファの束縛を外す。
  const gl = renderer.getContext();
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  return { pixels, done };
}

async function finishRead(renderer, done) {
  const canvas = renderer.domElement;
  let onLost;
  const lost = new Promise((_, reject) => {
    onLost = () => reject(new Error(CONTEXT_LOST));
    canvas.addEventListener('webglcontextlost', onLost);
  });
  try {
    await Promise.race([done, lost]);
  } catch (error) {
    throw error ?? new Error('描画結果を読み取れませんでした。');
  } finally {
    canvas.removeEventListener('webglcontextlost', onLost);
  }
  if (renderer.getContext().isContextLost()) throw new Error(CONTEXT_LOST);
}

// 指定を確かめ、撮影に使う値をまとめる。
function checkShot(p, options) {
  const { yaw, pitch, focus, span, mode = 'color', light = 'normal', ids = null, size = 512, flatNormals = false } = options;
  checkView({ yaw, pitch, focus, span });
  if (!MODES.includes(mode)) throw new Error(`表示方法「${mode}」には対応していません。`);
  if (!Object.hasOwn(LIGHTS, light)) throw new Error(`照明「${light}」には対応していません。`);

  const renderer = p.r;
  if (renderer.getContext().isContextLost()) {
    throw new Error(CONTEXT_LOST);
  }

  const finalSize = outputSize(size);
  // 線が細くならないよう、ワイヤー表示は等倍で描画する。
  const scale = mode === 'wire' ? 1 : 2;
  const renderSize = Math.min(finalSize * scale, renderer.capabilities.maxTextureSize);
  return {
    renderer,
    finalSize,
    renderSize,
    angle: { yaw, pitch, focus, span },
    mode,
    light,
    ids,
    flatNormals,
  };
}

// 描画と読み取りの開始までを同期で行い、画面の状態を必ず戻してから返す。
function renderShot(p, shot, acquire, read) {
  const { renderer, angle, mode, light, ids, flatNormals } = shot;
  const previousTarget = renderer.getRenderTarget();
  const previousFace = renderer.getActiveCubeFace();
  const previousLevel = renderer.getActiveMipmapLevel();
  const changes = createChanges();
  const resources = [];

  try {
    p.scene.updateMatrixWorld(true);
    const camera = createCamera(p, angle);
    if (flatNormals) flattenNormals(p, changes);
    prepareObjects(p, mode, ids, changes, resources);
    prepareLights(p, mode, light, camera, changes);
    changes.set(p.scene, 'background', new T.Color(0xffffff));
    changes.set(p.scene, 'overrideMaterial', null);
    changes.set(renderer, 'autoClear', true);

    const target = acquire();
    renderer.setRenderTarget(target);
    renderer.render(p.scene, camera);
    return read(target);
  } finally {
    changes.restore();
    p.scene.updateMatrixWorld(true);
    renderer.setRenderTarget(previousTarget, previousFace, previousLevel);
    for (const resource of resources) resource.dispose();
    if (renderer.shadowMap.enabled) renderer.shadowMap.needsUpdate = true;
  }
}

function fitCanvas(rendered, finalSize) {
  if (rendered.width === finalSize) return rendered;
  const { canvas, context } = createCanvas(finalSize);
  context.drawImage(rendered, 0, 0, finalSize, finalSize);
  return canvas;
}

export function shoot(p, options) {
  const shot = checkShot(p, options);
  const { renderer, renderSize, finalSize } = shot;
  let target = null;
  let rendered;
  const acquire = () => {
    target = createTarget(renderer, renderSize);
    return target;
  };
  try {
    rendered = renderShot(p, shot, acquire, () => readTarget(renderer, target));
  } finally {
    target?.dispose();
  }
  return fitCanvas(rendered, finalSize);
}

// shoot() と同じ画像を、描画先の使い回しと非同期の読み取りで作る。
export async function shootAsync(p, options, record = null) {
  const shot = checkShot(p, options);
  const { renderer, renderSize, finalSize } = shot;
  const { root } = p;
  let lease = null;
  let reusable = false;
  let pixels;
  const acquire = () => {
    lease = acquireTarget(renderer, renderSize);
    return lease.entry.target;
  };
  try {
    const read = renderShot(p, shot, acquire, (target) => startRead(renderer, target));
    if (read.done) await finishRead(renderer, read.done);
    pixels = read.pixels;
    reusable = true;
  } finally {
    if (lease) releaseTarget(renderer, lease.entry, reusable);
  }
  record?.(lease.hit ? 'poolHit' : 'poolMiss', 0);
  if (p.root !== root) throw new Error('撮影中にモデルが切り替わったため、中止しました。');
  return fitCanvas(toCanvas(pixels, renderSize), finalSize);
}

/* ---------- 設定画 ---------- */

export function artwork(p, size) {
  const image = p.stage.querySelector('img');
  if (!image?.complete || !image.naturalWidth || !image.naturalHeight) {
    throw new Error('比較用の画像が読み込まれていません。');
  }

  const clipPath = image.style.clipPath || getComputedStyle(image).clipPath;
  const isHalf = Boolean(clipPath && clipPath !== 'none');
  const sourceWidth = isHalf ? image.naturalWidth / 2 : image.naturalWidth;
  const sourceHeight = image.naturalHeight;
  const sourceX = isHalf && p.sourceIndex !== 5 ? sourceWidth : 0;

  const finalSize = outputSize(size);
  const scale = Math.min(finalSize / sourceWidth, finalSize / sourceHeight);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  const { canvas, context } = createCanvas(finalSize);
  context.drawImage(
    image,
    sourceX,
    0,
    sourceWidth,
    sourceHeight,
    (finalSize - width) / 2,
    (finalSize - height) / 2,
    width,
    height,
  );
  return canvas;
}
