import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { chromium } from 'playwright';
import { S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { FILE_SIZE, HEIGHT, MIME_TYPE, NAME, PART_SIZE, WIDTH } from '../fixture.js';
import { proofServer } from '../server/http.js';
import { sessions } from '../server/sessions.js';
import { uploadRoutes } from '../server/uploads.js';
import { storage } from './storage.js';

const recording = process.argv.includes('--record-local');
const destination = fileURLToPath(new URL('../recordings/local/', import.meta.url));
const viewport = { width: 1000, height: 760 };

// Only app-authored console calls have arguments. Browser network diagnostics can include URLs.
const privateFixtureData = /AWS4-|X-Amz-|test-only|token-[AB]|local-[AB]|fixture-private-denial-marker/i;
function monitorConsolePrivacy(page) {
  const checks = [];
  page.on('console', message => {
    const args = message.args();
    if (!args.length) return;
    checks.push(Promise.all(args.map(arg => arg.jsonValue())).then(values => {
      const details = inspect(values, { depth: null, maxStringLength: null, maxArrayLength: null });
      return !privateFixtureData.test(message.text()) && !privateFixtureData.test(details);
    }, () => false));
  });
  return async () => assert.ok((await Promise.all(checks)).every(Boolean),
    'Application console arguments must be inspectable and free of private fixture data');
}

const catalog = JSON.parse(await readFile(new URL('../dist/implementations.json', import.meta.url)));
const baseline = { id: 'sublimate', label: 'Sublimate' };
const cases = (recording ? [baseline] : [baseline, ...catalog]).flatMap(implementation => {
  const names = recording ? ['success', 'cancel'] : ['success', 'cancel', 'manual-cancel', 'denied'];
  if (!recording && implementation === baseline) names.push('retry');
  if (!recording && implementation.id === 'ferrumist') names.push('lost-completion');
  return names.map(name => ({ implementation, name }));
});

for (const { implementation, name } of cases) test('built Vue app and SDK URLs in Chromium: ' + implementation.id + ' ' + name, { timeout: 45_000 }, async t => {
  const exerciseRetry = name === 'retry';
  const lostCompletion = name === 'lost-completion';
  const patchedEvaporate = implementation.id === 'evaporate-patched';
  const denied = name === 'denied';
  const scenario = name === 'cancel' ? 'cancel' : 'success';
  const manualCancel = name === 'manual-cancel';
  const cancelling = scenario === 'cancel' || manualCancel;
  const expectComplete = !cancelling && !denied;
  // The patched uploader sends two parts concurrently. Let part 2 arrive first.
  const acceptedBeforeCancel = patchedEvaporate && !manualCancel ? 2 : 1;
  let deniedPuts = 0;
  const deniedActions = [];
  const completionRequests = [];
  let retrySent = false;
  const s3 = storage();
  const apps = {};
  const issued = new Map();
  let imageUrl;
  for (const task of ['A', 'B']) {
    const config = { demo: 'sublimate', task, run: 'test', region: 'us-east-1', bucket: 'proof-bucket' };
    const client = new S3Client({ region: config.region, requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: 'local-' + task, secretAccessKey: 'test-only', sessionToken: 'token-' + task } });
    const upload = uploadRoutes({ s3, config, sessions: sessions(s3, config),
      presign: async (_, command, settings) => {
        const url = await getSignedUrl(client, command, settings);
        if (command.constructor.name === 'GetObjectCommand') imageUrl = url;
        else issued.set(url, { task, checksum: command.input.ChecksumSHA256 });
        return url;
      } });
    const route = async request => {
      if (denied) deniedActions.push(request.action);
      return upload(request);
    };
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
  const loadedModules = [];
  const selectedModule = '/a/sublimate/implementations/' + implementation.id + '.js';
  let confirmHeld;
  const putHeld = new Promise(resolve => { confirmHeld = resolve; });
  await page.route('**/*', async route => {
    try {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === origin) {
        if (patchedEvaporate && url.pathname.endsWith('/sign'))
          assert.equal(request.postDataJSON().partNumbers.length, 1);
        if (denied && url.pathname.endsWith('/abort')) await hold;
        if (lostCompletion && url.pathname.endsWith('/complete')) {
          completionRequests.push(request.postDataJSON());
          if (completionRequests.length === 1) {
            const committed = await route.fetch();
            assert.equal(committed.status(), 200);
            return route.abort('connectionreset');
          }
        }
        if (url.pathname.startsWith('/a/sublimate/implementations/')) {
          loadedModules.push(url.pathname);
          if (url.pathname !== selectedModule) return route.fulfill({ contentType: 'text/javascript',
            body: 'throw new Error("An unselected implementation was evaluated");' });
        }
        return route.continue();
      }
      assert.equal(url.origin, 'https://proof-bucket.s3.us-east-1.amazonaws.com');
      const n = Number(url.searchParams.get('partNumber'));
      const signature = issued.get(url.href);
      assert.ok(signature, 'Browser PUT must use the exact URL from the issuing task');
      const { task, checksum } = signature;
      if (implementation === baseline || patchedEvaporate || n === 6) assert.equal(task, n === 6 ? 'B' : 'A');
      assert.equal(request.method(), 'PUT');
      if (implementation === baseline || patchedEvaporate) assert.equal(request.resourceType(), 'xhr');
      if (['serial-fetch', 'ferrumist'].includes(implementation.id)) assert.equal(request.resourceType(), 'fetch');
      assert.ok(url.searchParams.get('X-Amz-Credential').startsWith('local-' + task + '/'));
      assert.ok(url.searchParams.get('X-Amz-Security-Token') === 'token-' + task);
      const bytes = request.postDataBuffer();
      assert.equal(bytes.length, PART_SIZE);
      assert.ok(url.searchParams.get('X-Amz-SignedHeaders').split(';').includes('x-amz-checksum-sha256'));
      assert.ok(await request.headerValue('x-amz-checksum-sha256') === checksum,
        'Every PUT must send the exact checksum bound by its issuing task');
      assert.equal(createHash('sha256').update(bytes).digest('base64'), checksum, 'PUT bytes must match the signed checksum');
      if (denied) {
        deniedPuts++;
        return route.fulfill({ status: 403, headers: { 'Access-Control-Allow-Origin': origin },
          body: '<Error><Code>AccessDenied</Code><Message>fixture-private-denial-marker</Message></Error>' });
      }
      if (exerciseRetry && n === 3 && !retrySent) {
        retrySent = true;
        return route.fulfill({ status: 503, headers: { 'Access-Control-Allow-Origin': origin },
          body: '<Error><Code>SlowDown</Code><Message>Local fixture mismatch</Message></Error>' });
      }
      if (cancelling && n !== acceptedBeforeCancel) {
        heldParts.add(n);
        confirmHeld();
        await hold;
        return route.abort().catch(() => {});
      }
      parts.set(n, { bytes, task });
      const etag = '"' + createHash('md5').update(bytes).digest('hex') + '"';
      if (recording) await delay(450); // Uniform fixture response latency makes in-flight PUTs readable.
      await route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': origin, 'Access-Control-Expose-Headers': 'ETag',
        ETag: etag }, body: '' });
    } catch (e) { error ??= e; return route.abort().catch(() => {}); }
  });
  const assertConsolePrivacy = monitorConsolePrivacy(page);
  const consoleRows = [];
  page.on('console', msg => {
    if (msg.type() === 'info' && msg.text().startsWith('[upload trace]')) consoleRows.push(msg.args()[1].jsonValue());
  });
  await page.addInitScript(filename => {
    window.proofEnvironment = 'Local HTTP fixture';
    window.originalFetch = window.fetch;
    window.originalOpen = XMLHttpRequest.prototype.open;
    const slice = File.prototype.slice;
    let fixture;
    window.fixtureSlices = { sameFile: true, preview: 0, upload: 0 };
    File.prototype.slice = function(start, end, ...args) {
      if (this.name === filename) {
        fixture ??= this;
        if (this !== fixture) window.fixtureSlices.sameFile = false;
        if (end - start === 256) window.fixtureSlices.preview++;
        if (end - start >= 1024 * 1024) window.fixtureSlices.upload++;
      }
      return slice.call(this, start, end, ...args);
    };
  }, NAME);
  if (implementation.id === 'ferrumist') await page.addInitScript(() => {
    const instantiate = WebAssembly.instantiate;
    WebAssembly.instantiate = async (...args) => {
      const result = await instantiate(...args);
      window.rustUploadExport = typeof result.instance.exports.upload;
      return result;
    };
  });
  const query = new URLSearchParams({ scenario });
  if (implementation !== baseline) query.set('implementation', implementation.id);
  await page.goto(origin + '/a/sublimate/?' + query);
  await page.getByText('Local HTTP fixture', { exact: true }).waitFor();
  const source = page.getByTestId('source-image');
  const dimensions = await source.evaluate(async img => {
    await img.decode();
    return [img.src.startsWith('blob:'), img.naturalWidth, img.naturalHeight];
  });
  assert.deepEqual(dimensions, [true, WIDTH, HEIGHT]);
  const link = page.getByTestId('s3-image-link');
  assert.equal(await link.count(), 0);
  let scratch;
  if (recording) {
    await mkdir(destination, { recursive: true });
    scratch = await mkdtemp(join(destination, '.capture-'));
    t.after(() => rm(scratch, { recursive: true, force: true }));
    await page.screencast.start({ path: join(scratch, scenario + '.webm'), size: viewport });
    await delay(1500);
  }
  try {
    if (manualCancel) {
      const firstPut = page.waitForResponse(r => r.request().method() === 'PUT' &&
        new URL(r.url()).searchParams.get('partNumber') === '1' && r.ok());
      await page.getByTestId('start').click();
      await firstPut;
      await putHeld;
      await page.waitForFunction(() => window.proof.accepted.some(p => p.partNumber === 1));
      await page.getByTestId('cancel').click();
    } else if (scenario === 'cancel') {
      await page.getByRole('button', { name: 'Start cancellation demo' }).click();
    } else if (denied) {
      await Promise.all([
        page.waitForRequest(request => request.url() === origin + '/a/sublimate/api/success/abort' && request.method() === 'POST'),
        page.getByTestId('start').click(),
      ]);
      // The abort response cannot arrive until released. add() must still be pending.
      assert.equal(await page.evaluate(() => window.proof.promiseOutcome), null);
      assert.equal(await page.getByTestId('status').textContent(), 'uploading');
      release();
    } else { await page.getByTestId('start').click(); }
    await page.waitForFunction(() => ['failed', 'cancelled', 'complete'].includes(
      document.querySelector('[data-testid=status]').textContent), undefined, { timeout: 20_000 });
    if (error) throw error;
    assert.deepEqual(loadedModules, [selectedModule]);
    if (implementation.id === 'ferrumist') assert.equal(await page.evaluate(() => window.rustUploadExport), 'function');
    assert.equal(await page.getByTestId('implementation').getAttribute('data-implementation'), implementation.id);
    assert.equal(await page.evaluate(() => window.proof.implementation), implementation.id);
    assert.ok(await page.evaluate(() => window.fetch === window.originalFetch && XMLHttpRequest.prototype.open === window.originalOpen));
    const { key, events, accepted, promiseOutcome } = await page.evaluate(() => JSON.parse(JSON.stringify(window.proof)));
    const rows = await page.evaluate(() => window.proof.trace);
    await assertConsolePrivacy();
    const traceText = JSON.stringify(rows);
    assert.ok(!privateFixtureData.test(traceText) && !/https?:|runs\/|test-upload|Local fixture mismatch/i.test(traceText),
      'Upload trace must contain only sanitized fixture details');
    const eventsTable = page.getByRole('table', { name: 'Upload events' });
    assert.deepEqual(await eventsTable.locator('tbody tr td:nth-child(2)').allTextContents(), rows.map(row => row.action));
    assert.deepEqual(await Promise.all(consoleRows), rows.map(row => ({ demo: implementation.label, scenario, ...row })));
    assert.ok(rows.every((row, i) => row.run === 1 && (!i || rows[i - 1].elapsedMs <= row.elapsedMs)));
    const slices = await page.evaluate(() => window.fixtureSlices);
    assert.equal(slices.sameFile, true);
    assert.equal(slices.preview, 6);
    assert.ok(slices.upload > 0);
    const apiResponses = rows.filter(row => row.action === 'Config response' || /^API .+ response$/.test(row.action));
    assert.ok(apiResponses.every(row => typeof row.requestId === 'string' && /^[a-f0-9-]{36}$/.test(row.requestId)));
    assert.equal(new Set(apiResponses.map(row => row.requestId)).size, apiResponses.length);
    assert.deepEqual(rows.filter(row => row.requestId), apiResponses);
    const ids = page.locator('.request-id');
    assert.equal(await ids.count(), apiResponses.length);
    await ids.first().getByText('Request ID').click();
    assert.equal(await ids.first().locator('code').innerText(), apiResponses[0].requestId);
    assert.ok(rows.some(row => row.action === 'Config response' && row.task === 'A' && row.status === 200));
    assert.ok(rows.some(row => row.action === 'API start response' && row.task === 'A' && row.status === 200));
    const puts = rows.filter(row => row.action === 'S3 PUT response');
    const acceptedRows = puts.filter(row => row.status === 200).sort((a, b) => a.part - b.part);
    const receipts = [...parts].sort(([a], [b]) => a - b).map(([partNumber, { task }]) => ({ task, partNumber, status: 200 }));
    assert.deepEqual(acceptedRows.map(({ task, part, status }) => ({ task, partNumber: part, status })), receipts);
    assert.deepEqual(accepted.sort((a, b) => a.partNumber - b.partNumber), receipts);
    for (const { task, partNumber } of receipts) {
      assert.ok(events.some(event => event.type === 'signed' && event.task === task && event.partNumbers.includes(partNumber)));
    }
    assert.ok(rows.some(row => row.action === 'API ' + (expectComplete ? 'complete' : 'abort') + ' response' &&
      row.task === 'A' && row.status === 200));
    assert.equal(rows.at(-1).action, 'Upload promise ' + promiseOutcome);
    if (cancelling) {
      assert.ok(rows.some(row => row.action === 'Cancel requested'));
      if (manualCancel) assert.ok(rows.some(row => row.action === 'S3 PUT interrupted'));
      else assert.equal(await page.getByTestId('progress').getAttribute('value'), '17');
      assert.ok(await page.getByText('Upload cancelled. The unfinished image was discarded.').isVisible());
    }
    if (exerciseRetry) {
      const attempts = puts.filter(row => row.part === 3).map(({ status, code }) => [status, code]);
      assert.deepEqual(attempts, [[503, 'SlowDown'], [200, undefined]]);
      assert.ok(rows.some(row => row.action === 'Retry scheduled'));
    }
    let verified;
    const expectedStatus = denied ? 'failed' : cancelling ? 'cancelled' : 'complete';
    assert.equal(await page.getByTestId('status').textContent(), expectedStatus);
    assert.equal(s3.uploads.size, 0);
    if (expectComplete) {
      assert.equal(promiseOutcome, 'resolved');
      if (implementation === baseline)
        assert.deepEqual(events, [{ type: 'signed', task: 'A', partNumbers: [1,2,3,4,5] },
          { type: 'signed', task: 'B', partNumbers: [6] }]);
      if (implementation.id === 'ferrumist') assert.deepEqual(events.map(e => [e.task, e.partNumbers]),
        [['A', [1, 2]], ['A', [3, 4]], ['B', [5, 6]]]);
      if (patchedEvaporate) {
        const batches = events.map(event => event.partNumbers).sort(([a], [b]) => a - b);
        assert.deepEqual(batches, [[1], [2], [3], [4], [5], [6]]);
      }
      assert.deepEqual(receipts.map(part => part.partNumber), [1, 2, 3, 4, 5, 6]);
      assert.ok(receipts.some(part => part.task === 'A'));
      assert.equal(receipts[5].task, 'B');
      assert.equal(s3.objects.get(key).ContentLength, FILE_SIZE);
      const hash = createHash('sha256');
      const completion = s3.sent.find(c => c.type === 'CompleteMultipartUploadCommand' && c.input.Key === key);
      if (lostCompletion) {
        assert.equal(completionRequests.length, 2);
        assert.deepEqual(completionRequests[0], completionRequests[1]);
        assert.equal(s3.sent.filter(c => c.type === 'CompleteMultipartUploadCommand').length, 1);
      }
      const manifest = completion.input.MultipartUpload.Parts;
      assert.deepEqual(manifest.map(p => p.PartNumber), [1, 2, 3, 4, 5, 6]);
      for (const { PartNumber, ETag, ChecksumSHA256 } of manifest) {
        const { bytes } = parts.get(PartNumber);
        assert.equal(ETag, '"' + createHash('md5').update(bytes).digest('hex') + '"');
        assert.equal(ChecksumSHA256, createHash('sha256').update(bytes).digest('base64'));
        hash.update(bytes);
      }
      const digest = hash.digest('hex');
      assert.equal(digest, '0efe12a4597c32a36b44e2492a93da121a4bf23c70ea9d8269341334d785636b');
      assert.ok(await page.getByText('Upload complete. The browser used links from both servers.').isVisible());
      assert.ok(await link.isVisible());
      assert.ok(await link.getAttribute('href') === imageUrl, 'Link must use the exact backend presigned GET');
      assert.equal(await link.getAttribute('target'), '_blank');
      assert.ok((await link.getAttribute('rel')).split(/\s+/).includes('noreferrer'));
      assert.ok(!(await page.evaluate(() => JSON.stringify(window.proof))).includes(imageUrl));
      if (!recording && !exerciseRetry && !lostCompletion) {
        // Supply the assembled object bytes on the exact locally signed GET.
        await page.context().route('https://proof-bucket.s3.us-east-1.amazonaws.com/**', async route => {
          assert.ok(route.request().url() === imageUrl && route.request().method() === 'GET', 'Expected the signed object GET');
          assert.equal(await route.request().headerValue('referer'), null);
          await route.fulfill({ contentType: MIME_TYPE, headers: { 'Cache-Control': 'no-store' },
            body: Buffer.concat(receipts.map(({ partNumber }) => parts.get(partNumber).bytes)) });
        });
        const popupReady = page.waitForEvent('popup');
        await link.click();
        const popup = await popupReady;
        const decoded = await popup.locator('img').evaluate(async img => {
          await img.decode();
          return [img.naturalWidth, img.naturalHeight];
        });
        assert.deepEqual(decoded, [WIDTH, HEIGHT]);
        await popup.close();
      }
      verified = ['SHA-256 matched across all six received PUT bodies', digest];
    } else {
      assert.equal(promiseOutcome, 'rejected');
      assert.equal(await link.count(), 0);
      assert.equal(imageUrl, undefined);
      if (denied) {
        assert.ok(deniedPuts > 0 && puts.some(row => row.status === 403 && row.code === 'AccessDenied'),
          'The storage fixture must deny an actual PUT, and the browser must observe that denial');
        assert.equal(deniedActions.includes('complete') || deniedActions.includes('image'), false);
        assert.deepEqual(receipts, []);
      } else {
        assert.deepEqual(receipts.map(part => part.partNumber), [acceptedBeforeCancel]);
        if (manualCancel) assert.ok(heldParts.size > 0);
      }
      assert.ok(s3.sent.some(c => c.type === 'AbortMultipartUploadCommand' && c.input.Key === key));
      assert.equal(s3.objects.has(key), false);
      assert.equal(s3.sent.some(c => c.type === 'CompleteMultipartUploadCommand' && c.input.Key === key), false);
      verified = ['Fixture confirmed the abort', '0 completed objects at this key · ' + s3.uploads.size + ' pending multipart uploads'];
    }
    await assertConsolePrivacy();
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

async function demoPage(t, route) {
  const server = proofServer({ demo: 'sublimate', task: 'A', scenarios: ['success', 'cancel'], route });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const root = 'http://127.0.0.1:' + server.address().port + '/a/sublimate/';
  const browser = await chromium.launch();
  t.after(() => browser.close());
  return { root, page: await browser.newPage() };
}

if (!recording) test('implementation catalog, navigation and explicit selection in Chromium', async t => {
  const { root, page } = await demoPage(t);
  const response = await fetch(root + 'implementations.json');
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
  assert.match(response.headers.get('Content-Type'), /^application\/json/);
  assert.deepEqual(await response.json(), catalog);
  assert.equal((await fetch(root)).headers.get('Access-Control-Allow-Origin'), null);
  assert.equal((await fetch(root + 'implementations/missing.js')).status, 404);
  assert.equal((await fetch(root + 'implementations/sublimate.js')).headers.get('Access-Control-Allow-Origin'), null);
  await page.goto(root);
  const nav = page.getByRole('navigation', { name: 'Demo apps' });
  const gallery = nav.getByRole('link', { name: 'Candidate implementations', exact: true });
  assert.equal(await gallery.getAttribute('href'), '/a/sublimate/gallery/candidates.html');
  await gallery.click();
  await page.getByRole('heading', { name: 'Candidate implementations' }).waitFor();
  assert.equal(page.url(), root + 'gallery/candidates.html');
  for (const invalid of ['missing.js', '%2e%2e%2fpackage.json', 'package.json']) {
    assert.equal((await fetch(root + 'gallery/' + invalid)).status, 404);
  }
  await page.goBack();
  const current = nav.locator('[aria-current=page]');
  assert.equal(await current.innerText(), 'After · Sublimate');
  await page.setViewportSize({ width: 375, height: 760 });
  for (const { id, label } of catalog) {
    const link = nav.getByRole('link', { name: 'After · ' + label, exact: true });
    assert.equal(await link.count(), 1);
    await link.click();
    assert.equal(await current.getAttribute('data-implementation'), id);
    assert.equal(await link.getAttribute('aria-current'), 'page');
    assert.equal(await page.getByTestId('implementation').getAttribute('data-implementation'), id);
    const layout = await page.getByTestId('start').evaluate(button => ({
      pageWidth: document.documentElement.scrollWidth, width: innerWidth, height: innerHeight,
      buttonBottom: Math.ceil(button.getBoundingClientRect().bottom),
    }));
    assert.ok(layout.pageWidth <= layout.width && layout.buttonBottom <= layout.height,
      id + ' mobile layout: ' + JSON.stringify(layout));
    const scenario = await page.locator('#scenario').inputValue() === 'success' ? 'cancel' : 'success';
    await page.locator('#scenario').selectOption(scenario);
    await page.waitForURL(root + '?scenario=' + scenario + '&implementation=' + id);
    assert.equal(await link.getAttribute('aria-current'), 'page');
    assert.equal(await page.getByTestId('implementation').innerText(), label + ' upload');
  }
  await page.goto(root + '?implementation=sublimate');
  assert.equal(await page.getByTestId('implementation').getAttribute('data-implementation'), 'sublimate');
  for (const query of ['implementation=missing', 'implementation=', 'implementation=sublimate&implementation=sublimate']) {
    await page.goto(root + '?' + query);
    await page.getByRole('heading', { name: 'Unknown upload implementation' }).waitFor();
    assert.equal(await page.getByTestId('start').count(), 0);
    assert.equal(await current.count(), 0);
  }
});

if (!recording) test('a resolved add promise must return the configured object key', async t => {
  const { root, page } = await demoPage(t, () => ({ key: 'expected-key', endpoint: '/a/sublimate/api/success' }));
  await page.route(root + 'implementations/sublimate.js', route => route.fulfill({
    contentType: 'text/javascript',
    body: `export default class {
      setup() {}
      async add() { return 'private-unexpected-value'; }
      cancel() {}
    }`,
  }));
  const consoleOutput = [];
  page.on('console', message => consoleOutput.push(message.text()));
  await page.goto(root);
  await page.getByTestId('start').click();
  await page.getByTestId('outcome').getByText('resolved', { exact: true }).waitFor();
  assert.equal(await page.getByTestId('status').innerText(), 'failed');
  assert.equal(await page.getByTestId('key').innerText(), 'expected-key');
  assert.equal(await page.getByTestId('s3-image-link').count(), 0);
  assert.ok(await page.getByText('The uploader returned an unexpected object key.').isVisible());
  const proof = await page.evaluate(() => JSON.stringify(window.proof));
  assert.doesNotMatch(proof + await page.locator('body').innerText() + consoleOutput.join(' '), /private-unexpected-value/);
});

if (!recording) test('Ferrumist fails before starting an upload when Wasm cannot initialize', async t => {
  const actions = [];
  const { root, page } = await demoPage(t, ({ action }) => {
    actions.push(action);
    return { key: 'fixture.bin', endpoint: '/a/sublimate/api/success' };
  });
  await page.addInitScript(() => {
    WebAssembly.instantiate = async () => { throw Error('Wasm unavailable in this test'); };
  });
  await page.goto(root + '?implementation=ferrumist');
  await page.getByTestId('start').click();
  await page.getByTestId('status').getByText('failed', { exact: true }).waitFor();
  assert.deepEqual(actions, ['config']);
});

if (!recording) test('Ferrumist rejects an S3 failure after awaiting the backend abort', async t => {
  const actions = [];
  const { root, page } = await demoPage(t, ({ action, body }) => {
    actions.push(action);
    if (action === 'config') return { key: 'fixture.bin', endpoint: '/a/sublimate/api/success' };
    if (action === 'start') return { key: 'fixture.bin', uploadId: 'sample' };
    if (action === 'sign') return { urls: body.partNumbers.map(partNumber => ({
      partNumber, url: 'http://127.0.0.1/put/' + partNumber, checksumSHA256: 'test',
    })) };
    if (action === 'abort') {
      assert.equal(body.uploadId, 'sample');
      assert.equal(body.key, 'fixture.bin');
      return {};
    }
    assert.fail('Unexpected API operation ' + action);
  });
  await page.route('http://127.0.0.1/put/*', route => route.fulfill({status: 503,
    headers: {'Access-Control-Allow-Origin': new URL(root).origin}, body: '<Error><Code>SlowDown</Code></Error>'}));
  await page.goto(root + '?implementation=ferrumist');
  await page.getByTestId('start').click();
  await page.getByTestId('status').getByText('failed', { exact: true }).waitFor();
  assert.equal(await page.getByTestId('outcome').innerText(), 'rejected');
  assert.deepEqual(actions, ['config', 'start', 'sign', 'abort']);
});

if (!recording) test('a failed image lookup can be retried and a new run clears its link', async t => {
  let configs = 0;
  let lookups = 0;
  const { root, page } = await demoPage(t, ({ action }) => {
    if (action === 'config' && ++configs === 1) return { key: 'expected-key', endpoint: '/a/sublimate/api/success' };
    if (action === 'image' && ++lookups === 2) return { url: 'https://storage.invalid/image' };
    throw Error('Simulated failure');
  });
  await page.route(root + 'implementations/sublimate.js', route => route.fulfill({ contentType: 'text/javascript',
    body: "export default class { setup() {} async add() { return 'expected-key'; } cancel() {} }" }));
  await page.goto(root);
  const link = page.getByTestId('s3-image-link');
  await page.getByTestId('start').click();
  await page.getByTestId('status').getByText('complete', { exact: true }).waitFor();
  assert.equal(await link.count(), 0);
  await page.getByRole('button', { name: 'Get S3 image link' }).click();
  await link.waitFor();
  await page.getByTestId('start').click();
  await page.getByTestId('status').getByText('failed', { exact: true }).waitFor();
  assert.equal(await link.count(), 0);
  assert.equal(lookups, 2);
});

if (!recording) test('console privacy check detects a fixture token in a nested non-trace argument', async t => {
  const { page } = await demoPage(t);
  const check = monitorConsolePrivacy(page);
  await Promise.all([
    page.waitForEvent('console'),
    page.evaluate(() => console.warn('Uploader warning', { detail: { token: 'token-B' } })),
  ]);
  await assert.rejects(check, error =>
    error.message.startsWith('Application console arguments') && !error.message.includes('token-B'));
});
