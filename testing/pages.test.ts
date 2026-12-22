import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {sourceSnapshot} from '../tools/pages/inputs.mjs';
import {options} from '../build/release-options.mjs';

test('libmedia is explicit, isolated and cannot override a public destination', async () => {
  const standard = await options([]);
  assert.equal(standard.localLibmedia, false);
  assert.equal(standard.output, undefined);
  const local = await options(['--local-libmedia']);
  assert.equal(local.localLibmedia, true);
  assert.equal(local.output, 'out/local-libmedia/surveillance_analysis.html');
  await assert.rejects(options(['--local-libmedia', '--output', 'index.html']), /fixed output/);
});

test('npm archive paths and contents are verified before an offline install', async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'pages-archives-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const folder = path.join(root, 'third_party', 'fixture');
  const archive = path.join(folder, 'distfiles', 'fixture-1.0.0.tgz');
  await fs.mkdir(path.dirname(archive), {recursive: true});
  await fs.mkdir(path.join(root, 'tools'));
  await fs.copyFile(
    new URL('../tools/npm_archives.py', import.meta.url),
    path.join(root, 'tools/npm_archives.py'),
  );
  const bytes = Buffer.from('locked archive bytes');
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const url = 'https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz';
  const source = {name: 'fixture', version: '1.0.0', url, integrity};
  await fs.writeFile(path.join(folder, 'source.json'), JSON.stringify(source));
  await fs.writeFile(
    path.join(root, 'third_party/npm.json'),
    JSON.stringify({fixture: 'fixture/source.json'}),
  );
  await fs.writeFile(path.join(root, 'package.json'), '{"dependencies":{"fixture":"1.0.0"}}');
  const lock = {
    packages: {
      '': {dependencies: {fixture: '1.0.0'}},
      'node_modules/fixture': {version: '1.0.0', resolved: url, integrity},
    },
  };
  await fs.writeFile(path.join(root, 'package-lock.json'), JSON.stringify(lock));
  const run = (arg: string) =>
    spawnSync('python3', ['-B', 'tools/npm_archives.py', arg], {cwd: root, encoding: 'utf8'});
  assert.match(run('--offline').stderr, /Unexpected archive path/);
  assert.equal(run('--rewrite-lock').status, 0);
  assert.match(run('--offline').stderr, /Missing or invalid archive/);
  await fs.writeFile(archive, bytes);
  assert.equal(run('--offline').status, 0);
  await fs.writeFile(archive, 'damaged bytes');
  assert.match(run('--offline').stderr, /Missing or invalid archive/);
});

test('Pages reuses a registered artifact in an unpacked project and a Git checkout', async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'pages-test-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  for (const file of [
    'tools/pages/release.mjs',
    'tools/pages/inputs.mjs',
    'tools/pages/build.mjs',
    'build/release-options.mjs',
  ]) {
    await fs.mkdir(path.join(root, path.dirname(file)), {recursive: true});
    await fs.copyFile(new URL('../' + file, import.meta.url), path.join(root, file));
  }
  async function write(file: string, value: string) {
    await fs.mkdir(path.join(root, path.dirname(file)), {recursive: true});
    await fs.writeFile(path.join(root, file), value);
  }
  const checks = ['full', 'feishu', 'kdocs'];
  const html = '<script type="application/json" id="sealed-release">{"locked":false}</script>';
  const manifestPath = 'deploy/pages/manifest.json';
  const published = path.join(root, 'out/pages/index.html');
  await write('config/protection.json', JSON.stringify({integrity: {checks}}));
  await write('docs/help/zh-CN.json', '{}');
  await write('tools/npm_archives.py', 'raise SystemExit("fixture build stopped")\n');
  await write('index.html', html);
  const fingerprint = await sourceSnapshot(root);
  const manifest = {
    format: 1,
    demuxer: 'ffmpeg',
    sourceSha256: fingerprint,
    checks,
    bytes: Buffer.byteLength(html),
    htmlSha256: createHash('sha256').update(html).digest('hex'),
    htmlSha512: createHash('sha512').update(html).digest('hex'),
  };
  await write(manifestPath, JSON.stringify(manifest));
  function run(password = '', command = 'prepare') {
    const env = {
      ...process.env,
      SURVEILLANCE_PAGE_PASSWORD: password,
      SURVEILLANCE_INTEGRITY_CHECKS: checks.join(','),
    };
    return spawnSync(process.execPath, ['tools/pages/release.mjs', command], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
  }
  assert.match(run().stdout, /Reusing the registered/);
  execFileSync('git', ['init', '--quiet', '-b', 'trunk'], {cwd: root});
  execFileSync('git', ['add', '--', 'docs/help', 'tools', 'build', 'config'], {cwd: root});
  await write('README.md', 'New hosting instructions.');
  await write('.github/workflows/pages.yml', 'name: Changed\n');
  await write('.gitlab-ci.yml', 'deploy-pages: {}\n');
  await write('docs/BUILD.md', 'Publishing instructions.');
  assert.equal(await sourceSnapshot(root), fingerprint);
  assert.equal(run().status, 0);
  assert.equal(await fs.readFile(published, 'utf8'), html);

  async function failed(reason: RegExp, password = '') {
    const result = run(password);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, reason);
    assert.match(result.stderr, /fixture build stopped/);
    if (password) assert.ok(!(result.stdout + result.stderr).includes(password));
    assert.equal(await fs.readFile(published, 'utf8'), html);
  }
  await write(manifestPath, JSON.stringify({...manifest, demuxer: 'libmedia'}));
  await failed(/public demuxer not verified/);
  await write(manifestPath, JSON.stringify(manifest));
  await failed(/deployment password configured/, randomUUID());
  await write('docs/help/zh-CN.json', '{"new":true}');
  await failed(/build inputs changed/);
  await write('docs/help/zh-CN.json', '{}');
  await write('public/runtime/ort/gpu.wasm', 'updated runtime');
  await failed(/build inputs changed/);
  await fs.unlink(path.join(root, 'public/runtime/ort/gpu.wasm'));
  await write('index.html', html.replace('false', 'xxxxx'));
  await failed(/digest mismatch/);
  await fs.unlink(path.join(root, 'index.html'));
  await failed(/index.html missing/);
  await write('index.html', html);
  await write(manifestPath, '{');
  await failed(/invalid release manifest/);
  await fs.unlink(path.join(root, manifestPath));
  await failed(/missing or invalid release manifest/);
  await write('index.html', html.replace('false', 'true'));
  assert.match(run('', 'register').stderr, /requires a passwordless index.html/);
  await write('out/pages/extra.txt', 'keep');
  assert.match(run().stderr, /containing only index.html/);
});
