import { join } from 'node:path';
import esbuild from 'esbuild';

const source = import.meta.dirname;

/** @type {import('esbuild').BuildOptions} */
const mainOptions = {
  bundle: true, platform: 'node', target: 'node22', sourcemap: 'linked',
  external: ['electron'],
  supported: { 'dynamic-import': false },
};
/** @type {import('esbuild').BuildOptions} */
const uiOptions = {
  bundle: true, format: 'esm', target: 'chrome140', jsx: 'automatic', sourcemap: 'linked',
  define: { 'process.env.NODE_ENV': '"production"' },
};

// The app loads what this writes: main.cjs runs in the main process, ui.js is the renderer entry and
// ui.css sits next to it. The bundles include the repository dependencies. Electron is provided by the app.
await esbuild.build({ ...mainOptions, absWorkingDir: source, entryPoints: ['main.ts'], outfile: join(source, 'main.cjs') });
await esbuild.build({
  ...uiOptions, absWorkingDir: source, outdir: source,
  entryPoints: ['ui.tsx'],
  plugins: [{ name: 'node-sdk-boundary', setup(builder) {
    builder.onResolve({ filter: /^@lengmoxxl\/sdk$/ }, () => ({ errors: [{ text: '@lengmoxxl/sdk is only available in main.ts' }] }));
  } }],
});
