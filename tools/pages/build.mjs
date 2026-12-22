import {execFileSync} from 'node:child_process';
import {constants} from 'node:fs';
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {sourceSnapshot} from './inputs.mjs';

function npm(cwd, args, input) {
  const cli =
    process.env.npm_execpath ||
    (process.platform === 'win32' &&
      path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  execFileSync(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args, {
    cwd,
    input,
    stdio: ['pipe', 'inherit', 'inherit'],
    env: {...process.env, npm_config_offline: 'true', npm_config_update_notifier: 'false'},
  });
}

async function install(root, work) {
  execFileSync('python3', ['-B', 'tools/npm_archives.py', '--pages'], {
    cwd: root,
    stdio: 'inherit',
  });
  const lock = JSON.parse(await readFile(path.join(work, 'package-lock.json'), 'utf8'));
  // Filter only this temporary install. The source fingerprint still covers the
  // complete lockfile, while Pages can build without downloading libmedia.
  const project = JSON.parse(await readFile(path.join(work, 'package.json'), 'utf8'));
  for (const key of Object.keys(lock.packages)) {
    if (!key.startsWith('node_modules/@libmedia/')) continue;
    if (!lock.packages[key].dev) throw Error('Expected a local-only dependency: ' + key);
    const name = key.slice('node_modules/'.length);
    delete lock.packages[key];
    delete lock.packages[''].devDependencies[name];
    delete project.devDependencies[name];
    delete project.overrides[name];
  }
  await writeFile(path.join(work, 'package.json'), JSON.stringify(project));
  await writeFile(path.join(work, 'package-lock.json'), JSON.stringify(lock));
  const archives = new Set(
    Object.entries(lock.packages)
      .filter(([key]) => key)
      .map(([, pkg]) => pkg.resolved),
  );
  for (const locator of archives) {
    const relative = locator.slice('file:'.length);
    if (
      !locator.startsWith('file:third_party/') ||
      path.posix.normalize(relative) !== relative ||
      relative.includes('\\')
    ) {
      throw Error('Expected a project-relative npm tarball');
    }
    const destination = path.join(work, relative);
    await mkdir(path.dirname(destination), {recursive: true});
    await copyFile(path.join(root, relative), destination, constants.COPYFILE_FICLONE);
  }
  npm(work, ['ci', '--offline', '--include=dev', '--include=optional', '--cache', 'out/npm-cache']);
}

// The clean rebuild proves the source binding, including the cleartext startup shell:
// ciphertext and release anchors intentionally differ for every build.
export async function buildRelease(root, fingerprint, checks, password, candidate) {
  const work = await mkdtemp(path.join(tmpdir(), 'surveillance-pages-'));
  try {
    if ((await sourceSnapshot(root, work)) !== fingerprint)
      throw Error('Build inputs changed during capture.');
    await install(root, work);
    const destination = path.join(work, 'out', 'site.html');
    const args = [
      'run',
      'package',
      '--',
      '--output',
      destination,
      '--integrity-checks=' + checks.join(','),
    ];
    if (password) args.push('--password-stdin');
    npm(work, args, password ? Buffer.from(password + '\n') : undefined);

    const {verify, inspectDocument} = await import(
      pathToFileURL(path.join(work, 'build/verify.mjs'))
    );
    const {templateOf} = await import(
      pathToFileURL(path.join(work, 'components/security/document.ts'))
    );
    const bytes = await readFile(destination);
    const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
    const html = decoder.decode(bytes);
    // The working directory is the original checkout, so its local privacy checks also apply.
    const proof = await verify(html, password);
    if (proof.demuxer !== 'ffmpeg') throw Error('Pages requires FFmpeg-only demuxing');
    if (proof.locked !== Boolean(password)) throw Error('Unexpected startup password mode.');
    if (candidate) {
      const original = decoder.decode(candidate);
      const recorded = await verify(original, '');
      const shell = (text) => templateOf(inspectDocument(text).masked)('');
      if (
        recorded.locked ||
        !isDeepStrictEqual(recorded.parts, proof.parts) ||
        shell(original) !== shell(html)
      ) {
        const changed = Object.keys(proof.parts).filter(
          (name) => recorded.parts[name] !== proof.parts[name],
        );
        throw Error(
          'index.html differs from the clean build (' +
            (changed.join(', ') || 'startup shell') +
            '). Run npm run package, then register the new release.',
        );
      }
    }
    execFileSync('python3', ['-B', 'tools/check_release.py', '--sources'], {
      cwd: root,
      stdio: 'inherit',
    });
    return bytes;
  } finally {
    await rm(work, {recursive: true, force: true});
  }
}
