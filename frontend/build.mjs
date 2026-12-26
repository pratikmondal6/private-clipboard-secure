import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['src/app.js'],
  bundle: true,
  minify: true,
  format: 'esm',
  target: ['es2022'],
  outfile: 'dist/app.js',
  loader: { '.css': 'css' },
  sourcemap: false
});
await cp('index.html', 'dist/index.html');
await cp('config.js', 'dist/config.js');
console.log('Built frontend into frontend/dist');
