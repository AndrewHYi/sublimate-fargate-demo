import { build } from 'esbuild';
import { copyFile, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { readCatalog } from './implementations/catalog.mjs';
import { checkPackagePin } from './implementations/package-pin.mjs';

const manifest = JSON.parse(await readFile('package.json'));
const lock = JSON.parse(await readFile('package-lock.json'));
const registered = await readCatalog('implementations', { packages: true });
const catalog = registered.map(({ id, label }) => ({ id, label }));
const implementations = [{ id: 'sublimate', label: 'Sublimate', package: 'sublimate' }, ...registered];
const options = {
  bundle: true, minify: true, platform: 'browser', format: 'esm', target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"', __VUE_OPTIONS_API__: 'false',
    __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false' },
};

// Each uploader gets its own bundle. Unselected modules never execute in the demo.
const entryPoints = { sublimate: 'web/sublimate.js', ...Object.fromEntries(catalog.map(({ id }) =>
  [id, 'implementations/' + id + '/index.js'])) };
const { metafile } = await build({ ...options, entryPoints, outdir: 'dist/implementations', metafile: true });
for (const candidate of implementations) {
  const info = metafile.outputs['dist/implementations/' + candidate.id + '.js'];
  if (!info?.exports.includes('default')) throw Error('Expected a default uploader export for ' + candidate.id);
  // Serial Fetch is the original in-tree comparison.
  if (candidate.package) checkPackagePin(candidate.package, info.inputs, manifest, lock);
}

const entries = implementations.map(entry =>
  `{ ...${JSON.stringify(entry)}, load: () => import('./implementations/${entry.id}.js') }`);
await build({ ...options,
  stdin: { contents: `import { startDemo } from './web/main.js';\nstartDemo([${entries.join(',')}]);`,
    resolveDir: process.cwd() }, outfile: 'dist/app.js', external: ['./implementations/*.js'],
});
await writeFile('dist/implementations.json', JSON.stringify(catalog) + '\n');
await Promise.all(['index.html', 'style.css'].map(name => copyFile('web/' + name, 'dist/' + name)));

// The parent project supplies the reviewed submissions when assembling a session.
await rm('dist/gallery', { recursive: true, force: true });
const gallery = await stat('session-gallery').catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
if (gallery?.isDirectory()) {
  await cp('session-gallery', 'dist/gallery', { recursive: true });
} else {
  await mkdir('dist/gallery');
  await copyFile('web/gallery-standalone.html', 'dist/gallery/candidates.html');
}
