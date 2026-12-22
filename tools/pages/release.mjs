import {createHash} from 'node:crypto';
import {lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {options} from '../../build/release-options.mjs';
import {buildRelease} from './build.mjs';
import {sourceSnapshot} from './inputs.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const manifestFile = path.join(root, 'deploy/pages/manifest.json');
const output = path.join(root, 'out/pages');
const hash = (bytes, algorithm) => createHash(algorithm).update(bytes).digest('hex');

async function regularFile(file) {
  try {
    if ((await lstat(file)).isFile()) return await readFile(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function atomicFile(file, bytes, temporaryParent = path.dirname(file)) {
  await mkdir(path.dirname(file), {recursive: true});
  const dir = await mkdtemp(path.join(temporaryParent, '.pages-'));
  try {
    const staged = path.join(dir, 'pending');
    await writeFile(staged, bytes);
    await rename(staged, file);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}

function manifestFor(bytes, fingerprint, checks) {
  return {
    format: 1,
    demuxer: 'ffmpeg',
    sourceSha256: fingerprint,
    checks,
    bytes: bytes.length,
    htmlSha256: hash(bytes, 'sha256'),
    htmlSha512: hash(bytes, 'sha512'),
  };
}

function passwordless(bytes) {
  const packet = bytes
    .toString('utf8')
    .match(/<script type="application\/json" id="sealed-release">([^<]+)<\/script>/);
  try {
    return Boolean(packet) && JSON.parse(packet[1]).locked === false;
  } catch {
    return false;
  }
}

async function reuseReason(bytes, source, checks, password) {
  if (password) return 'deployment password configured';
  if (!bytes?.length) return 'index.html missing or not a regular file';
  const stored = await regularFile(manifestFile);
  let manifest;
  try {
    manifest = stored && JSON.parse(stored);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (manifest?.format !== 1) return 'missing or invalid release manifest';
  if (manifest.demuxer !== 'ffmpeg') return 'public demuxer not verified';
  if (manifest.sourceSha256 !== source) return 'build inputs changed';
  if (JSON.stringify(manifest.checks) !== JSON.stringify(checks)) return 'startup checks changed';
  if (
    manifest.bytes !== bytes.length ||
    hash(bytes, 'sha512') !== manifest.htmlSha512 ||
    hash(bytes, 'sha256') !== manifest.htmlSha256
  )
    return 'index.html digest mismatch';
  if (!passwordless(bytes)) return 'index.html is locked or malformed';
}

async function checkOutputDirectory() {
  if (
    !(await lstat(output)).isDirectory() ||
    (await readdir(output)).some((name) => name !== 'index.html')
  ) {
    throw Error('Expected a Pages output directory containing only index.html.');
  }
}

async function main() {
  const [command, ...extra] = process.argv.slice(2);
  if (!['prepare', 'register'].includes(command) || extra.length) {
    throw Error('Usage: node tools/pages/release.mjs register|prepare');
  }
  process.chdir(root);
  const password = process.env.SURVEILLANCE_PAGE_PASSWORD ?? '';
  delete process.env.SURVEILLANCE_PAGE_PASSWORD;
  if (/[\r\n]/.test(password)) throw Error('The deployment password must fit on one line.');
  const {checks: configured} = await options([]);
  const checks = [...new Set(['full', ...configured])];
  const fingerprint = await sourceSnapshot(root);
  const file = path.join(root, 'index.html');
  const candidate = await regularFile(file);
  if (command === 'register') {
    if (!candidate?.length || !passwordless(candidate))
      throw Error('Registration requires a passwordless index.html.');
    await buildRelease(root, fingerprint, checks, '', candidate);
    if (
      (await sourceSnapshot(root)) !== fingerprint ||
      !candidate.equals((await regularFile(file)) ?? Buffer.alloc(0))
    ) {
      throw Error('Release inputs or index.html changed during registration.');
    }
    const manifest = manifestFor(candidate, fingerprint, checks);
    await atomicFile(manifestFile, JSON.stringify(manifest, null, 2) + '\n');
    console.log('Registered index.html. SHA-512 ' + manifest.htmlSha512);
    return;
  }

  await mkdir(output, {recursive: true});
  await checkOutputDirectory();
  const reason = await reuseReason(candidate, fingerprint, checks, password);
  let release = candidate;
  if (reason) {
    console.log('Rebuilding Pages: ' + reason);
    release = await buildRelease(root, fingerprint, checks, password);
    if ((await sourceSnapshot(root)) !== fingerprint)
      throw Error('Release inputs changed during the build.');
    await checkOutputDirectory();
  } else {
    console.log('Reusing the registered index.html.');
  }
  await atomicFile(path.join(output, 'index.html'), release, path.dirname(output));
  console.log(
    'Pages index.html: ' +
      release.length +
      ' bytes\nSHA-256 ' +
      hash(release, 'sha256') +
      '\nSHA-512 ' +
      hash(release, 'sha512'),
  );
}

await main();
