import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { FILE_SIZE, PART_SIZE } from '../fixture.js';
import { proofServer } from '../server/http.js';
import { sessions } from '../server/sessions.js';
import { uploadRoutes } from '../server/uploads.js';
import { storage } from './storage.js';

const recording = process.argv.includes('--record-local');
const destination = fileURLToPath(new URL('../recordings/local/', import.meta.url));
const viewport = { width: 1000, height: 760 };

for (const scenario of ['success', 'cancel']) test('built Vue app and SDK URLs in Chromium: ' + scenario, { timeout: 45_000 }, async t => {
  const s3 = storage();
  const apps = {};
  const issued = new Map();
  for (const task of ['A', 'B']) {
    const config = { demo: 'sublimate', task, run: 'test', region: 'us-east-1', bucket: 'proof-bucket' };
    const client = new S3Client({ region: config.region, requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: 'local-' + task, secretAccessKey: 'test-only', sessionToken: 'token-' + task } });
    const route = uploadRoutes({ s3, config, sessions: sessions(s3, config),
      presign: async (_, command, settings) => {
        const url = await getSignedUrl(client, command, settings);
        issued.set(url, task);
        return url;
      } });
    apps[task.toLowerCase()] = proofServer({ ...config, route, scenarios: ['success', 'cancel'] });
  }
  const gateway = createServer((req, res) => {
    const app = apps[req.url.split('/')[1]];
    if (app) return app.emit('request', req, res);
    res.statusCode = 404; res.end();
  });
  gateway.listen(0, '127.0.0.1'); await once(gateway, 'listening');
  t.after(() => { gateway.closeAllConnections(); return new Promise(done => gateway.close(done)); });
  const origin = 'http://127.0.0.1:' + gateway.address().port;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport, serviceWorkers: 'block' });
  let release;
  const hold = new Promise(done => { release = done; });
  let error;
  const parts = new Map();
  const heldParts = new Set();
  await page.route('**/*', async route => {
    try {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === origin) return route.continue();
      assert.equal(url.origin, 'https://proof-bucket.s3.us-east-1.amazonaws.com');
      const n = Number(url.searchParams.get('partNumber'));
      const task = n === 6 ? 'B' : 'A';
      assert.equal(request.method(), 'PUT');
      assert.equal(issued.get(url.href), task, 'browser PUT must use the exact URL from the issuing task');
      assert.ok(url.searchParams.get('X-Amz-Credential').startsWith('local-' + task + '/'));
      assert.ok(url.searchParams.get('X-Amz-Security-Token') === 'token-' + task);
      if (scenario === 'cancel' && n > 1) {
        heldParts.add(n);
        await hold;
        return route.abort().catch(() => {});
      }
      const bytes = request.postDataBuffer();
      assert.equal(bytes.length, PART_SIZE);
      assert.ok(url.searchParams.get('X-Amz-SignedHeaders').split(';').includes('x-amz-checksum-sha256'));
      assert.equal(await request.headerValue('x-amz-checksum-sha256'), createHash('sha256').update(bytes).digest('base64'));
      parts.set(n, bytes);
      const etag = '"' + createHash('md5').update(bytes).digest('hex') + '"';
      if (recording) await delay(450); // Uniform fixture response latency makes in-flight PUTs readable.
      await route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': origin, 'Access-Control-Expose-Headers': 'ETag',
        ETag: etag }, body: '' });
    } catch (e) { error ??= e; return route.abort().catch(() => {}); }
  });
  await page.addInitScript(() => { window.proofEnvironment = 'Local HTTP fixture'; });
  await page.goto(origin + '/a/sublimate/?scenario=' + scenario);
  await page.getByText('Local HTTP fixture', { exact: true }).waitFor();
  let scratch;
  if (recording) {
    await mkdir(destination, { recursive: true });
    scratch = await mkdtemp(join(destination, '.capture-'));
    t.after(() => rm(scratch, { recursive: true, force: true }));
    await page.screencast.start({ path: join(scratch, scenario + '.webm'), size: viewport });
    await delay(1500);
  }
  try {
    if (scenario === 'cancel') {
      const firstPut = page.waitForResponse(r => r.request().method() === 'PUT' &&
        new URL(r.url()).searchParams.get('partNumber') === '1' && r.ok());
      await page.getByTestId('start').click();
      await firstPut;
      await page.waitForFunction(() => window.proof.accepted.some(p => p.partNumber === 1));
      if (recording) await delay(900);
      await page.getByTestId('cancel').click();
    } else { await page.getByTestId('start').click(); }
    await page.waitForFunction(() => ['failed', 'cancelled', 'complete'].includes(
      document.querySelector('[data-testid=status]').textContent), undefined, { timeout: 20_000 });
    if (error) throw error;
    const { key, events, accepted, promiseOutcome } = await page.evaluate(() => JSON.parse(JSON.stringify(window.proof)));
    let verified;
    assert.equal(await page.getByTestId('status').textContent(), scenario === 'success' ? 'complete' : 'cancelled');
    assert.equal(s3.uploads.size, 0);
    if (scenario === 'success') {
      assert.equal(promiseOutcome, 'resolved');
      assert.deepEqual(events, [{ type: 'signed', task: 'A', partNumbers: [1,2,3,4,5] },
        { type: 'signed', task: 'B', partNumbers: [6] }]);
      assert.deepEqual(accepted.sort((a, b) => a.partNumber - b.partNumber), Array.from({ length: 6 }, (_, i) =>
        ({ task: i === 5 ? 'B' : 'A', partNumber: i + 1, status: 200 })));
      assert.equal(s3.objects.get(key).ContentLength, FILE_SIZE);
      const hash = createHash('sha256');
      const completion = s3.sent.find(c => c.type === 'CompleteMultipartUploadCommand' && c.input.Key === key);
      const manifest = completion.input.MultipartUpload.Parts;
      assert.deepEqual(manifest.map(p => p.PartNumber), [1, 2, 3, 4, 5, 6]);
      for (const { PartNumber, ETag, ChecksumSHA256 } of manifest) {
        const bytes = parts.get(PartNumber);
        assert.equal(ETag, '"' + createHash('md5').update(bytes).digest('hex') + '"');
        assert.equal(ChecksumSHA256, createHash('sha256').update(bytes).digest('base64'));
        hash.update(bytes);
      }
      const digest = hash.digest('hex');
      assert.equal(digest, '1e2dd1864efa43fa8b6ed4263d9bd4c992c2d1891cfff5dce0e94c289707d69a');
      assert.ok(await page.getByText('Upload complete using URLs from both tasks.').isVisible());
      verified = ['SHA-256 matched across all six received PUT bodies', digest];
    } else {
      assert.equal(promiseOutcome, 'rejected');
      assert.deepEqual(accepted, [{ task: 'A', partNumber: 1, status: 200 }]);
      assert.ok(heldParts.size > 0);
      assert.ok(s3.sent.some(c => c.type === 'AbortMultipartUploadCommand' && c.input.Key === key));
      assert.equal(s3.objects.has(key), false);
      assert.equal(parts.size, 1);
      verified = ['Fixture confirmed the abort', '0 completed objects at this key · ' + s3.uploads.size + ' pending multipart uploads'];
    }
    if (recording) {
      await page.locator('main').evaluate((main, [title, detail]) => {
        const note = document.createElement('p');
        note.className = 'fixture-check';
        const heading = document.createElement('strong');
        heading.textContent = title;
        note.append(heading, document.createElement('br'), detail);
        main.append(note);
      }, verified);
      assert.ok(await page.getByText('Local HTTP fixture', { exact: true }).isVisible());
      await delay(2300);
      await page.screencast.stop();
      await rename(join(scratch, scenario + '.webm'), join(destination, scenario + '.webm'));
    }
  } finally { release(); }
});
