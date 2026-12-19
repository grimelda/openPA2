#!/usr/bin/env node
// Cache-busting for the hosted web app. GitHub Pages lets browsers reuse files for 10 minutes,
// and ES modules import each other, so a fresh deploy could keep running old code. This appends
// ?v=<version> to every local script/style reference and import, and renames the offline cache.
//   node tools/stamp-version.mjs <dir> <version>
import fs from 'node:fs';
import path from 'node:path';

const [dir, version] = process.argv.slice(2);
if (!dir || !version) { console.error('usage: stamp-version.mjs <dir> <version>'); process.exit(2); }
const stamp = (spec) => (/^\.{1,2}\//.test(spec) || /^(js|css)\//.test(spec) ? `${spec.split('?')[0]}?v=${version}` : spec);

function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { walk(p); continue; }
    let s = fs.readFileSync(p, 'utf8');
    const before = s;
    if (p.endsWith('.js') && !p.endsWith('sw.js')) {
      s = s.replace(/(\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(['"])([^'"]+)\2/g, (m, a, q, spec) => `${a}${q}${stamp(spec)}${q}`);
    } else if (p.endsWith('.html')) {
      s = s.replace(/(src|href)="((?:js|css)\/[^"]+)"/g, (m, a, spec) => `${a}="${stamp(spec)}"`);
    } else if (p.endsWith('sw.js')) {
      s = s.replace(/const CACHE = '[^']*';/, `const CACHE = 'openpa2-${version}';`);
    }
    if (s !== before) fs.writeFileSync(p, s);
  }
}
walk(dir);
console.log(`stamped ${dir} with v=${version}`);
