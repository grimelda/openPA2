#!/usr/bin/env node
// Builds the single-file laptop download: the bridge with every file of the web app embedded,
// so `node openpa2.mjs` is all it takes, with no repository, no npm install and no internet.
//   node tools/build-standalone.mjs [webDir] [out] [version]
//   defaults: web  dist/openpa2.mjs  dev
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [webDir = path.join(root, 'web'), out = path.join(root, 'dist/openpa2.mjs'), version = 'dev'] = process.argv.slice(2);

const files = {};
(function walk(d, rel) {
  for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p, `${rel}${e.name}/`);
    else if (!e.name.startsWith('.')) files[`${rel}${e.name}`] = fs.readFileSync(p).toString('base64');
  }
})(path.resolve(webDir), '/');

let src = fs.readFileSync(path.join(root, 'bridge/pa2-bridge.mjs'), 'utf8');
const swap = (re, text) => { if (!re.test(src)) throw new Error(`build-standalone: ${re} not found in the bridge`); src = src.replace(re, () => text); };
swap(/^const EMBEDDED = null;$/m, `const EMBEDDED = ${JSON.stringify(files, null, 0).replace(/","/g, '",\n"')};`);
swap(/^const VERSION = 'dev';$/m, `const VERSION = ${JSON.stringify(version)};`);
swap(/^\/\/ PA2 bridge:/m, `// openPA2 ${version}: single-file laptop bridge. Run it with:  node openpa2.mjs   (Node.js 18 or newer)\n// Generated from https://github.com/grimelda/openPA2 by tools/build-standalone.mjs; edit bridge/ and web/ there.\n//\n// PA2 bridge:`);

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, src);
console.log(`wrote ${out}: ${Object.keys(files).length} files, ${(src.length / 1024).toFixed(0)} KB`);
