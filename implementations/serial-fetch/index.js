import { PART_SIZE } from '../../fixture.js';

export async function post(endpoint, action, body, signal) {
  const response = await fetch(endpoint + '/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  if (!response.ok) throw new Error(action + ' returned HTTP ' + response.status);
  return response;
}

function newRequestId() {
  // getRandomValues also works on the demo's HTTP origins.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function notify(callback, ...args) {
  try { callback?.(...args); }
  catch (error) { globalThis.reportError?.(error); }
}

// Reference candidate for the fixture: one file per session, one sign/PUT at a time,
// part-level progress and one attempt per request.
export default class SerialFetch {
  #endpoint;
  #active;
  #accepted = 0;

  setup({ endpoint }) {
    this.#endpoint = endpoint.replace(/\/+$/, '');
  }

  count() { return this.#accepted; }

  async add(options) {
    if (!this.#endpoint) throw new Error('Call setup with an upload endpoint');
    if (this.#active) throw new Error('An upload is already active');
    if (!options.name || !options.file?.size || typeof options.file.slice !== 'function') {
      throw new TypeError('Expected a name and a nonempty file');
    }
    const endpoint = this.#endpoint;
    const controller = new AbortController();
    this.#accepted++;
    const result = Promise.resolve()
      .then(() => this.upload(endpoint, options, controller.signal))
      .finally(() => { this.#active = undefined; });
    this.#active = { controller, result };
    return result;
  }

  async cancel() {
    const active = this.#active;
    if (!active) return;
    active.controller.abort();
    try { await active.result; }
    catch (error) { if (error.name !== 'AbortError') throw error; }
  }

  async upload(endpoint, options, signal, { saved, scope = {}, checkpoint, abortOnError = () => true } = {}) {
    const { file, name } = options;
    const requestId = saved?.operationId ?? newRequestId();
    let identity = { ...scope, requestId, name };
    let startSent = false;
    let completion;
    try {
      notify(options.progress, (saved?.parts.length ?? 0) * PART_SIZE / file.size);
      signal.throwIfAborted();
      startSent = true;
      const { key, uploadId } = saved ?? await (await post(endpoint, 'start',
        { ...identity, size: file.size, partSize: PART_SIZE }, signal)).json();
      if (!key || !uploadId) throw new Error('Missing upload identity');
      identity = { ...scope, requestId, key, uploadId };

      const parts = [...(saved?.parts ?? [])];
      for (let offset = parts.length * PART_SIZE; offset < file.size; offset += PART_SIZE) {
        const partNumber = parts.length + 1;
        const signed = await post(endpoint, 'sign', { ...identity, partNumbers: [partNumber] }, signal);
        const { urls } = await signed.json();
        const part = urls?.[0];
        if (urls?.length !== 1 || part?.partNumber !== partNumber || !part.url || !part.checksumSHA256) {
          throw new Error('Invalid signing response for part ' + partNumber);
        }
        const blob = file.slice(offset, offset + PART_SIZE);
        const put = await fetch(part.url, { method: 'PUT', credentials: 'omit', signal, body: blob,
          headers: { 'x-amz-checksum-sha256': part.checksumSHA256 } });
        if (!put.ok) {
          const error = new Error('Part ' + partNumber + ' returned HTTP ' + put.status);
          error.putStatus = put.status;
          throw error;
        }
        const etag = put.headers.get('ETag');
        if (!etag) throw new Error('Missing ETag for part ' + partNumber);
        const receipt = { partNumber, etag };
        if (checkpoint) await checkpoint(identity, receipt);
        parts.push(receipt);
        notify(options.progress, (offset + blob.size) / file.size);
      }

      // A dispatched completion can already have committed. Let the backend answer.
      signal.throwIfAborted();
      completion = await post(endpoint, 'complete', { ...identity, parts });
      if ((await completion.clone().json()).key !== key) throw new Error('Unexpected completion key');
    } catch (cause) {
      let failure = cause;
      if (startSent && abortOnError(cause)) {
        try { await post(endpoint, 'abort', identity); }
        catch (cleanup) { failure = new AggregateError([cause, cleanup], 'Backend abort could not be confirmed'); }
      }
      notify(options.error, failure.message);
      throw failure;
    }
    notify(options.complete, completion, identity.key);
    return identity.key;
  }
}
