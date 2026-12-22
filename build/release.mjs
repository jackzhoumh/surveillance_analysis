import {productPath, releasePaths} from './release-paths.mjs';
import {build} from 'vite';
import {reportTemplates} from './event-report.mjs';
import config from '../vite.config.mjs';
import {gzipSync} from 'node:zlib';
import {mkdir, readFile, realpath, writeFile, rename, rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {nativeAssets, notices} from './notices.mjs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {host} from './host.mjs';
import {obfuscate, domNames, protectionPlugins} from './obfuscation.mjs';
import {options} from './release-options.mjs';
import {newEnvelope, sealPart} from '../components/security/envelope.ts';
import {policy, DOCTYPE, MASK, sealDocument} from '../components/security/document.ts';
import {checkPrivate, verify, hash} from './verify.mjs';
const settings = await options();
if (settings.localLibmedia) {
  const directory = path.resolve(path.dirname(settings.output));
  await mkdir(directory, {recursive: true});
  if ((await realpath(directory)) !== directory)
    throw Error('Local build output cannot be a symlink.');
}
const demuxModules = new Set();
execFileSync('python3', ['-B', 'build/jitter.py', '--ensure'], {stdio: 'inherit'});
const stub = obfuscate(await readFile('analyzer/workers/bootstrap.js', 'utf8'), 'worker-start');
const definitions = {
  'process.env.NODE_ENV': JSON.stringify('production'),
  __CHECKS__: JSON.stringify(settings.checks),
  __LOCAL_LIBMEDIA__: JSON.stringify(settings.localLibmedia),
  __WORKER_BOOT__: JSON.stringify(stub),
  __REPORT_TEMPLATES__: JSON.stringify(await reportTemplates()),
};

const staging = 'out/portable-stage';
const jobStage = path.join(staging, 'build-' + process.pid);
await mkdir(staging, {recursive: true});
const parts = new Map();
const targets = {
  boot: 'analyzer/app/startup.ts',
  main: 'analyzer/app/main.tsx',
  'lite-api': 'components/analysis/detection/litert-api.ts',
  ...Object.fromEntries(
    ['index', 'playback', 'download', 'analysis', 'inference', 'coordinator'].map((n) => [
      'worker-' + n,
      'analyzer/workers/' + n + '.worker.ts',
    ]),
  ),
};
for (const [name, entry] of Object.entries(targets)) {
  const output = await build({
    configFile: false,
    define: definitions,
    resolve: config.resolve,
    worker: {plugins: () => protectionPlugins()},
    publicDir: false,
    logLevel: 'error',
    plugins: [
      ...protectionPlugins(),
      {
        name: 'worker-local-assets',
        enforce: 'pre',
        resolveId(id) {
          if (settings.localLibmedia) return;
          if (id.startsWith('@libmedia/'))
            throw Error('Unexpected libmedia import in public build');
          if (id === '../formats/libmedia') return '\0ffmpeg-only';
        },
        load(id) {
          if (id === '\0ffmpeg-only') return 'export const openPackets = undefined;';
        },
        transform(code, id) {
          if (id.endsWith('/@litertjs/core/dist/index.js')) {
            // Use the authenticated factory and the single device admitted by the scheduler.
            const loader = 'return createWasmLib(LiteRt, jsFilePath);';
            const environment = 'await Environment.create()';
            const partial = 'if (acceleratorRequested && !compiledModel.isFullyAccelerated) {';
            if (!code.includes(loader) || !code.includes(environment) || !code.includes(partial))
              throw Error('Unrecognized LiteRT loader');
            return code
              .replace(loader, 'return createWasmLib(LiteRt);')
              .replace(
                partial,
                partial +
                  `if (isWebGpu) { compiledModel.delete(); throw Error('LiteRT graph requires CPU operators'); }`,
              )
              .replace(
                environment,
                'await Environment.create({webGpuDevice: globalThis.__deskLiteDevice})',
              );
          }
          if (id.endsWith('/native/codec.mjs') || id.endsWith('/native/opencv.mjs'))
            return code.replaceAll('import.meta.url', JSON.stringify('data:text/javascript,'));
          // libmedia's threaded runner is unreachable in the worker-local demux build.
          if (
            id.includes('/@libmedia/cheap/') &&
            code.includes('WebAssemblyRunnerWorker') &&
            code.includes('new Worker(')
          )
            return code.replace(
              /new Worker\(new URL\([^)]*WebAssemblyRunnerWorker[^)]*\)[^;]*?\)/g,
              '(()=>{throw Error("Use the application worker pool")})()',
            );
        },
      },
    ],
    build: {
      write: false,
      outDir: staging,
      target: 'es2022',
      reportCompressedSize: false,
      lib: {entry, name: 'DeskEntry', formats: ['iife'], fileName: () => name + '.js'},
      rolldownOptions: {output: {codeSplitting: false}},
      minify: true,
    },
  });
  const outputs = (Array.isArray(output) ? output : [output]).flatMap((v) => v.output);
  const chunks = outputs.filter((c) => c.type === 'chunk');
  if (chunks.length !== 1) throw Error('Expected a single bundled entry for ' + name);
  for (const id of Object.keys(chunks[0].modules)) {
    const file = id.replaceAll('\\', '/');
    if (file.includes('/@libmedia/') || file.endsWith('/media/formats/libmedia.ts'))
      demuxModules.add(file);
  }
  parts.set(name, Buffer.from(chunks[0].code));
  for (const item of outputs)
    if (item.type === 'asset' && item.fileName.endsWith('.css'))
      parts.set('styles', Buffer.from(item.source));
}
const bundledLibmedia = demuxModules.size > 0;
if (bundledLibmedia !== settings.localLibmedia)
  throw Error('Bundled demuxer does not match the requested release mode');
console.log('libmedia modules in output:', demuxModules.size);
await notices(jobStage, settings.localLibmedia);
for (const [key, file] of Object.entries({
  ...nativeAssets,
  notices: jobStage + '/licenses/THIRD-PARTY.txt',
  manifest: jobStage + '/licenses/manifest.json',
})) {
  parts.set(key, await readFile(file));
}
await rm(jobStage, {recursive: true, force: true});
const bootstrap = parts
  .get('boot')
  .toString()
  .replace(/<\/script/gi, '<\\/script');
parts.delete('boot');
const stamp = createHash('sha256').update(bootstrap).digest('base64');
const watch = obfuscate(await readFile('analyzer/app/startup-watch.js', 'utf8'), 'startup-watch');
const watchStamp = createHash('sha256').update(watch).digest('base64');
const csp = policy(stamp, watchStamp);
const {header, key} = await newEnvelope(settings.password);
const cacheDir = path.join(staging, 'xz');
await mkdir(cacheDir, {recursive: true});
for (const [name, bytes] of parts) {
  checkPrivate(name, bytes);
  const codec =
    settings.compression === 'xz' ||
    (settings.compression === 'mixed' &&
      ['gpu-wasm', 'cpu-wasm', 'threads-wasm', 'opencv', 'lite-wasm'].includes(name))
      ? 'xz'
      : 'gzip';
  let packed;
  if (codec === 'gzip') packed = gzipSync(bytes, {level: 9});
  else {
    const cached = path.join(cacheDir, hash(bytes) + '.xz');
    try {
      packed = await readFile(cached);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      packed = execFileSync(
        'python3',
        [
          '-c',
          'import lzma,sys;sys.stdout.buffer.write(lzma.compress(sys.stdin.buffer.read(),format=lzma.FORMAT_XZ,check=lzma.CHECK_CRC32,preset=6))',
        ],
        {input: bytes, maxBuffer: bytes.length + 65536},
      );
      await atomic(cached, packed);
    }
  }
  await sealPart(header, key, {name, codec, bytes: bytes.length}, packed);
}
const masked = (await readFile('build/shell.html', 'utf8'))
  .trimEnd()
  .slice(DOCTYPE.length)
  .replace('%%ANCHOR%%', () => MASK)
  .replace('%%CSP%%', () => csp)
  .replace('%%HASH%%', () => stamp)
  .replace('%%WATCH_HASH%%', () => watchStamp)
  .replace('%%WATCH%%', () => watch)
  .replace('%%PACKET%%', () => JSON.stringify(header))
  .replace('%%BOOT%%', () => bootstrap);
const html = await sealDocument(masked, host, csp);
const report = await verify(html, settings.password, parts);
if (report.demuxer !== (settings.localLibmedia ? 'libmedia' : 'ffmpeg'))
  throw Error('Wrong demuxer in the embedded manifest');
const scan = JSON.parse(
  execFileSync('python3', ['tools/check_release.py', '--sources'], {encoding: 'utf8'}),
);
async function atomic(filename, data) {
  await mkdir(path.dirname(filename), {recursive: true});
  const tmp = filename + '.tmp-' + process.pid;
  try {
    await writeFile(tmp, data);
    await rename(tmp, filename);
  } finally {
    await rm(tmp, {force: true});
  }
}
const official = productPath;
const publish =
  !settings.output || releasePaths.some((p) => path.resolve(p) === path.resolve(settings.output));
const output = publish ? official : settings.output;
if (publish) {
  const work = path.join(staging, 'publish-' + process.pid);
  await mkdir(work, {recursive: true});
  try {
    const sealed = path.join(work, 'release.html');
    await writeFile(sealed, html);
    const pairs = releasePaths.map((target) => [sealed, target]);
    for (const algorithm of ['sha256', 'sha512']) {
      const source = path.join(work, algorithm);
      await writeFile(source, report[algorithm] + '  surveillance_analysis.html\n');
      pairs.push([source, 'out/release/surveillance_analysis.html.' + algorithm]);
    }
    const receipt = path.join(work, 'protection.json');
    await writeFile(
      receipt,
      JSON.stringify(
        {
          ...report,
          ...scan,
          paths: releasePaths,
          checks: settings.checks,
          compression: settings.compression,
        },
        null,
        2,
      ) + '\n',
    );
    pairs.push([receipt, 'out/release/protection.json']);
    execFileSync('python3', ['build/publish.py'], {input: JSON.stringify(pairs)});
  } finally {
    await rm(work, {recursive: true, force: true});
  }
} else await atomic(output, html);
await atomic(staging + '/dom-names.json', JSON.stringify(domNames));
console.log(
  JSON.stringify(
    {
      output,
      demuxer: report.demuxer,
      paths: publish ? releasePaths : [output],
      bytes: report.bytes,
      sha256: report.sha256,
      sha512: report.sha512,
      locked: report.locked,
      checks: settings.checks,
      compression: settings.compression,
      private_matches: scan.private_matches,
    },
    null,
    2,
  ),
);
