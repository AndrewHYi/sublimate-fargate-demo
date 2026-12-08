import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readCatalog, validateCatalog } from '../implementations/catalog.mjs';

test('catalog publishes only navigation fields in registration order', () => {
  assert.deepEqual(validateCatalog([{ id: 'one', label: ' One ', internal: true }, { id: 'two', label: 'Two' }]),
    [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }]);
});

test('catalog rejects malformed, duplicate and reserved entries at build time', () => {
  for (const id of ['', 'UP', '../one', 'a/b', 'a--b', 'one-', 'z'.repeat(65), 'default', 'evaporate',
    'evaporatejs', 'sublimate']) assert.throws(() => validateCatalog([{ id, label: 'Example' }]));
  for (const label of ['', '  ', 3, 'z'.repeat(81), 'Bad\nlabel', 'After · Sublimate', 'Sublimate'])
    assert.throws(() => validateCatalog([{ id: 'one', label }]));
  assert.throws(() => validateCatalog([{ id: 'one', label: 'One' }, { id: 'one', label: 'Another' }]));
  assert.throws(() => validateCatalog([{ id: 'one', label: 'One' }, { id: 'two', label: ' ONE ' }]));
  assert.throws(() => validateCatalog({ id: 'one', label: 'One' }));
});

test('a candidate entry module must appear in the build catalog', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'upload-catalog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'catalog.json');
  await writeFile(file, '[]');
  await mkdir(join(directory, 'example'));
  await writeFile(join(directory, 'example', 'index.js'), 'export default class Example {}');
  await assert.rejects(readCatalog(directory), /Missing catalog entry for implementations\/example\/index.js/);
  const entries = [{ id: 'example', label: 'Example' }];
  await writeFile(file, JSON.stringify(entries));
  assert.deepEqual(await readCatalog(directory), entries);
});
