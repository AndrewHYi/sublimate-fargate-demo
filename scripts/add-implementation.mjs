// Run from any directory. Local import specifiers resolve relative to the new index.js.
import { mkdir, open, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateCatalog } from '../implementations/catalog.mjs';

export async function addImplementation(directory, id, label, source, exportName = 'default') {
  if (!id || !label) throw Error('Usage: node scripts/add-implementation.mjs ID "Display name" [import-specifier [export-name]]');
  if (!/^[a-zA-Z_$][\w$]*$/.test(exportName)) throw Error('Expected a JavaScript export name');
  if (source !== undefined && (!source.trim() || /[\x00-\x1f]/.test(source))) throw Error('Expected an import specifier');
  const catalog = path.join(directory, 'catalog.json');
  const lock = catalog + '.lock';
  // Refuse concurrent edits to the registry. An existing implementation is never overwritten.
  const handle = await open(lock, 'wx');
  const pending = catalog + '.' + process.pid + '.tmp';
  let created = false;
  let entry;
  try {
    const entries = validateCatalog([...JSON.parse(await readFile(catalog, 'utf8')), {id, label}]);
    const code = source === undefined
      ? '// Starting point copied from the Serial Fetch reference. Replace its internals to test a new design.\n' +
        await readFile(path.join(directory, 'serial-fetch/index.js'), 'utf8')
      : 'export { ' + (exportName === 'default' ? 'default' : exportName + ' as default') +
        ' } from ' + JSON.stringify(source) + ';\n';
    entry = path.join(directory, id, 'index.js');
    await mkdir(path.dirname(entry));
    created = true;
    await writeFile(entry, code, {flag: 'wx'});
    await writeFile(pending, JSON.stringify(entries, null, 2) + '\n', {flag: 'wx'});
    await rename(pending, catalog);
  } catch (error) {
    if (created) {
      await unlink(entry).catch(() => {});
      await rmdir(path.dirname(entry)).catch(() => {});
    }
    throw error;
  } finally {
    await unlink(pending).catch(() => {});
    await handle.close();
    await unlink(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const directory = fileURLToPath(new URL('../implementations/', import.meta.url));
  try {
    if (process.argv.length > 6) throw Error('Too many arguments. Quote the display name.');
    const [id, label, source, exportName] = process.argv.slice(2);
    await addImplementation(directory, id, label, source, exportName);
    console.log('Added ' + id + ' at implementations/' + id + '/index.js' +
      (source ? ' using ' + source : ' using a copy of the Serial Fetch starter') + '.');
    console.log('Demo after build: /a/sublimate/?scenario=success&implementation=' + id);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
