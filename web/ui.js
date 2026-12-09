import { createApp, h, onUnmounted, reactive } from 'vue';
import { fixtureInspector, serverName } from './inspector.js';
import { startTrace } from './trace.js';
import { fixtureFile, HEIGHT, WIDTH, PART_COUNT, PART_SIZE } from '../fixture.js';

const demoPurpose = new Map([
  ['sublimate', 'Sublimate uploads up to five parts at a time. It can retry a part if a request fails temporarily.'],
  ['serial-fetch', 'Serial Fetch uploads one part at a time. It waits for storage to accept each part before asking for the next link.'],
  ['ferrumist', 'Ferrumist asks for two upload links at a time. The second server signs the links for parts 5 and 6.'],
  ['rehydrate', 'Choose “Upload five parts and pause” to try switching tabs. Once five parts are saved, reopen this demo in the same browser. You can finish by uploading just the last part.'],
  ['evaporate-patched', 'This version of EvaporateJS asks for a signed link for each part of the image. The browser uploads each part using the link it receives.'],
]);

export function mount({ implementation, scenarios, scenario, upload }) {
  const autoCancel = scenario === 'cancel';
  const rehydrate = implementation.id === 'rehydrate';
  const endpoint = '/a/sublimate/api/' + scenario;
  const scope = rehydrate ? { implementation: 'rehydrate' } : {};
  const partMiB = PART_SIZE / (1024 * 1024);
  const purpose = demoPurpose.get(implementation.id);
  const environment = ['Local HTTP fixture', 'Local MinIO'].includes(window.proofEnvironment)
    ? window.proofEnvironment : 'Fargate signing research';
  const proof = reactive({ implementation: null, key: '', requestId: '', events: [], accepted: [], promiseOutcome: null, trace: [] });
  window.proof = proof;
  const state = reactive({ status: rehydrate ? 'checking' : 'idle', savedCount: 0, restoredCount: 0, progress: 0, message: '', canCancel: false, imageUrl: '', loadingImage: false });
  const file = fixtureFile();
  const sourceUrl = URL.createObjectURL(file);
  let completedConfig;
  async function loadImageLink() {
    const config = completedConfig;
    state.loadingImage = true;
    try {
      const response = await fetch(config.endpoint + '/image', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...scope, key: config.key }) });
      if (!response.ok) throw Error('Image link unavailable');
      const { url } = await response.json();
      if (!['https:', 'http:'].includes(new URL(url).protocol)) throw Error('Invalid image link');
      if (completedConfig === config) state.imageUrl = url;
    } catch {
      if (completedConfig === config) state.message = 'The upload completed, but the S3 image link is unavailable.';
    } finally {
      if (completedConfig === config) state.loadingImage = false;
    }
  }
  let run = 0;
  let cancelUpload;
  let cancellation;
  async function cancel() {
    if (!state.canCancel) return;
    state.canCancel = false;
    cancellation = Promise.resolve().then(cancelUpload);
    try { await cancellation; } catch { state.message = 'Cleanup could not be confirmed.'; }
  }
  let saved;
  let recoveryClient;
  async function findSaved() {
    state.status = 'checking';
    state.message = '';
    try {
      if (!recoveryClient) {
        const { default: Rehydrate } = await implementation.load();
        recoveryClient = new Rehydrate();
        recoveryClient.setup({ endpoint });
      }
      // Earlier demo tasks omit these fixed fixture dimensions from resume responses.
      saved = await recoveryClient.findSaved({ size: file.size, partSize: PART_SIZE });
      state.status = saved ? 'resumable' : 'idle';
      state.savedCount = saved?.parts.length ?? 0;
      state.restoredCount = state.savedCount;
      state.progress = Math.round(100 * state.savedCount / PART_COUNT);
      proof.key = saved?.key ?? '';
      proof.requestId = saved?.requestId ?? '';
      if (saved) {
        state.message = 'Recovered the multipart upload from its saved receipts.';
      }
    } catch {
      state.status = 'unavailable';
      state.message = 'Could not read the saved upload.';
    }
  }
  if (rehydrate) void findSaved();
  async function discard() {
    state.status = 'discarding';
    try {
      await recoveryClient.discard(saved);
      saved = null;
      Object.assign(state, { status: 'cancelled', savedCount: 0, restoredCount: 0, progress: 0, message: '' });
    } catch {
      state.status = 'unavailable';
      state.message = 'Could not confirm the discard. Check the saved upload again.';
    }
  }
  async function start(pauseAfterFive = false) {
    const resumed = saved;
    if (['uploading', 'paused', 'checking', 'discarding', 'unavailable'].includes(state.status)) return;
    Object.assign(proof, { implementation: null, key: '', requestId: '', events: [], accepted: [], promiseOutcome: null });
    Object.assign(state, { status: 'uploading', progress: resumed ? state.progress : 0, savedCount: resumed?.parts.length ?? 0,
      restoredCount: resumed?.parts.length ?? 0, message: '', canCancel: false, imageUrl: '', loadingImage: false });
    completedConfig = null;
    cancellation = null;
    proof.trace = [];
    const trace = startTrace(implementation.label, scenario, ++run, proof.trace);
    trace('Upload started');
    try {
      let config = resumed;
      if (!config) {
        trace('Config requested');
        const response = await fetch(endpoint + '/config', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(scope) });
        trace('Config response', { task: response.headers.get('X-Proof-Task'), status: response.status,
          requestId: response.headers.get('X-Demo-Request-Id') });
        if (!response.ok) throw Error('Config failed');
        config = await response.json();
      } else trace('Saved receipts restored');
      proof.key = config.key;
      proof.requestId = config.requestId;
      const resultKey = await upload({ config, scenario, file, proof, trace, saved: resumed,
        onSaved(number, signal) {
          state.savedCount = number;
          if (pauseAfterFive && number === PART_COUNT - 1) {
            state.progress = Math.round(100 * number / PART_COUNT);
            state.status = 'paused';
            state.message = '30 MiB saved. It is safe to close this tab. Reopen this demo in the same browser within the 45-minute session.';
            return new Promise((_, reject) => {
              signal.throwIfAborted();
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
          }
        },
        progress(ratio) {
          if (!autoCancel) state.progress = Math.round(ratio * 100);
        },
        accepted(receipt) {
          proof.accepted.push(receipt);
          if (autoCancel) {
            state.progress = Math.round(100 * proof.accepted.length / PART_COUNT);
            void cancel();
          }
        },
        signed(task, partNumbers) { proof.events.push({ type: 'signed', task, partNumbers }); },
        failure(code, partNumber, task) {
          proof.events.push({ type: 's3-error', code, partNumber, task });
          state.message = 'S3 returned ' + code + ' for part ' + partNumber + ' signed by the ' + serverName(task).toLowerCase() + '.';
        },
        ready(fn) {
          cancelUpload = () => { trace('Cancel requested'); return fn(); };
          state.canCancel = true;
          if (autoCancel && resumed?.parts.length) void cancel();
        },
      });
      if (typeof resultKey !== 'string' || !resultKey || resultKey !== config.key) {
        trace('Upload result key mismatch');
        state.message = 'The uploader returned an unexpected object key.';
        state.status = 'failed';
        return;
      }
      state.progress = 100;
      state.canCancel = false;
      completedConfig = config;
      if (resumed) {
        state.message = resumed.parts.length * partMiB + ' MiB restored. This tab uploaded ' +
          (PART_COUNT - resumed.parts.length) * partMiB + ' MiB to finish the same object.';
      }
      saved = null;
      await loadImageLink();
      state.status = 'complete';
    } catch {
      if (!proof.promiseOutcome) trace('Upload setup failed');
      if (cancellation) {
        try {
          await cancellation;
          saved = null;
          Object.assign(state, { status: 'cancelled', message: 'Upload cancelled. The unfinished image was discarded.', savedCount: 0, restoredCount: 0 });
        }
        catch { state.status = 'failed'; state.message = 'Cleanup could not be confirmed.'; }
      } else {
        state.status = 'failed';
        if (!state.message) state.message = 'The upload could not be completed.';
        if (rehydrate) {
          saved = null;
          state.message += ' Check for saved receipts before starting again.';
        }
      }
    } finally { state.canCancel = false; }
  }
  createApp({ setup() {
    onUnmounted(() => URL.revokeObjectURL(sourceUrl));
    return () => {
    const busy = ['checking', 'uploading', 'paused', 'discarding', 'unavailable'].includes(state.status);
    const remainingMiB = (PART_COUNT - state.savedCount) * partMiB;
    const assignments = new Map();
    for (const event of proof.events) {
      if (event.type !== 'signed' || !event.partNumbers.length) continue;
      if (!assignments.has(event.task)) assignments.set(event.task, new Set());
      for (const number of event.partNumbers) assignments.get(event.task).add(number);
    }
    const byNumber = numbers => [...new Set(numbers)].sort((a, b) => a - b).join(', ') || '—';
    const mixedComplete = state.status === 'complete' && proof.accepted.some(part => part.task === 'A') &&
      [1, 2, 3, 4, 5, 6].every(n => proof.accepted.some(part => part.partNumber === n && (n !== 6 || part.task === 'B')));
    return h('main', [h('div', { class: 'upload-workspace' }, [
      h('header', [h('p', { class: 'project' }, environment),
        h('h1', { 'data-testid': 'implementation', 'data-implementation': implementation.id }, implementation.label + ' upload')]),
      h('figure', { class: 'source-image' }, [
        h('img', { src: sourceUrl, 'data-testid': 'source-image', alt: 'Test card with six numbered color bands, one per upload part',
          width: WIDTH, height: HEIGHT }),
        h('figcaption', [h('strong', 'Source image'), h('span', file.name),
          h('span', WIDTH + ' × ' + HEIGHT + ' · 36 MiB · six parts')]),
      ]),
      h('div', { class: 'setup' }, [h('div', [h('label', { for: 'scenario' }, 'Scenario'),
      h('select', { id: 'scenario', value: scenario, disabled: state.status === 'uploading',
        onChange: e => {
          const params = new URLSearchParams(location.search);
          params.set('scenario', e.target.value);
          location.search = params;
        } },
        Object.entries(scenarios).map(([value, s]) => h('option', { value }, s.title)))]),
      h('div', { class: 'controls' }, [
        rehydrate && scenario === 'success' && !saved && h('button', { 'data-testid': 'handoff', disabled: busy || state.status === 'failed',
          onClick: () => start(true) }, 'Upload five parts and pause'),
        state.status === 'resumable'
          ? h('button', { 'data-testid': 'resume', onClick: () => start() },
            remainingMiB ? 'Resume last ' + remainingMiB + ' MiB' : 'Finish saved upload')
          : h('button', { 'data-testid': 'start', onClick: () => start(),
            disabled: busy || (rehydrate && state.status === 'failed') }, autoCancel ? 'Start cancellation demo' : 'Upload test image'),
        state.status === 'resumable'
          ? h('button', { class: 'secondary', onClick: discard }, 'Discard saved upload')
          : !autoCancel && h('button', { 'data-testid': 'cancel', class: 'secondary', onClick: cancel,
            disabled: !state.canCancel }, 'Cancel'),
        rehydrate && ['unavailable', 'failed'].includes(state.status) &&
          h('button', { class: 'secondary', onClick: findSaved }, 'Check saved upload'),
      ])]),
      rehydrate && !autoCancel && h('div', { class: 'receipts' }, [
        h('p', { 'data-testid': 'saved-parts', role: 'status' },
          state.savedCount + ' of ' + PART_COUNT + ' parts saved · ' + state.savedCount * partMiB + ' MiB'),
        h('ol', { 'aria-label': 'Saved part receipts' }, Array.from({ length: PART_COUNT }, (_, i) =>
          h('li', { class: i < state.savedCount ? 'saved' : '', 'aria-label':
            'Part ' + (i + 1) + (i < state.savedCount ? ' saved' : ' pending') }, String(i + 1)))),
      ]),
      h('p', { class: 'scenario-description' }, scenarios[scenario].description),
      !autoCancel && purpose && h('p', { class: 'scenario-description' }, purpose),
      h('div', { class: 'row' }, [h('label', { for: 'progress' }, 'Progress'), h('span', state.progress + '%')]),
      h('progress', { id: 'progress', 'data-testid': 'progress', max: 100, value: state.progress }),
      state.message && h('p', { role: 'status' }, state.message),
      h('table', { 'data-testid': 'tasks' }, [
        state.restoredCount > 0 && h('caption', 'Requests made by this tab'),
        h('thead', h('tr', ['Server', 'Parts it signed', 'Parts uploaded'].map(title => h('th', { scope: 'col' }, title)))),
        h('tbody', ['A', 'B'].map(task => h('tr', [h('th', { scope: 'row' }, serverName(task)),
          h('td', byNumber(assignments.get(task) ?? [])),
          h('td', byNumber(proof.accepted.filter(p => p.task === task).map(p => p.partNumber))),
        ]))),
      ]),
      mixedComplete && h('p', { class: 'result' }, 'Upload complete. The browser used links from both servers.'),
      h('dl', [h('dt', 'Status'), h('dd', { 'data-testid': 'status', 'aria-live': 'polite' }, state.status),
        h('dt', 'Upload promise'), h('dd', { 'data-testid': 'outcome' }, proof.promiseOutcome || '—'),
        h('dt', 'Object key'), h('dd', { 'data-testid': 'key' }, proof.key || '—')]),
      state.loadingImage && h('p', { role: 'status' }, 'Getting the S3 image link…'),
      state.imageUrl && h('p', { class: 'image-link' }, [
        h('a', { href: state.imageUrl, 'data-testid': 's3-image-link', target: '_blank', rel: 'noopener noreferrer' },
          'Open uploaded image in S3'), h('span', 'Opens in a new tab · valid for up to 15 minutes'),
      ]),
      state.status === 'complete' && !state.imageUrl && !state.loadingImage && h('button', { class: 'secondary',
        onClick: () => { state.message = ''; return loadImageLink(); } }, 'Get S3 image link'),
    ]), fixtureInspector(file, proof.trace, state.restoredCount)]);
  }; } }).mount('#app');
}
