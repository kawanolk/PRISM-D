'use strict';

const loadSurface = () => import('./inspection-surface.js');
const loadScan = () => import('./inspection-scan.js');

const loaders = new Map([
  ['surface', loadSurface],
  ['measure', loadScan],
  ['silhouette', loadScan],
  ['contacts', loadScan],
]);

self.onmessage = async ({ data }) => {
  try {
    const { kind, a, b, options } = data ?? {};
    const load = loaders.get(kind);
    if (!load) {
      throw new Error('未対応の検査種別です。');
    }

    const inspection = await load();
    const result = inspection[kind](a, b, options);
    const buffer = result?.image?.data?.buffer;

    self.postMessage(result, buffer ? [buffer] : []);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    self.postMessage({ error: `検査に失敗しました：${detail}` });
  }
};
