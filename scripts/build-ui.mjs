import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(PLUGIN_ROOT, 'dist');

async function build() {
  fs.mkdirSync(DIST_DIR, { recursive: true });

  const result = await esbuild.build({
    entryPoints: [path.join(PLUGIN_ROOT, 'ui', 'app.js')],
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    write: false,
  });

  const bundledJs = result.outputFiles[0].text;
  const css = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'styles.css'), 'utf8');
  const template = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'template.html'), 'utf8');

  const html = template
    .replace('/*__INLINE_CSS__*/', () => css)
    .replace('/*__INLINE_JS__*/', () => bundledJs);

  const outPath = path.join(DIST_DIR, 'dashboard.html');
  fs.writeFileSync(outPath, html, 'utf8');

  const sizeKb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
  console.log(`Built ${outPath} (${sizeKb} KB)`);
}

build().catch((err) => {
  console.error('Failed to build UI:', err);
  process.exit(1);
});
