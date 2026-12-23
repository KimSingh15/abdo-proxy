import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const sourceGuard = fileURLToPath(new URL('../scripts/check-leaks.mjs', import.meta.url));

test('leak guard detects synthetic credentials without printing credential fragments', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'abdo-leak-guard-'));
  try {
    const scripts = path.join(temp, 'scripts');
    mkdirSync(scripts, { recursive: true });
    const guard = path.join(scripts, 'check-leaks.mjs');
    writeFileSync(guard, readFileSync(sourceGuard));
    const syntheticKey = `sk-${'A'.repeat(32)}`;
    writeFileSync(path.join(temp, 'fixture.txt'), syntheticKey);
    const result = spawnSync(process.execPath, [guard], { cwd: temp, encoding: 'utf8' });
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    assert.equal(result.status, 1);
    assert.match(output, /fixture\.txt: matched real API key pattern/);
    assert.ok(!output.includes(syntheticKey));
    assert.ok(!output.includes(syntheticKey.slice(0, 12)));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('leak guard accepts a clean isolated release directory', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'abdo-leak-clean-'));
  try {
    const scripts = path.join(temp, 'scripts');
    mkdirSync(scripts, { recursive: true });
    const guard = path.join(scripts, 'check-leaks.mjs');
    writeFileSync(guard, readFileSync(sourceGuard));
    writeFileSync(path.join(temp, 'source.txt'), 'safe synthetic source fixture');
    const result = spawnSync(process.execPath, [guard], { cwd: temp, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Leak check PASSED/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
