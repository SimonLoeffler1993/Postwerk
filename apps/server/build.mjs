// Bündelt den Server in eine Datei. npm-Abhängigkeiten bleiben extern,
// das Workspace-Paket @postwerk/shared wird eingebettet.
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const external = Object.keys(pkg.dependencies ?? {});

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: true,
  external: [...external, 'node:*'],
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
  define: { 'process.env.POSTWERK_VERSION': JSON.stringify(process.env.POSTWERK_VERSION ?? pkg.version) },
});
console.log('Server gebaut → dist/index.js');
