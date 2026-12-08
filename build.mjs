import { build } from 'esbuild';
import { copyFile, writeFile } from 'node:fs/promises';
import { readCatalog } from './implementations/catalog.mjs';

const catalog = await readCatalog('implementations');
const implementations = [{ id: 'sublimate', label: 'Sublimate' }, ...catalog];
const options = {
  bundle: true, minify: true, platform: 'browser', format: 'esm', target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"', __VUE_OPTIONS_API__: 'false',
    __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false' },
};

// Each uploader gets its own bundle. Unselected modules never execute in the demo.
const entryPoints = { sublimate: 'web/sublimate.js', ...Object.fromEntries(catalog.map(({ id }) =>
  [id, 'implementations/' + id + '/index.js'])) };
const { metafile } = await build({ ...options, entryPoints, outdir: 'dist/implementations', metafile: true });
for (const [file, info] of Object.entries(metafile.outputs)) {
  if (!info.exports?.includes('default')) throw Error('Expected a default uploader export from ' + info.entryPoint + ' for ' + file);
}

const entries = implementations.map(entry =>
  `{ ...${JSON.stringify(entry)}, load: () => import('./implementations/${entry.id}.js') }`);
await build({ ...options,
  stdin: { contents: `import { startDemo } from './web/main.js';\nstartDemo([${entries.join(',')}]);`,
    resolveDir: process.cwd() }, outfile: 'dist/app.js', external: ['./implementations/*.js'],
});
await writeFile('dist/implementations.json', JSON.stringify(catalog) + '\n');
await Promise.all(['index.html', 'style.css'].map(name => copyFile('web/' + name, 'dist/' + name)));
