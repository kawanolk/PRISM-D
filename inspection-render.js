import * as T from 'three';

const MAX_VERTICES = 10_000_000;
const MAX_INDICES = 60_000_000;
const MIN_SIZE = 256;
const MAX_SIZE = 800;
const CAMERA_DISTANCE = 10;
const MAX_PITCH = 89.99;
const MODES = ['color', 'clay', 'wire'];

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

export function geometry(p, ids) {
  p.scene.updateMatrixWorld(true);
  p.root.updateMatrixWorld(true);

  // 表示用の平行移動と拡縮だけを外し、回転は残す。
  const removeDisplay = new T.Matrix4().compose(
    p.root.position,
    new T.Quaternion(),
    p.root.scale,
  );
  if (p.root.parent) removeDisplay.premultiply(p.root.parent.matrixWorld);
  removeDisplay.invert();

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

function prepareObjects(p, mode, ids, changes) {
  const inRoot = new Set();
  p.root.traverse((object) => inRoot.add(object));

  const selected = Array.isArray(ids)
    ? new Set(selectParts(p, ids).map((part) => part.mesh))
    : null;
  const geometries = new Set([...(selected ?? [])].map((mesh) => mesh.geometry));
  const override = { clay: p.clay, wire: p.wire }[mode];
  const reveal = [];

  p.scene.traverse((object) => {
    if (!isRenderable(object)) return;
    const outline = object.isMesh && isOutlineMesh(object);
    let shown = inRoot.has(object) && !(outline && override);

    if (shown && selected) {
      shown = outline
        ? selected.has(object.parent) || geometries.has(object.geometry)
        : selected.has(object);
      if (shown) reveal.push(object);
    }

    // visible と違い、レイヤーなら子の表示に影響しない。
    if (!shown) changes.set(object.layers, 'mask', 0);
    else if (object.isMesh) changes.set(object, 'material', override ?? colorMaterial(object));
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

function createTarget(renderer, size) {
  const target = new T.WebGLRenderTarget(size, size, {
    colorSpace: T.SRGBColorSpace,
    internalFormat: 'RGBA8',
    samples: Math.min(4, renderer.capabilities.maxSamples),
    generateMipmaps: false,
  });
  // 本画面と同じく、シェーダー側でトーンマッピングとsRGB変換を行わせる。
  // RGBA8を明示し、書き込み時の二重変換を防ぐ。
  target.isXRRenderTarget = true;
  return target;
}

function readTarget(renderer, target) {
  const size = target.width;
  const stride = size * 4;
  const pixels = new Uint8Array(stride * size);
  renderer.readRenderTargetPixels(target, 0, 0, size, size, pixels);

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

export function shoot(p, options) {
  const { yaw, pitch, focus, span, mode = 'color', light = 'normal', ids = null, size = 512 } = options;
  checkView({ yaw, pitch, focus, span });
  if (!MODES.includes(mode)) throw new Error(`表示方法「${mode}」には対応していません。`);
  if (!Object.hasOwn(LIGHTS, light)) throw new Error(`照明「${light}」には対応していません。`);

  const renderer = p.r;
  if (renderer.getContext().isContextLost()) {
    throw new Error('3D描画が停止しているため、撮影できません。');
  }

  const finalSize = outputSize(size);
  // 線が細くならないよう、ワイヤー表示は等倍で描画する。
  const scale = mode === 'wire' ? 1 : 2;
  const renderSize = Math.min(finalSize * scale, renderer.capabilities.maxTextureSize);
  const previousTarget = renderer.getRenderTarget();
  const previousFace = renderer.getActiveCubeFace();
  const previousLevel = renderer.getActiveMipmapLevel();
  const changes = createChanges();
  let target = null;
  let rendered;

  try {
    p.scene.updateMatrixWorld(true);
    const camera = createCamera(p, { yaw, pitch, focus, span });
    prepareObjects(p, mode, ids, changes);
    prepareLights(p, mode, light, camera, changes);
    changes.set(p.scene, 'background', new T.Color(0xffffff));
    changes.set(p.scene, 'overrideMaterial', null);
    changes.set(renderer, 'autoClear', true);

    target = createTarget(renderer, renderSize);
    renderer.setRenderTarget(target);
    renderer.render(p.scene, camera);
    rendered = readTarget(renderer, target);
  } finally {
    changes.restore();
    p.scene.updateMatrixWorld(true);
    renderer.setRenderTarget(previousTarget, previousFace, previousLevel);
    target?.dispose();
    if (renderer.shadowMap.enabled) renderer.shadowMap.needsUpdate = true;
  }

  if (rendered.width === finalSize) return rendered;
  const { canvas, context } = createCanvas(finalSize);
  context.drawImage(rendered, 0, 0, finalSize, finalSize);
  return canvas;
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
