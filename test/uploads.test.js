import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { sessions } from '../server/sessions.js';
import { proofServer } from '../server/http.js';
import { uploadRoutes } from '../server/uploads.js';
import { fixtureFile, fixturePart, PART_COUNT, PART_SIZE, FILE_SIZE, MIME_TYPE, NAME } from '../fixture.js';
import { storage } from './storage.js';

const startBody = { requestId: '1a4b1ca4-e670-486b-9c7c-d445f7ec9aa8', name: NAME,
  size: FILE_SIZE, partSize: PART_SIZE };
const validParts = Array.from({ length: PART_COUNT }, (_, i) =>
  ({ partNumber: i + 1, etag: '"' + createHash('md5').update(fixturePart(i + 1)).digest('hex') + '"' }));

async function fixture(t, scenario = 'success') {
  const s3 = storage();
  const servers = {};
  // SDK signing runs locally using invented test-only identities for each task.
  for (const task of ['A', 'B']) {
    const config = { demo: 'sublimate', run: 'fixture', bucket: 'proof-bucket', region: 'us-east-1', task };
    const client = new S3Client({ region: config.region, requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: 'local-' + task, secretAccessKey: 'test-only', sessionToken: 'test-token' } });
    const route = uploadRoutes({ s3, config, sessions: sessions(s3, config),
      presign: (_, command, options) => getSignedUrl(client, command, options) });
    const server = proofServer({ ...config, scenarios: ['success', 'cancel'], route });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    servers[task] = 'http://127.0.0.1:' + server.address().port;
    t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)); });
  }
  let cookie;
  async function post(action, body = {}, task = 'A', headers = {}) {
    const r = await fetch(servers[task] + '/' + task.toLowerCase() + '/sublimate/api/' + scenario + '/' + action,
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
        body: JSON.stringify(body), redirect: 'manual' });
    if (r.headers.has('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
    return { status: r.status, headers: r.headers, body: await r.json() };
  }
  const issued = (await post('config')).body;
  return { s3, post, issued };
}

test('local fixture hash and A/B SDK signatures bind the permitted part and checksum', async t => {
  assert.equal(createHash('sha256').update(new Uint8Array(await fixtureFile().arrayBuffer())).digest('hex'),
    '0efe12a4597c32a36b44e2492a93da121a4bf23c70ea9d8269341334d785636b');
  const { post, issued } = await fixture(t);
  const created = await post('start', startBody);
  assert.equal(created.body.key, issued.key); assert.equal(created.status, 200);
  assert.deepEqual((await post('start', startBody)).body, created.body);
  const id = { requestId: startBody.requestId, ...created.body };
  const first = await post('sign', { ...id, partNumbers: [1, 2, 3, 4, 5] });
  assert.equal(first.headers.get('X-Proof-Task'), 'A');
  assert.equal(first.body.urls.length, 5);
  const input = { ...id, partNumbers: [6] };
  const redirect = await post('sign', input);
  assert.equal(redirect.status, 307); assert.equal(redirect.headers.get('location'), '/b/sublimate/api/success/sign');
  const final = await post('sign', input, 'B');
  const url = new URL(final.body.urls[0].url);
  assert.equal(final.headers.get('X-Proof-Task'), 'B'); assert.equal(url.searchParams.get('partNumber'), '6');
  assert.ok(url.searchParams.get('X-Amz-Credential').startsWith('local-B/'));
  for (const row of [...first.body.urls, ...final.body.urls]) {
    const params = new URL(row.url).searchParams;
    assert.equal(params.get('X-Amz-Expires'), '120');
    assert.ok(params.get('X-Amz-SignedHeaders').split(';').includes('x-amz-checksum-sha256'));
    assert.equal(params.has('x-amz-checksum-sha256'), false);
    assert.equal(row.checksumSHA256, createHash('sha256').update(fixturePart(row.partNumber)).digest('base64'));
  }
  const complete = { ...id, parts: validParts };
  assert.deepEqual((await post('complete', complete)).body, { key: id.key });
  assert.deepEqual((await post('complete', complete)).body, { key: id.key });
  const altered = structuredClone(complete);
  altered.parts[0].etag = '"00000000000000000000000000000000"';
  assert.equal((await post('complete', altered)).status, 409);
});

test('recovers a lost S3 create and completion, including restart-persistent receipts', async t => {
  const { s3, post } = await fixture(t);
  const send = s3.send.bind(s3);
  let lose = 'CreateMultipartUploadCommand';
  s3.send = async command => {
    const result = await send(command);
    if (command.constructor.name === lose) { lose = ''; throw Error('simulated lost response'); }
    return result;
  };
  assert.equal((await post('start', startBody)).status, 503);
  const created = (await post('start', startBody)).body;
  assert.equal(s3.uploads.size, 1);
  const payload = { requestId: startBody.requestId, ...created, parts: validParts };
  lose = 'CompleteMultipartUploadCommand';
  assert.equal((await post('complete', payload)).status, 503);
  assert.deepEqual((await post('complete', payload)).body, { key: created.key });
  assert.equal(s3.sent.filter(c => c.type === 'CompleteMultipartUploadCommand').length, 1);
});

test('abort races and retries stay scoped to this fixture', async t => {
  const { post, s3, issued } = await fixture(t, 'cancel');
  const [one, two] = await Promise.all([post('start', startBody), post('start', startBody)]);
  assert.deepEqual(one.body, two.body);
  const id = { requestId: startBody.requestId, ...one.body };
  assert.equal((await post('sign', { ...id, key: 'elsewhere', partNumbers: [1] })).status, 403);
  for (const partNumbers of [[0], [7], [1, 1], [1, 2, 3, 4, 5, 6]]) {
    assert.equal((await post('sign', { ...id, partNumbers })).status, 400);
  }
  assert.equal((await post('complete', { ...id, parts: validParts.toReversed() })).status, 400);
  assert.equal((await post('abort', { ...id, uploadId: 'other' })).status, 403);
  assert.equal((await post('abort', { requestId: startBody.requestId, name: NAME })).status, 200);
  assert.equal((await post('abort', id)).status, 200);
  assert.equal((await post('start', startBody)).status, 409);
  assert.equal((await post('image', { key: issued.key })).status, 409);
  assert.equal(s3.objects.has(issued.key), false); assert.equal(s3.uploads.size, 0);
});

test('abort received before start prevents late creation and cross-origin requests are denied', async t => {
  const { post, s3 } = await fixture(t, 'cancel');
  assert.equal((await post('start', { ...startBody, name: 'unrelated' })).status, 400);
  assert.equal((await post('start', startBody, 'A', { Cookie: 'other=1' })).status, 403);
  assert.equal((await post('start', startBody, 'A', { Origin: 'https://external.invalid' })).status, 403);
  assert.equal((await post('abort', { requestId: startBody.requestId, name: NAME })).status, 200);
  assert.equal((await post('start', startBody)).status, 409);
  assert.equal(s3.uploads.size, 0);
});

test('only a completed session can issue an inline GET for its own BMP', async t => {
  const { post, issued, s3 } = await fixture(t);
  const body = { key: issued.key };
  assert.ok(issued.key.endsWith('/fixture.bin'));
  assert.equal((await post('image', body)).status, 409);
  const started = await post('start', startBody);
  const create = s3.sent.find(command => command.type === 'CreateMultipartUploadCommand').input;
  assert.equal(create.ContentType, MIME_TYPE);
  assert.equal(create.ContentDisposition, 'inline; filename="' + NAME + '"');
  assert.equal(create.CacheControl, 'no-store');
  assert.equal((await post('image', body)).status, 409);
  const id = { ...started.body, requestId: startBody.requestId };
  assert.equal((await post('complete', { ...id, parts: validParts })).status, 200);
  assert.equal((await post('image', { key: 'unrelated' })).status, 403);
  assert.equal((await post('image', body, 'B')).status, 403);
  assert.equal((await post('image', body, 'A', { Cookie: '' })).status, 403);
  assert.equal((await post('image', body, 'A', { Origin: 'https://external.invalid' })).status, 403);
  const result = await post('image', body);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  const url = new URL(result.body.url);
  assert.equal(url.hostname, 'proof-bucket.s3.us-east-1.amazonaws.com');
  assert.equal(url.pathname, '/' + issued.key);
  assert.ok(url.searchParams.has('X-Amz-Signature'));
  assert.equal(url.searchParams.get('X-Amz-Expires'), '900');
  assert.equal(url.searchParams.get('response-content-type'), MIME_TYPE);
  assert.equal(url.searchParams.get('response-content-disposition'), 'inline; filename="' + NAME + '"');
  assert.equal(url.searchParams.get('response-cache-control'), 'no-store');
  const stored = s3.objects.get(issued.key);
  for (const change of [{ ContentLength: 1 }, { ContentType: 'application/octet-stream' }, { Metadata: {} }]) {
    s3.objects.set(issued.key, { ...stored, ...change });
    assert.equal((await post('image', body)).status, 409);
  }
  await post('config');
  assert.equal((await post('image', body)).status, 403);
});

test('Rehydrate restores ordered receipts only for its cookie, scenario, and active upload', async t => {
  const { post } = await fixture(t);
  const mode = { implementation: 'rehydrate' };
  assert.equal((await post('resume', mode)).body, null);
  const config = await post('config', mode);
  const cookie = config.headers.get('set-cookie').split(';')[0];
  const created = (await post('start', { ...mode, ...startBody })).body;
  const id = { ...mode, ...created, requestId: startBody.requestId };
  const receipt = part => post('checkpoint', { ...id, ...part });
  assert.equal((await receipt(validParts[1])).status, 409);
  assert.equal((await receipt({ partNumber: 1, etag: 'unquoted' })).status, 400);
  assert.equal((await post('checkpoint', { ...id, ...validParts[0], uploadId: 'unrelated' })).status, 403);
  assert.equal((await post('complete', { ...id, parts: validParts })).status, 409);
  assert.equal((await receipt(validParts[0])).status, 200);
  assert.equal((await receipt(validParts[0])).status, 200);
  assert.equal((await receipt({ partNumber: 1, etag: '"other"' })).status, 409);
  for (const part of validParts.slice(1, 5)) assert.equal((await receipt(part)).status, 200);
  assert.equal((await post('config', mode)).status, 409);
  const result = await post('resume', mode);
  assert.deepEqual(result.body, { ...config.body, ...created, operationId: id.requestId, size: FILE_SIZE, partSize: PART_SIZE, parts: validParts.slice(0, 5) });
  assert.equal(result.headers.has('set-cookie'), false);
  assert.equal((await post('resume', mode, 'A', { Cookie: '' })).body, null);
  assert.equal((await post('resume', mode, 'A', { Cookie: cookie.replace('_success=', '_cancel=') })).body, null);
  await post('config'); // Another demo has its own cookie.
  assert.deepEqual((await post('resume', mode, 'A', { Cookie: cookie })).body, result.body);
  const owner = (action, body) => post(action, body, 'A', { Cookie: cookie });
  assert.equal((await owner('checkpoint', { ...id, ...validParts[5] })).status, 200);
  assert.equal((await owner('complete', { ...id, parts: validParts })).status, 200);
  assert.equal((await owner('resume', mode)).body, null);
});

test('Rehydrate recovers the original upload after losing the storage start response', async t => {
  const { post, s3 } = await fixture(t);
  const mode = { implementation: 'rehydrate' };
  const config = (await post('config', mode)).body;
  const send = s3.send;
  s3.send = async command => {
    const result = await send(command);
    if (command.constructor.name === 'CreateMultipartUploadCommand') {
      s3.send = send;
      throw Error('Storage response lost');
    }
    return result;
  };
  assert.equal((await post('start', { ...mode, ...startBody })).status, 503);
  const [uploadId] = s3.uploads.keys();
  assert.ok(uploadId);
  const blocked = await post('config', mode);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.headers.has('set-cookie'), false);
  const saved = await post('resume', mode);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.uploadId, uploadId);
  assert.equal(saved.body.operationId, startBody.requestId);
  assert.equal(saved.body.key, config.key);
  assert.deepEqual(saved.body.parts, []);
  assert.equal(s3.sent.filter(c => c.type === 'CreateMultipartUploadCommand').length, 1);
});

test('Rehydrate retains the cookie until interrupted cancellation finishes', async t => {
  const { post, s3 } = await fixture(t, 'cancel');
  const mode = { implementation: 'rehydrate' };
  await post('config', mode);
  const created = (await post('start', { ...mode, ...startBody })).body;
  const send = s3.send;
  s3.send = async command => {
    if (command.constructor.name === 'AbortMultipartUploadCommand') throw Error('Storage unavailable');
    return send(command);
  };
  assert.equal((await post('abort', { ...mode, ...created, requestId: startBody.requestId })).status, 503);
  assert.equal((await post('resume', mode)).status, 503);
  const blocked = await post('config', mode);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.headers.has('set-cookie'), false);
  assert.equal(s3.uploads.size, 1);
  s3.send = send;
  const recovered = await post('resume', mode);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body, null);
  assert.equal(s3.uploads.size, 0);
  assert.equal((await post('config', mode)).status, 200);
});
