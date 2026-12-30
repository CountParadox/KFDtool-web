// Puts everything into one HTML file that opens straight from disk.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const licence = read('LICENSE.txt').trim();
const target = 'chrome89'; // the first version with Web Serial

const bundle = async (entry) => (await build({
  entryPoints: [new URL(entry, import.meta.url).pathname], bundle: true, write: false, format: 'iife',
  target, charset: 'utf8', legalComments: 'none', define: { __LICENCE__: JSON.stringify(licence) },
})).outputFiles[0].text.trim();

const script = await bundle('src/ui/main.js');
const style = await bundle('src/ui/style.css');
if (/<\/script/i.test(script) || /<\/style/i.test(style)) throw new Error('A closing tag inside the bundle');

// Only this script and this style may run, and nothing may be fetched or sent.
const hash = (text) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const policy = `default-src 'none'; script-src ${hash(script)}; style-src ${hash(style)}; base-uri 'none'; form-action 'none'`;

const page = read('src/index.html')
  .replace('<meta charset="utf-8">', (m) => `${m}\n<meta http-equiv="Content-Security-Policy" content="${policy}">`)
  .replace('</head>', () => `<!--\n${licence}\n-->\n<style>${style}</style>\n</head>`)
  .replace('</body>', () => `<script>${script}</script>\n</body>`);
mkdirSync(new URL('dist/', import.meta.url), { recursive: true });
writeFileSync(new URL('dist/KFDtool in the browser.html', import.meta.url), page);
console.log(`dist/KFDtool in the browser.html: ${(page.length / 1024).toFixed(0)} KB`);
