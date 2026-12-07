import { Sublimate } from 'sublimate';
import { mount } from './ui.js';

mount({ name: 'Sublimate', allowCancel: true, scenarios: {
  success: { title: 'Task A and task B', description: 'Behind the load balancer, either task can sign a part. The browser uses the complete URL returned by that task for its PUT.' },
  cancel: { title: 'Cancel during upload', description: 'Cancel the fixture while parts are in flight. The server aborts the multipart upload.' },
}, upload: async ({ config, file, progress, ready, signed, proof }) => {
  const uploader = new Sublimate();
  await uploader.setup({ endpoint: config.endpoint });
  // Correlate exact URLs only in this upload's memory. Publish just task, part and status.
  const issued = new Map();
  const nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url, ...args) {
    const target = new URL(url, location.href);
    if (method === 'POST' && target.origin === location.origin && target.pathname === config.endpoint + '/sign') {
      this.addEventListener('load', () => {
        if (this.status !== 200) return;
        const task = this.getResponseHeader('X-Proof-Task');
        if (task === 'A' || task === 'B') {
          const { urls } = JSON.parse(this.responseText);
          for (const { partNumber, url } of urls) issued.set(url, { task, partNumber });
          signed(task, urls.map(entry => entry.partNumber));
        }
      });
    } else if (method === 'PUT' && issued.has(target.href)) {
      const part = issued.get(target.href);
      this.addEventListener('load', () => {
        if (this.status >= 200 && this.status < 300)
          proof.accepted.push({ ...part, status: this.status });
      });
    }
    return nativeOpen.call(this, method, url, ...args);
  };
  try {
    const result = uploader.add({ name: file.name, file, progress });
    ready(() => uploader.cancel());
    await result.then(value => { proof.promiseOutcome = 'resolved'; return value; },
      error => { proof.promiseOutcome = 'rejected'; throw error; });
  } finally { XMLHttpRequest.prototype.open = nativeOpen; }
} });
