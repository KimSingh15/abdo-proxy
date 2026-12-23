import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const payloads = {
  serverJsContent: 'src/server.mjs',
  dashboardJsContent: 'src/dashboard.mjs',
  compactionJsContent: 'src/compaction.mjs',
  summaryJsContent: 'src/summary.mjs',
  dashboardHtmlContent: 'public/dashboard.html',
};

for (const name of ['install-abdo-proxy.ps1', 'update-abdo-proxy.ps1']) {
  test(`${name} embeds the current runtime`, () => {
    const script = read(name);
    for (const [variable, file] of Object.entries(payloads)) {
      const matches = [...script.matchAll(new RegExp(`^\\$${variable} = @'\n([\\s\\S]*?)\n'@$`, 'gm'))];
      assert.equal(matches.length, 1, `Expected exactly one ${variable} payload in ${name}`);
      assert.ok(matches[0][1] === read(file), `${name} differs from ${file}; run npm run build:ps1`);
    }
  });
}
