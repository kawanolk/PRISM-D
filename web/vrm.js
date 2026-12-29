// VRMを開き、画面で情報を見たり、表情・目線・揺れを動かしたりする。一括検査の計算は inspection-vrm.js にある。
import * as T from 'three';
import { VRMLoaderPlugin, VRMSpringBoneLoaderPlugin, VRMUtils } from './vendor/three-vrm/three-vrm.module.js';
import { describeVrm, readGlb, vrmVersion } from './inspection-vrm-rules.js';

// extended: false は、板や内側の当たりを知らないアプリと同じ読み方にする。
export function withVRM(loader, { extended = true } = {}) {
  return loader.register((parser) => new VRMLoaderPlugin(parser, extended ? {} : {
    springBonePlugin: new VRMSpringBoneLoaderPlugin(parser, { useExtendedColliders: false }),
  }));
}

/** 画面用に開く。VRMの情報が無いファイルは vrm が null になり、ふつうのモデルとして表示する。 */
export async function openVRM(loader, bytes) {
  const { json } = readGlb(bytes);
  const gltf = await withVRM(loader).parseAsync(bytes, '');
  const vrm = gltf.userData.vrm ?? null;
  if (vrm && vrmVersion(json) === '0.x') {
    VRMUtils.rotateVRM0(vrm);
    vrm.scene.updateMatrixWorld(true);
    vrm.springBoneManager?.reset();
  }
  const avatar = { scene: gltf.scene, vrm, bytes, info: describeVrm(json) };
  avatar.control = (panel) => new VrmControl(panel, avatar);
  return avatar;
}

const STYLE = `
.vrmPanel { position: absolute; z-index: 5; top: 8px; right: 8px; bottom: 8px; width: min(330px, calc(100% - 16px)); overflow: auto;
  padding: 10px 14px 14px; border: 1px solid #ccd2e2; border-radius: 8px; background: rgb(255 255 255 / 95%); color: #252b3d;
  font-size: 12.5px; line-height: 1.55; text-align: left; box-shadow: 0 6px 20px rgb(30 40 80 / 18%); }
.vrmPanel[hidden] { display: none; }
.vrmPanel h4 { margin: 14px 0 5px; font-size: 13px; }
.vrmPanel h4:first-child { margin-top: 0; }
.vrmPanel dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 2px 12px; margin: 0; }
.vrmPanel dt { color: #667089; }
.vrmPanel dd { margin: 0; overflow-wrap: anywhere; }
.vrmPanel .note { margin: 4px 0; padding: 5px 8px; border-radius: 5px; background: #fff3d6; color: #6b4a00; }
.vrmPanel label { width: auto; height: auto; padding: 0; border: 0; background: none; color: inherit; font-size: inherit; display: grid; grid-template-columns: 96px minmax(0, 1fr) 40px; gap: 8px; align-items: center; margin: 3px 0; }
.vrmPanel label.check { grid-template-columns: auto 1fr; justify-content: start; }
.vrmPanel input[type=range] { width: 100%; min-width: 0; }
.vrmPanel output { text-align: right; font-variant-numeric: tabular-nums; }
.vrmPanel button { padding: 4px 10px; border: 1px solid #b9c1d6; border-radius: 5px; background: #f4f6fb; color: inherit; cursor: pointer; font: inherit; }
.vrmPanel details summary { cursor: pointer; }
.vrmPanel ul { margin: 4px 0; padding-left: 18px; }
`;

function element(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

function addStyle() {
  if (document.getElementById('vrmStyle')) return;
  document.head.append(element('style', { id: 'vrmStyle', textContent: STYLE }));
}

/** 1つの欄に開いたVRMの操作。欄(panel)の root は表示用に拡大縮小した入れ物。 */
export class VrmControl {
  constructor(panel, { vrm, bytes, info }) {
    this.panel = panel;
    this.vrm = vrm;
    this.bytes = bytes;
    this.info = info;
    this.swaying = false;
    this.holds = 0;
    this.last = 0;
    addStyle();
    this.button = element('button', { type: 'button', textContent: 'VRM', title: '作者・許可・骨・表情・目線・揺れ' });
    this.button.setAttribute('aria-pressed', 'false');
    this.button.classList.add('vrmButton');
    this.button.onclick = () => this.toggle();
    this.box = element('div', { className: 'vrmPanel', hidden: true });
    this.box.addEventListener('wheel', (event) => event.stopPropagation(), { passive: true });
    this.fill();
    panel.el.querySelector('.modes').append(this.button);
    panel.stage.append(this.box);
  }

  get rows() {
    return [`VRM ${this.info.version ?? 'の情報なし'}`, this.info.authors.join('、') || '作者名なし'];
  }

  toggle(open = this.box.hidden) {
    this.box.hidden = !open;
    this.button.classList.toggle('on', open);
    this.button.setAttribute('aria-pressed', String(open));
  }

  dispose() {
    this.button.remove();
    this.box.remove();
    this.vrm = this.bytes = null;
  }

  // 表示の拡大縮小を外し、元の大きさで動かす。当たりの太さはモデルの大きさに合わせて変わらないため、縮めたまま計算すると形が違ってしまう。
  atRealSize(run) {
    const { root } = this.panel;
    const scale = root.scale.clone();
    const position = root.position.clone();
    root.scale.setScalar(1);
    root.position.set(0, 0, 0);
    root.updateMatrixWorld(true);
    try {
      run();
    } finally {
      root.scale.copy(scale);
      root.position.copy(position);
      root.updateMatrixWorld(true);
      this.panel.dirty = true;
    }
  }

  // 揺れ以外(表情・目線・骨の追従)だけを、画面に反映する。
  settle() {
    const { vrm } = this;
    this.atRealSize(() => {
      vrm.lookAt?.update(0);
      vrm.expressionManager?.update();
      vrm.humanoid?.update();
      vrm.nodeConstraintManager?.update();
    });
  }

  hold() {
    this.holds += 1;
  }

  release() {
    this.holds = Math.max(0, this.holds - 1);
  }

  setSwaying(on) {
    this.swaying = Boolean(on);
    this.last = 0;
    if (this.swayBox) this.swayBox.checked = this.swaying;
    this.panel.dirty = true;
  }

  resetSprings() {
    this.atRealSize(() => {
      this.vrm.springBoneManager?.reset();
      this.vrm.nodeConstraintManager?.update();
    });
  }

  // 毎コマ呼ばれる。検査中とダイアログを開いている間は止め、同じ形で比べられるようにする。
  tick(now) {
    if (!this.swaying || this.holds || document.querySelector('dialog[open]')) {
      this.last = 0;
      return;
    }
    const delta = this.last ? Math.min((now - this.last) / 1000, 0.05) : 1 / 60;
    this.last = now;
    if (delta > 0) this.atRealSize(() => this.vrm.update(delta));
  }

  slider(label, min, max, step, value, apply, show = (number) => number.toFixed(2)) {
    const output = element('output', { textContent: show(value) });
    const input = element('input', { type: 'range', min, max, step });
    input.value = value;
    input.oninput = () => {
      output.textContent = show(Number(input.value));
      apply(Number(input.value));
      this.settle();
    };
    return { input, row: element('label', {}, element('span', { textContent: label }), input, output) };
  }

  fill() {
    const { info, vrm } = this;
    const add = (...nodes) => this.box.append(...nodes);
    const heading = (text) => add(element('h4', { textContent: text }));
    const list = (rows) => element('dl', {}, ...rows.flatMap(([key, value]) => [
      element('dt', { textContent: key }), element('dd', { textContent: value }),
    ]));

    heading(info.version ? `VRM ${info.version}` : 'VRM の情報なし');
    for (const note of info.notes) add(element('p', { className: 'note', textContent: note }));
    if (!info.version) return;
    add(list([['名前', info.title || '記入なし'], ['作者', info.authors.join('、') || '記入なし'], ...info.rows]));
    heading('許可');
    add(list(info.permissions.map(([label, value, implied]) => [label, implied && value !== '記入なし' ? `${value}(記入なし)` : value])));

    heading(`人型の骨　${info.bones.length}本`);
    if (info.missingBones.length) add(element('p', { className: 'note', textContent: `必須の骨がありません: ${info.missingBones.join('、')}` }));
    add(element('details', {}, element('summary', { textContent: '骨の対応を見る' }), list(info.bones.map(({ name, node }) => [name, node]))));
    if (!vrm) {
      add(element('p', { className: 'note', textContent: 'VRM として読み込めなかったため、表情・目線・揺れは動かせません。' }));
      return;
    }

    const manager = vrm.expressionManager;
    const expressions = manager?.expressions ?? [];
    heading(`表情　${expressions.length}種類`);
    if (expressions.length) {
      const labels = new Map(info.expressions.map(({ name, label }) => [name, label]));
      const sliders = expressions.map(({ expressionName }) => this.slider(
        labels.get(expressionName) ?? expressionName, 0, 1, 0.01, 0, (value) => manager.setValue(expressionName, value),
      ));
      const clear = element('button', { type: 'button', textContent: '表情を戻す' });
      clear.onclick = () => sliders.forEach(({ input }) => {
        input.value = 0;
        input.oninput();
      });
      add(...sliders.map(({ row }) => row), clear);
    }

    heading(`目線　${info.lookAt ?? 'なし'}`);
    if (vrm.lookAt) {
      vrm.lookAt.autoUpdate = false;
      const degrees = (number) => `${number}°`;
      const yaw = this.slider('左右', -90, 90, 1, 0, (value) => { vrm.lookAt.yaw = value; }, degrees);
      const pitch = this.slider('上下', -60, 60, 1, 0, (value) => { vrm.lookAt.pitch = value; }, degrees);
      const front = element('button', { type: 'button', textContent: '正面を見る' });
      front.onclick = () => [yaw, pitch].forEach(({ input }) => {
        input.value = 0;
        input.oninput();
      });
      add(yaw.row, pitch.row, front);
    }

    const { chains, joints, colliders, groups } = info.springs;
    heading('揺れ');
    add(list([['束', `${chains}`], ['骨', `${joints}`], ['当たり', `${colliders}(${groups}組)`]]));
    if (vrm.springBoneManager) {
      this.swayBox = element('input', { type: 'checkbox' });
      this.swayBox.onchange = () => this.setSwaying(this.swayBox.checked);
      const reset = element('button', { type: 'button', textContent: '揺れを初期化' });
      reset.onclick = () => this.resetSprings();
      add(element('label', { className: 'check' }, this.swayBox, element('span', { textContent: '揺れを動かす' })), reset);
      add(element('p', { textContent: info.version === '0.x'
        ? '0.x は、向きを合わせたときに一度初期化しています。開いた直後の崩れは、一括検査の「揺れの安定」で確かめてください。'
        : '入れると、初期化せずに、読み込んだ直後の状態から動きます。一括検査の間は止まります。' }));
    }
  }
}
