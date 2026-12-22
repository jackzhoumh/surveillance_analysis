import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const nativeAssets = {
  codec: 'media/decoders/native/codec.wasm',
  jitter: 'components/analysis/motion/jitter-core/jitter.wasm',
  opencv: 'components/analysis/motion/native/opencv.wasm',
  'gpu-factory': 'public/runtime/ort/gpu-factory.js',
  'cpu-factory': 'public/runtime/ort/cpu-factory.js',
  'threads-factory': 'public/runtime/ort/threads.mjs',
  'ort-js': 'public/runtime/ort/ort.js',
  'gpu-wasm': 'public/runtime/ort/gpu.wasm',
  'cpu-wasm': 'public/runtime/ort/cpu.wasm',
  'threads-wasm': 'public/runtime/ort/threads.wasm',
  'lite-wasm': 'node_modules/@litertjs/core/wasm/litert_wasm_internal.wasm',
  'lite-factory': 'node_modules/@litertjs/core/wasm/litert_wasm_internal.js',
  builtin: 'components/analysis/detection/models/nanodet-int8.onnx',
};
export const registeredAssets = [
  'media/decoders/native/codec.mjs',
  'components/analysis/motion/native/opencv.mjs',
  ...Object.values(nativeAssets),
];

// A clean install may ship native files without the compiler. Do not silently
// certify an old binary by hashing it again under a new build receipt.
export function verifyNativeOutputs(artifacts, registries) {
  for (const name of ['ffmpeg', 'opencv', 'onnxruntime', 'kissfft']) {
    const receipt = registries[name + '/build'];
    const expected = name === 'kissfft' ? {[nativeAssets.jitter]: receipt} : receipt?.artifacts;
    if (!expected || !Object.keys(expected).length) throw Error('Missing native receipt: ' + name);
    for (const [file, record] of Object.entries(expected)) {
      const actual = artifacts[file];
      if (!actual || actual.bytes !== record.bytes || actual.sha256 !== record.sha256)
        throw Error('Native output does not match the build receipt: ' + file);
    }
  }
}

export async function notices(output, localLibmedia = false) {
  const root = process.cwd();
  const index = JSON.parse(await readFile('third_party/npm.json', 'utf8'));
  if (!localLibmedia) {
    for (const name of Object.keys(index)) if (name.startsWith('@libmedia/')) delete index[name];
  }
  const catalog = Object.fromEntries(
    await Promise.all(
      Object.entries(index).map(async ([name, file]) => [
        name,
        JSON.parse(await readFile(path.join('third_party', file), 'utf8')),
      ]),
    ),
  );
  const blocks = [
    'Project code · Apache-2.0\n' + (await readFile('LICENSE', 'utf8')),
    await readFile('THIRD_PARTY_NOTICES.md', 'utf8'),
    await readFile('LICENSES/GPL-3.0.txt', 'utf8'),
    await readFile('LICENSES/LGPL-3.0.txt', 'utf8'),
    await readFile('LICENSES/LGPL-2.1.txt', 'utf8'),
    ...(localLibmedia ? [await readFile('LICENSES/libmedia-notices.txt', 'utf8')] : []),
  ];
  for (const [name, meta] of Object.entries(catalog)) {
    const dir = path.join(root, 'node_modules', name);
    let files;
    try {
      files = await readdir(dir);
    } catch {
      continue;
    }
    const licenses = files.filter((f) => /^(licen[sc]e|copying|notice)(\.|$)/i.test(f));
    const texts = [];
    for (const f of licenses) {
      try {
        texts.push(await readFile(path.join(dir, f), 'utf8'));
      } catch {
        /* directories are not license text */
      }
    }
    if (!texts.length) {
      try {
        texts.push(
          await readFile(path.join('third_party', path.dirname(index[name]), 'LICENSE'), 'utf8'),
        );
      } catch {
        // Some upstream packages publish their SPDX declaration in package.json only.
      }
    }
    blocks.push(
      [
        name + ' ' + meta.version,
        String(meta.license ?? 'See upstream license below'),
        meta.url,
        ...texts,
      ].join('\n'),
    );
  }
  for (const [name, dir] of [
    ['FFmpeg 9.1', 'third_party/ffmpeg'],
    ['ONNX Runtime 1.32.0', 'third_party/onnxruntime'],
    ['SciPy 1.18.1 (algorithm reference)', 'third_party/scipy-reference'],
    ['OpenCV 5.1.0', 'third_party/opencv'],
    [
      'Apache-2.0 Optional & Built-in Detection Models (OpenCV Zoo NanoDet-Plus / YOLOX, RT-DETRv2, D-FINE, RF-DETR)',
      'components/analysis/detection/models',
    ],
  ])
    blocks.push(name + '\n' + (await readFile(path.join(dir, 'LICENSE'), 'utf8')));
  blocks.push(
    'AGPL-3.0 Optional upstream downloads or user files, weights excluded (YOLOv10, YOLO11, YOLO12, YOLO26)\n' +
      (await readFile('components/analysis/detection/models/YOLO-LICENSE.txt', 'utf8')),
  );
  blocks.push(
    [
      'KissFFT 131.2.0 (Q31)',
      await readFile('third_party/kissfft/COPYING', 'utf8'),
      await readFile('third_party/kissfft/LICENSES/BSD-3-Clause', 'utf8'),
      await readFile('third_party/opencv/JITTER-NOTICES.txt', 'utf8'),
      await readFile('third_party/opencv/MOTION-NOTICES.txt', 'utf8'),
    ].join('\n'),
  );
  for (const f of (await readdir('third_party/onnxruntime/licenses')).sort())
    blocks.push(f + '\n' + (await readFile('third_party/onnxruntime/licenses/' + f, 'utf8')));
  await mkdir(path.join(output, 'licenses'), {recursive: true});
  await writeFile(
    path.join(output, 'licenses/THIRD-PARTY.txt'),
    blocks.join('\n\n========================================\n\n'),
  );
  const artifacts = {};
  for (const p of registeredAssets) {
    const bytes = await readFile(p);
    artifacts[p] = {bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex')};
  }
  const registries = {};
  for (const name of [
    'ffmpeg/source',
    'ffmpeg/build',
    'onnxruntime/source',
    'onnxruntime/build',
    'onnxruntime/native',
    'opencv/source',
    'opencv/build',
    'kissfft/source',
    'kissfft/build',
    'opencv/jitter-reference',
    'opencv/motion-reference',
    'scipy-reference/source',
  ])
    registries[name] = JSON.parse(await readFile('third_party/' + name + '.json', 'utf8'));
  verifyNativeOutputs(artifacts, registries);
  registries.demuxer = localLibmedia ? 'libmedia' : 'ffmpeg';
  registries.npm = catalog;
  await writeFile(
    path.join(output, 'licenses/manifest.json'),
    JSON.stringify({artifacts, registries}, null, 2) + '\n',
  );
}
