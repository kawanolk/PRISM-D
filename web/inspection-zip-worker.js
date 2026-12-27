import { makeZipExport } from './inspection-report.js';

self.onmessage = async ({ data }) => {
  try {
    self.postMessage({ result: await makeZipExport(data.report, data.format) });
  } catch (error) {
    self.postMessage({ error: error?.message || 'ZIPの作成に失敗しました。' });
  }
};

// 読み込み完了を伝え、依頼元はこの通知を受けてからレポートを送る。
self.postMessage({ ready: true });
