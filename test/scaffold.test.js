import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addImplementation } from '../scripts/add-implementation.mjs';

test('register an external class without clobbering another candidate', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'uploader-scaffold-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const registry = path.join(dir, 'catalog.json');
  await writeFile(registry, JSON.stringify([{id: 'serial-fetch', label: 'Serial Fetch'}]));
  await mkdir(path.join(dir, 'serial-fetch'));
  await writeFile(path.join(dir, 'serial-fetch/index.js'), 'export default class Reference {}\n');
  await assert.rejects(addImplementation(dir, 'custom', 'Custom'), /package/);
  await assert.rejects(addImplementation(dir, 'custom', 'Custom', './local.js'), /package/);
  await addImplementation(dir, 'custom', 'Custom', 'custom-uploader');
  assert.match(await readFile(path.join(dir, 'custom/index.js'), 'utf8'), /from "custom-uploader"/);
  await addImplementation(dir, 'vendor', 'Vendor', '@team/upload', 'Upload');
  assert.equal(await readFile(path.join(dir, 'vendor/index.js'), 'utf8'), 'export { Upload as default } from "@team/upload";\n');
  const saved = await readFile(registry, 'utf8');
  assert.deepEqual(JSON.parse(saved).map(x => x.id), ['serial-fetch', 'custom', 'vendor']);
  await mkdir(path.join(dir, 'existing'));
  for (const id of ['existing', 'custom', '../outside', 'sublimate']) {
    await assert.rejects(addImplementation(dir, id, 'Duplicate', 'example'));
    assert.equal(await readFile(registry, 'utf8'), saved);
  }
});
