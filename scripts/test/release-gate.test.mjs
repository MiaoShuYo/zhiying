import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../release-gate.mjs', import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const command = (id, code, phase) => ({
  id, phase, blocking: true, kind: 'auto', type: 'command', command: `node -e "process.exit(${code})"`,
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'm2v-release-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const matrixPath = join(dir, 'matrix.json');
  const json = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value));
  return {
    dir, json, matrixPath,
    run(matrix, ...flags) {
      json('matrix.json', { version: 1, ...matrix });
      const reportDir = join(dir, 'report');
      const child = spawnSync(process.execPath, [script, '--matrix', matrixPath, '--report-dir', reportDir, ...flags], { encoding: 'utf8' });
      assert.ok([0, 1].includes(child.status), child.stderr || String(child.error));
      return { code: child.status, report: JSON.parse(readFileSync(join(reportDir, 'report.json'), 'utf8')) };
    },
  };
}

test('fail-fast continues after an allowed skip, marks later items untested, and still cleans up', t => {
  const ctx = fixture(t);
  const { code, report } = ctx.run({ items: [
    command('skip', 77),
    command('selfcheck-start', 0, 'selfcheck'),
    command('fail', 1, 'selfcheck'),
    command('never', 0),
    command('selfcheck-stop', 0, 'selfcheck'),
  ] }, '--fail-fast');
  assert.equal(code, 1);
  assert.deepEqual(Object.fromEntries(report.items.map(item => [item.id, item.status])), {
    skip: 'skip', 'selfcheck-start': 'pass', fail: 'fail', 'selfcheck-stop': 'pass', never: 'untested',
  });
});

test('freeze accepts rebuilt hashes but rejects a mismatched sidecar; device evidence must match the build', t => {
  const ctx = fixture(t);
  const version = '1.2.3';
  const profile = 'full';
  const setupSha256 = sha('installer bytes');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  writeFileSync(join(ctx.dir, 'Zhiying-Setup.exe'), 'installer bytes');
  const sidecar = join(ctx.dir, 'Zhiying-Setup.exe.sha256');
  writeFileSync(sidecar, `${setupSha256}  Zhiying-Setup.exe\n`);
  mkdirSync(join(ctx.dir, 'desktop', 'product'), { recursive: true });
  ctx.json('desktop/product/release-manifest.json', { version, profile });
  ctx.json('release-info.json', { version, profile, setup: { sha256: setupSha256 }, payload: { source: 'desktop/product' } });
  const matrix = {
    binding: { expectVersion: version, artifacts: [
      { id: 'installer', path: join(ctx.dir, 'Zhiying-Setup.exe'), sha256: sha('old build') },
      { id: 'release-info', path: join(ctx.dir, 'release-info.json') },
      { id: 'installer-sha256', path: sidecar },
      { id: 'desktop-payload', path: join(ctx.dir, 'desktop', 'product') },
    ] },
    items: [
      { id: 'artifact-sha256', kind: 'auto', blocking: true, type: 'sha256' },
      { id: 'qa', kind: 'real-device', blocking: true, evidence: join(ctx.dir, 'qa.json') },
    ],
  };
  const record = { id: 'qa', status: 'pass', operator: 'QA', recordedAt: '2026-12-19', environment: 'VM', details: 'Tested' };
  ctx.json('qa.json', { ...record, binding: { commit, version, setupSha256: sha('old build') } });
  assert.equal(ctx.run(matrix, '--only', 'qa').report.items[0].status, 'untested');
  ctx.json('qa.json', { ...record, binding: { commit, version, setupSha256 } });
  assert.equal(ctx.run(matrix, '--freeze-hashes').code, 0);
  assert.equal(JSON.parse(readFileSync(ctx.matrixPath, 'utf8')).binding.artifacts[0].sha256, setupSha256);
  writeFileSync(sidecar, `${sha('incorrect')}  Zhiying-Setup.exe\n`);
  assert.equal(ctx.run(matrix, '--freeze-hashes', '--only', 'artifact-sha256').code, 1);
  assert.equal(JSON.parse(readFileSync(ctx.matrixPath, 'utf8')).binding.artifacts[0].sha256, sha('old build'));
  writeFileSync(sidecar, `${setupSha256}  Zhiying-Setup.exe\n`);
  ctx.json('desktop/product/release-manifest.json', { version, profile: 'lite' });
  assert.equal(ctx.run(matrix, '--freeze-hashes', '--only', 'artifact-sha256').code, 1);
});
