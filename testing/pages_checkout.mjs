// Exercise the production fallback without borrowing an installed checkout's dependencies.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {access, copyFile, mkdir, mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {sourceSnapshot} from '../tools/pages/inputs.mjs';

test('Pages rebuilds from an empty Git checkout without installing at its root', async (t) => {
  const project = fileURLToPath(new URL('../', import.meta.url));
  const root = await mkdtemp(path.join(tmpdir(), 'pages-checkout-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  async function copy(name) {
    const target = path.join(root, name);
    await mkdir(path.dirname(target), {recursive: true});
    await copyFile(path.join(project, name), target);
  }

  const fingerprint = await sourceSnapshot(project, root);
  await copy('.gitignore');
  for (const file of ['release.mjs', 'build.mjs', 'inputs.mjs']) await copy('tools/pages/' + file);
  execFileSync('git', ['init', '--quiet', '-b', 'trunk'], {cwd: root});
  execFileSync('git', ['add', '--all'], {cwd: root});
  // Copy only archives validated against the lock. No network or user npm cache is needed.
  execFileSync('python3', ['-B', 'tools/npm_archives.py', '--offline'], {cwd: project});
  const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (name) await copy(entry.resolved.slice('file:'.length));
  }
  assert.equal(await sourceSnapshot(root), fingerprint);
  const log = execFileSync(process.execPath, ['tools/pages/release.mjs', 'prepare'], {
    cwd: root,
    encoding: 'utf8',
    env: {...process.env, SURVEILLANCE_PAGE_PASSWORD: ''},
  });
  assert.match(log, /Rebuilding Pages: index.html missing/);
  assert.match(log, /Verified \d+ npm archives, downloaded 0/);
  assert.deepEqual(await readdir(path.join(root, 'out/pages')), ['index.html']);
  const bytes = await readFile(path.join(root, 'out/pages/index.html'));
  assert.ok(log.includes('SHA-512 ' + createHash('sha512').update(bytes).digest('hex')));
  await assert.rejects(access(path.join(root, 'node_modules')), {code: 'ENOENT'});
});
