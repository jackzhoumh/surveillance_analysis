import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstat, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {devNull, tmpdir} from 'node:os';
import path from 'node:path';

// These are the source, runtime, license and tool inputs to the standalone packager.
const paths = [
  'LICENSE', 'THIRD_PARTY_NOTICES.md', 'LICENSES',
  '.gitattributes',
  '.node-version',
  '.npmrc',
  'package.json',
  'package-lock.json',
  'vite.config.mjs',
  'tsconfig.json',
  'analyzer/app',
  'analyzer/common',
  'analyzer/session',
  'analyzer/webui',
  'analyzer/workers',
  'base',
  'build',
  'buildtools',
  'components',
  'config',
  'docs/help',
  'media',
  'public/runtime',
  'third_party',
  'tools/check_release.py',
  'tools/model_git.py',
  'tools/prepare_models.py',
  'tools/npm_archives.py',
  'ui',
];
const builtin = 'components/analysis/detection/models/nanodet-int8.onnx';

async function inputNames(root) {
  const args = ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...paths];
  const options = {cwd: root, encoding: 'utf8'};
  const probe = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], options);
  if (probe.error) throw probe.error;
  const git = ['--no-optional-locks', '-c', 'core.excludesFile=' + devNull];
  if (probe.status === 0 && probe.stdout.trim() === 'true') {
    return execFileSync('git', [...git, ...args], options);
  }
  // Use Git's own ignore rules for an unpacked project, without creating a project index.
  const directory = await mkdtemp(path.join(tmpdir(), 'pages-inputs-'));
  try {
    execFileSync('git', ['init', '--quiet', '--bare', directory], options);
    return execFileSync(
      'git',
      [...git, '--git-dir', directory, '--work-tree', root, ...args],
      options,
    );
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
}

export async function sourceSnapshot(root, destination) {
  const names = (await inputNames(root)).split('\0').filter(Boolean);
  const fingerprint = createHash('sha256');
  for (const name of [...new Set(names)].sort()) {
    if (name === 'third_party/README.md') continue;
    if ((name.endsWith('.onnx') || name.endsWith('.tflite')) && name !== builtin) continue;
    if (name.startsWith('third_party/') && name.includes('/distfiles/')) continue;
    const source = path.join(root, name);
    const stat = await lstat(source).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!stat) continue; // A tracked input may have been removed from the working tree.
    if (!stat.isFile()) throw Error('Expected a regular release input: ' + name);
    const bytes = await readFile(source);
    const digest = createHash('sha256').update(bytes).digest();
    fingerprint.update(name).update('\0').update(digest);
    if (destination) {
      const copy = path.join(destination, name);
      await mkdir(path.dirname(copy), {recursive: true});
      await writeFile(copy, bytes);
    }
  }
  return fingerprint.digest('hex');
}
