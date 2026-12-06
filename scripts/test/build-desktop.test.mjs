import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyFullProfileDirectory } from '../build-desktop.mjs';

test('full runtime copy omits debug-only files and keeps runtime binaries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'm2v-full-copy-'));
  const source = join(root, 'source');
  const output = join(root, 'output');
  try {
    mkdirSync(join(source, 'nested'), { recursive: true });
    for (const name of ['libtriton.ilk', 'libtriton.pdb', 'index.js.map']) {
      writeFileSync(join(source, 'nested', name), 'build-only');
    }
    writeFileSync(join(source, 'nested', 'runtime.dll'), 'runtime');
    writeFileSync(join(source, 'nested', 'server.js'), 'runtime');

    await copyFullProfileDirectory(source, output);

    for (const name of ['libtriton.ilk', 'libtriton.pdb', 'index.js.map']) {
      assert.equal(existsSync(join(output, 'nested', name)), false, `${name} should be omitted`);
    }
    assert.equal(existsSync(join(output, 'nested', 'runtime.dll')), true);
    assert.equal(existsSync(join(output, 'nested', 'server.js')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('web runtime copy omits generated project audio but keeps app sounds and demo media', async () => {
  const root = mkdtempSync(join(tmpdir(), 'm2v-full-web-copy-'));
  const source = join(root, 'source');
  const output = join(root, 'output');
  try {
    mkdirSync(join(source, 'public', 'audio', 'sfx'), { recursive: true });
    mkdirSync(join(source, 'assets', 'demo', 'audio'), { recursive: true });
    writeFileSync(join(source, 'public', 'audio', 'project-voice.wav'), 'generated project audio');
    writeFileSync(join(source, 'public', 'audio', 'sfx', 'click.wav'), 'bundled app sound');
    writeFileSync(join(source, 'assets', 'demo', 'audio', 'demo.wav'), 'demo media');

    await copyFullProfileDirectory(source, output, { excludeProjectAudio: true });

    assert.equal(existsSync(join(output, 'public', 'audio')), true, 'runtime audio directory should exist');
    assert.equal(existsSync(join(output, 'public', 'audio', 'project-voice.wav')), false);
    assert.equal(existsSync(join(output, 'public', 'audio', 'sfx', 'click.wav')), true);
    assert.equal(existsSync(join(output, 'assets', 'demo', 'audio', 'demo.wav')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
