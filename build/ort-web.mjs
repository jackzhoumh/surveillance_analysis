// Compile both parts of the official Web runtime to self-contained classic scripts.
import {build} from 'vite';
import {fixDequantization} from './ort-quantization.mjs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile, copyFile} from 'node:fs/promises';
const root = process.cwd(),
  src = path.join(root, 'out/src/onnxruntime-1.32.0/js');
const target = path.join(root, 'public/runtime/ort');
await mkdir(target, {recursive: true});
const entry = path.join(root, 'out/ort-entry.ts');
await writeFile(
  entry,
  `import {registerBackend,env} from 'onnxruntime-common';
import {wasmBackend} from 'desk-ort-backend';
registerBackend('wasm',wasmBackend,10);
registerBackend('webgpu',wasmBackend,5);
Object.defineProperty(env.versions,'web',{value:'1.32.0',enumerable:true});
export {InferenceSession,Tensor,env} from 'onnxruntime-common';`,
);
const flags = {
  DISABLE_WEBGL: true,
  DISABLE_JSEP: false,
  DISABLE_WEBGPU: true,
  DISABLE_WEBNN: true,
  DISABLE_WASM_PROXY: true,
  ENABLE_BUNDLE_WASM_JS: false,
  ENABLE_JSPI: false,
  IS_ESM: false,
  DISABLE_TRAINING: true,
  DISABLE_WASM: false,
  BUNDLE_FILENAME: 'ort.js',
};
const define = Object.fromEntries(
  Object.entries(flags).map(([k, v]) => ['BUILD_DEFS.' + k, JSON.stringify(v)]),
);
define['BUILD_DEFS.ESM_IMPORT_META_URL'] = 'undefined';
await build({
  configFile: false,
  publicDir: false,
  define,
  plugins: [
    {
      name: 'inline-ort-factory',
      enforce: 'pre',
      transform(code, id) {
        if (id.endsWith('/webgpu/ops/quantize-linear.ts')) return fixDequantization(code);
        if (id.endsWith('/jsep/backend-webgpu.ts'))
          return code.replace(
            'this.device = await adapter.requestDevice(deviceDescriptor);',
            'this.device = await adapter.requestDevice(deviceDescriptor); globalThis.__deskTrackDevice?.(this.device);',
          );
        if (id.endsWith('/wasm-utils-import.ts')) {
          const start = code.indexOf('export const importWasmModule =');
          if (start < 0) throw Error('Unexpected ORT factory loader');
          return (
            code.slice(0, start) +
            'export const importWasmModule=async()=>[undefined,globalThis.__deskFactory];'
          );
        }
        if (id.endsWith('/wasm-factory.ts')) {
          const marker = 'if (wasmBinaryOverride) {';
          if (!code.includes(marker)) throw Error('Unexpected ORT module configuration');
          return code.replace(
            marker,
            'if(globalThis.__deskHeap)config.wasmMemory=globalThis.__deskHeap;\n' + marker,
          );
        }
      },
    },
  ],
  resolve: {
    alias: {
      'onnxruntime-common': path.join(src, 'common/lib/index.ts'),
      'desk-ort-backend': path.join(src, 'web/lib/backend-wasm.ts'),
    },
  },
  build: {
    outDir: target,
    emptyOutDir: false,
    reportCompressedSize: false,
    target: 'es2022',
    lib: {entry, name: 'DeskOrt', formats: ['iife'], fileName: () => 'ort.js'},
    rolldownOptions: {output: {codeSplitting: false, footer: 'globalThis.__deskApi=DeskOrt;'}},
    minify: true,
  },
});
if (process.argv.includes('--native')) {
  for (const [name, dir, base] of [
    ['gpu', 'ort-webgpu', 'ort-wasm-simd.jsep'],
    ['cpu', 'ort-cpu-portable', 'ort-wasm-simd'],
    ['threads', 'ort-pthreads', 'ort-wasm-simd-threaded'],
  ]) {
    const native = path.join(root, 'out', dir, base);
    await copyFile(native + '.wasm', path.join(target, name + '.wasm'));
    if (name === 'threads') {
      await copyFile(native + '.mjs', path.join(target, 'threads.mjs'));
      continue;
    }
    await build({
      configFile: false,
      publicDir: false,
      plugins: [
        {
          name: 'embedded-engine',
          enforce: 'pre',
          transform(code, id) {
            if (id.endsWith('.mjs'))
              return code.replaceAll('import.meta.url', JSON.stringify('data:text/javascript,'));
          },
        },
      ],
      build: {
        outDir: target,
        emptyOutDir: false,
        target: 'es2022',
        reportCompressedSize: false,
        lib: {
          entry: native + '.mjs',
          name: 'OrtFactory',
          formats: ['iife'],
          fileName: () => name + '-factory.js',
        },
        rolldownOptions: {
          output: {
            codeSplitting: false,
            footer:
              'globalThis.__deskFactory=typeof OrtFactory==="function"?OrtFactory:OrtFactory.default;',
          },
        },
        minify: true,
      },
    });
  }

  // Register the actual output of all three backends together.
  const receipt = path.join(root, 'third_party/onnxruntime/build.json');
  const record = JSON.parse(await readFile(receipt, 'utf8'));
  for (const filename of Object.keys(record.artifacts)) {
    const bytes = await readFile(path.join(root, filename));
    record.artifacts[filename] = {
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }
  await writeFile(receipt, JSON.stringify(record, null, 2) + '\n');
}
