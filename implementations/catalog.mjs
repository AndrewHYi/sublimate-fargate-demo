import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const reserved = ['default', 'evaporate', 'evaporatejs', 'sublimate'];

export function validateCatalog(entries, { packages = false } = {}) {
  if (!Array.isArray(entries)) throw new Error('Expected an array of upload implementations');
  const ids = new Set(reserved);
  const labels = new Set(['sublimate', 'before · evaporatejs', 'after · sublimate', 'project readme']);
  return entries.map(entry => {
    const { id, label } = entry ?? {};
    if (typeof id !== 'string' || id.length > 64 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id))
      throw new Error('Expected a lowercase implementation id such as serial-fetch');
    if (ids.has(id)) throw new Error('Duplicate or reserved implementation id: ' + id);
    if (typeof label !== 'string' || !label.trim() || label.length > 80 || /[\u0000-\u001f\u007f]/.test(label))
      throw new Error('Invalid implementation label for ' + id);
    const displayName = label.trim();
    const name = displayName.toLowerCase();
    if (labels.has(name)) throw new Error('Duplicate or reserved implementation label: ' + displayName);
    labels.add(name);
    ids.add(id);
    if (packages && id !== 'serial-fetch') {
      if (typeof entry.package !== 'string' || !/^(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(entry.package))
        throw new Error('Expected an installed package name for ' + id);
      return { id, label: displayName, package: entry.package };
    }
    return { id, label: displayName };
  });
}

export async function readCatalog(directory, options) {
  const entries = validateCatalog(JSON.parse(await readFile(join(directory, 'catalog.json'), 'utf8')), options);
  const ids = new Set(entries.map(entry => entry.id));
  for (const folder of await readdir(directory, { withFileTypes: true })) {
    if (folder.isDirectory() && !ids.has(folder.name) && (await readdir(join(directory, folder.name))).includes('index.js')) {
      throw Error('Missing catalog entry for implementations/' + folder.name + '/index.js');
    }
  }
  return entries;
}
