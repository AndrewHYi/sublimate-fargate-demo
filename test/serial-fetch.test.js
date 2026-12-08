import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { PART_SIZE } from '../fixture.js';
import SerialFetch from '../implementations/serial-fetch/index.js';

const endpoint = '/api/test';
const session = { key: 'fixture-key', uploadId: 'fixture-upload' };
const file = new File(['some bytes'], 'fixture.bin');
const urlFor = n => 'https://storage.invalid/object?partNumber=' + n + '&signature=local%2Bexample';
const signed = n => Response.json({ urls: [{ partNumber: n, url: urlFor(n), checksumSHA256: 'checksum-' + n }] });

function candidate(t, handle) {
  const uploader = new SerialFetch();
  uploader.setup({ endpoint });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'PUT') return handle('put', options.body, options.signal, url, options.headers);
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.ok(url.startsWith(endpoint + '/'));
    return handle(url.slice(endpoint.length + 1), JSON.parse(options.body), options.signal);
  });
  return uploader;
}

function waitForAbort(signal) {
  return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
}

test('cancelling during start uses the request identity and waits for a single backend abort', async t => {
  const starting = Promise.withResolvers();
  const aborting = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  const actions = [];
  const uploader = candidate(t, (action, body, signal) => {
    actions.push(action);
    if (action === 'start') {
      starting.resolve(body);
      return waitForAbort(signal);
    }
    assert.equal(action, 'abort');
    assert.equal(signal?.aborted, undefined);
    aborting.resolve(body);
    return receipt.promise;
  });
  const options = { file, name: file.name };
  const result = uploader.add(options);
  const start = await starting.promise;
  await assert.rejects(uploader.add(options), /already active/);
  assert.equal(uploader.count(), 1);
  let cancelled = false;
  const cancels = Promise.all([uploader.cancel(), uploader.cancel()]).then(() => { cancelled = true; });
  assert.deepEqual(await aborting.promise, { name: file.name, requestId: start.requestId });
  assert.match(start.requestId, /^[A-Za-z0-9_-]{16,128}$/);
  await setImmediate();
  assert.equal(cancelled, false);
  receipt.resolve(Response.json({}));
  await assert.rejects(result, { name: 'AbortError' });
  await cancels;
  assert.deepEqual(actions, ['start', 'abort']);
});

test('cancelling a PUT surfaces backend cleanup failure on both promises', async t => {
  const putting = Promise.withResolvers();
  const messages = [];
  let id;
  const uploader = candidate(t, (action, body, signal) => {
    switch (action) {
      case 'start': id = body.requestId; return Response.json(session);
      case 'sign': return signed(1);
      case 'put': putting.resolve(); return waitForAbort(signal);
      case 'abort':
        assert.deepEqual(body, { requestId: id, ...session });
        return Response.json({}, { status: 503 });
      default: assert.fail(action);
    }
  });
  const result = uploader.add({ file, name: file.name, error: message => messages.push(message) });
  await putting.promise;
  const outcomes = await Promise.allSettled([result, uploader.cancel()]);
  const [add, cancel] = outcomes;
  assert.equal(add.status, 'rejected');
  assert.equal(cancel.status, 'rejected');
  assert.equal(cancel.reason, add.reason);
  assert.ok(add.reason instanceof AggregateError);
  assert.equal(add.reason.errors[0].name, 'AbortError');
  assert.match(add.reason.errors[1].message, /abort returned HTTP 503/);
  assert.deepEqual(messages, [add.reason.message]);
});

test('a dispatched completion settles even when cancel arrives before the receipt', async t => {
  const completing = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  const actions = [];
  const progress = [];
  const callbacks = [];
  const bytes = new Uint8Array(PART_SIZE + 1);
  bytes[PART_SIZE] = 23;
  const largeFile = new File([bytes], file.name);
  let requestId;
  let n;
  const uploader = candidate(t, async (action, body, signal, url, headers) => {
    actions.push(action);
    switch (action) {
      case 'start':
        requestId = body.requestId;
        assert.deepEqual(body, { name: file.name, size: largeFile.size, partSize: PART_SIZE, requestId });
        return Response.json(session);
      case 'sign':
        [n] = body.partNumbers;
        assert.deepEqual(body, { requestId, ...session, partNumbers: [n] });
        return signed(n);
      case 'put':
        assert.equal(url, urlFor(n));
        assert.equal(headers['x-amz-checksum-sha256'], 'checksum-' + n);
        assert.equal(body.size, n === 1 ? PART_SIZE : 1);
        if (n === 2) assert.deepEqual(new Uint8Array(await body.arrayBuffer()), Uint8Array.of(23));
        return new Response(null, { headers: { ETag: '"opaque-' + n + '"' } });
      case 'complete':
        completing.resolve(body);
        return receipt.promise;
      default: assert.fail(action);
    }
  });
  const result = uploader.add({ file: largeFile, name: file.name, progress: value => progress.push(value),
    complete: (...args) => callbacks.push(args) });
  const manifest = await completing.promise;
  assert.deepEqual(manifest.parts, [{ partNumber: 1, etag: '"opaque-1"' }, { partNumber: 2, etag: '"opaque-2"' }]);
  const cancel = uploader.cancel();
  receipt.resolve(Response.json({ key: session.key }));
  assert.equal(await result, session.key);
  await cancel;
  assert.deepEqual(actions, ['start', 'sign', 'put', 'sign', 'put', 'complete']);
  assert.deepEqual(progress, [0, PART_SIZE / largeFile.size, 1]);
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0][1], session.key);
  assert.deepEqual(await callbacks[0][0].json(), { key: session.key });
});
