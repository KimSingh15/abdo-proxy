#!/usr/bin/env node
/**
 * Secret & personal-data leak guard for Abdo Proxy (@abdelrhman0536).
 * Scans every repository file before commits/CI to ensure zero real API keys,
 * personal usernames, or private upstream domains ever slip into git.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const BINARY_EXTS = new Set(['.png', '.jpg', '.jpeg', '.ico', '.gif', '.webp', '.woff2']);

const FORBIDDEN = [
  { name: 'real API key pattern (sk-...)', re: /\bsk-[A-Za-z0-9]{16,}\b/g },
  { name: 'private Windows username path', re: /Body&Adam/gi },
  { name: 'private upstream domain (12zx)', re: /12zx\.net/gi },
  { name: 'private upstream domain (openminds)', re: /openminds\.one/gi },
  { name: 'private upstream domain (chatflowsai)', re: /chatflowsai\.com/gi },
  { name: 'private bridge name (solbridge)', re: /\bsolbridge\b/gi },
];

const hits = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    if (full.endsWith(path.join('scripts', 'check-leaks.mjs'))) continue;
    if (BINARY_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
    const text = fs.readFileSync(full, 'utf8');
    const rel = path.relative(root, full);
    for (const { name, re } of FORBIDDEN) {
      re.lastIndex = 0;
      const m = re.exec(text);
      // A scan can run against a checkout with private runtime files. Never
      // copy even the start of a matching credential into logs or CI output.
      if (m) hits.push(`${rel}: matched ${name}`);
    }
  }
}

walk(root);
if (hits.length) {
  console.error('LEAK CHECK FAILED:');
  for (const h of hits) console.error('  - ' + h);
  process.exit(1);
}
console.log('Leak check PASSED — zero secrets or personal identifiers found.');
