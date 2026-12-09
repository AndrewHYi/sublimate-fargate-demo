// Register the installed GitHub dependency and its uploader export.
import { mkdir, open, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateCatalog } from '../implementations/catalog.mjs';

export async function addImplementation(directory, id, label, source, exportName = 'default') {
  if (!id || !label || !source) throw Error('Usage: node scripts/add-implementation.mjs ID "Display name" package [export-name]');
  if (!/^[a-zA-Z_$][\w$]*$/.test(exportName)) throw Error('Expected a JavaScript export name');
  const catalog = path.join(directory, 'catalog.json');
  const lock = catalog + '.lock';
  // Refuse concurrent edits to the registry. An existing implementation is never overwritten.
  const handle = await open(lock, 'wx');
  const pending = catalog + '.' + process.pid + '.tmp';
  let created = false;
  let entry;
  try {
    const entries = validateCatalog([...JSON.parse(await readFile(catalog, 'utf8')), {id, label, package: source}], { packages: true });
    const code = 'export { ' + (exportName === 'default' ? 'default' : exportName + ' as default') +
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
      ' using ' + source + '.');
    console.log('Demo after build: /a/sublimate/?scenario=success&implementation=' + id);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
