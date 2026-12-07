// Bündelt den Server in eine Datei. npm-Abhängigkeiten bleiben extern,
// das Workspace-Paket @postwerk/shared wird eingebettet.
import { build } from 'esbuild';
import { cpSync, readFileSync, rmSync } from 'node:fs';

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
// Prisma-Migrationen neben das Bundle legen (werden beim Start angewendet, siehe src/db/migrate.ts)
rmSync('dist/migrations', { recursive: true, force: true });
cpSync('prisma/migrations', 'dist/migrations', { recursive: true });
console.log('Server gebaut → dist/index.js (+ dist/migrations)');
