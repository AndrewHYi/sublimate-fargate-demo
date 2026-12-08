import { Sublimate } from 'sublimate';
import { PART_COUNT } from '../fixture.js';
import { observeRequest } from './trace.js';
import { mount } from './ui.js';

mount({ name: 'Sublimate', allowCancel: true, scenarios: {
  success: { title: 'Task A and task B', description: 'Behind the load balancer, either task can sign a part. The browser uses the complete URL returned by that task for its PUT.' },
  cancel: { title: 'Cancel during upload', description: 'Cancel the fixture while parts are in flight. The server aborts the multipart upload.' },
}, upload: async ({ config, file, progress, ready, signed, proof, trace }) => {
  const uploader = new Sublimate();
  await uploader.setup({ endpoint: config.endpoint });
  // Correlate exact URLs only in this upload's memory.
  const issued = new Map();
  const apiRoutes = new Map(['start', 'sign', 'complete', 'abort'].map(op => [config.endpoint + '/' + op, op]));
  const nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url, ...args) {
    const target = new URL(url, location.href);
    const op = method === 'POST' && target.origin === location.origin && apiRoutes.get(target.pathname);
    if (op) {
      observeRequest(this, trace, 'API ' + op, {});
      if (op === 'sign') this.addEventListener('load', () => {
        if (this.status !== 200) return;
        const task = this.getResponseHeader('X-Proof-Task');
        if (task !== 'A' && task !== 'B') return;
        let urls;
        try { urls = JSON.parse(this.responseText).urls; } catch { return; }
        if (!Array.isArray(urls)) return;
        const partNumbers = [];
        for (const entry of urls) {
          const partNumber = entry?.partNumber;
          if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > PART_COUNT || typeof entry.url !== 'string') continue;
          issued.set(entry.url, { task, partNumber });
          partNumbers.push(partNumber);
          trace('Part URL issued', { task, part: partNumber });
        }
        signed(task, partNumbers);
      });
    } else if (method === 'PUT' && issued.has(target.href)) {
      const part = issued.get(target.href);
      observeRequest(this, trace, 'S3 PUT', { task: part.task, part: part.partNumber }, { storage: true });
      this.addEventListener('load', () => {
        if (this.status >= 200 && this.status < 300)
          proof.accepted.push({ ...part, status: this.status });
      });
    }
    return nativeOpen.call(this, method, url, ...args);
  };
  try {
    const result = uploader.add({ name: file.name, file, progress, warn: () => trace('Retry scheduled') });
    ready(() => uploader.cancel());
    await result.then(() => { proof.promiseOutcome = 'resolved'; trace('Upload promise resolved'); },
      error => { proof.promiseOutcome = 'rejected'; trace('Upload promise rejected'); throw error; });
  } finally { XMLHttpRequest.prototype.open = nativeOpen; }
} });
