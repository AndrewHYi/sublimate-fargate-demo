import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';
import { S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { FILE_SIZE, PART_SIZE } from '../fixture.js';
import { proofServer } from '../server/http.js';
import { sessions } from '../server/sessions.js';
import { uploadRoutes } from '../server/uploads.js';
import { storage } from './storage.js';

for (const scenario of ['success', 'cancel']) test('built Vue app and SDK URLs in Chromium: ' + scenario, async t => {
  const s3 = storage();
  const apps = {};
  for (const task of ['A', 'B']) {
    const config = { demo: 'sublimate', task, run: 'test', region: 'us-east-1', bucket: 'proof-bucket' };
    const client = new S3Client({ region: config.region, requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: 'local-' + task, secretAccessKey: 'test-only', sessionToken: 'token-' + task } });
    const route = uploadRoutes({ s3, config, sessions: sessions(s3, config),
      presign: (_, command, settings) => getSignedUrl(client, command, settings) });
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
  const page = await browser.newPage();
  let release;
  const hold = new Promise(done => { release = done; });
  let error;
  const parts = new Map();
  await page.route('https://proof-bucket.s3.us-east-1.amazonaws.com/**', async route => {
    try {
      const request = route.request();
      const url = new URL(request.url());
      const n = Number(url.searchParams.get('partNumber'));
      assert.equal(request.method(), 'PUT');
      assert.ok(url.searchParams.get('X-Amz-Credential').startsWith('local-' + (n === 6 ? 'B' : 'A') + '/'));
      if (scenario === 'cancel' && n > 1) {
        await hold;
        return route.abort().catch(() => {});
      }
      const bytes = request.postDataBuffer();
      assert.equal(bytes.length, PART_SIZE);
      assert.equal(createHash('sha256').update(bytes).digest('base64'), url.searchParams.get('x-amz-checksum-sha256'));
      parts.set(n, bytes);
      const etag = '"' + createHash('md5').update(bytes).digest('hex') + '"';
      await route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': origin, 'Access-Control-Expose-Headers': 'ETag',
        ETag: etag }, body: '' });
    } catch (e) { error = e; return route.abort().catch(() => {}); }
  });
  await page.goto(origin + '/a/sublimate/?scenario=' + scenario);
  try {
    if (scenario === 'cancel') {
      const firstPut = page.waitForResponse(r => r.request().method() === 'PUT' &&
        new URL(r.url()).searchParams.get('partNumber') === '1' && r.ok());
      await page.getByTestId('start').click();
      await firstPut;
      await page.getByTestId('cancel').click();
    } else { await page.getByTestId('start').click(); }
    await page.waitForFunction(() => ['failed', 'cancelled', 'complete'].includes(
      document.querySelector('[data-testid=status]').textContent), undefined, { timeout: 20_000 });
    if (error) throw error;
    const { key, events, promiseOutcome } = await page.evaluate(() => JSON.parse(JSON.stringify(window.proof)));
    assert.equal(await page.getByTestId('status').textContent(), scenario === 'success' ? 'complete' : 'cancelled');
    assert.equal(s3.uploads.size, 0);
    if (scenario === 'success') {
      assert.equal(promiseOutcome, 'resolved');
      assert.deepEqual(events, [{ type: 'signed', task: 'A', partNumbers: [1,2,3,4,5] },
        { type: 'signed', task: 'B', partNumbers: [6] }]);
      assert.equal(s3.objects.get(key).ContentLength, FILE_SIZE);
      const hash = createHash('sha256');
      for (let n = 1; n <= 6; n++) hash.update(parts.get(n));
      assert.equal(hash.digest('hex'), '1e2dd1864efa43fa8b6ed4263d9bd4c992c2d1891cfff5dce0e94c289707d69a');
    } else {
      assert.equal(promiseOutcome, 'rejected');
      assert.equal(s3.objects.has(key), false);
      assert.equal(parts.size, 1);
    }
  } finally { release(); }
});
