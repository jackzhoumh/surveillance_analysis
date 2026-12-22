"""Build the SIMD ONNX Runtime with the WebGPU JavaScript execution provider from the registered tag."""
from pathlib import Path
import os
import subprocess
import tempfile
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'buildtools'))
from toolchain import prepare, SDK

def build():
    env = prepare()
    pytools = ROOT / 'out/toolchain/python'
    cmake = pytools / 'cmake/data/bin/cmake'
    ninja = pytools / 'bin/ninja'
    source = ROOT / 'out/src/onnxruntime-1.32.0'
    wasm_package = source / 'onnxruntime/wasm/package.json'
    if not wasm_package.is_file() or wasm_package.read_text() != '{"type":"commonjs"}\n':
        wasm_package.write_text('{"type":"commonjs"}\n')
    # Emscripten 7 can put a newline before import.meta.url.
    post = source / 'onnxruntime/wasm/wasm_post_build.js'
    original = post.read_text()
    old = ', ?import'
    if old in original:
        post.write_text(original.replace(old, r',\\s*import'))
    # libc++ 24 no longer provides vector through unrelated headers.
    qlut = source / 'onnxruntime/core/mlas/lib/qlutgemm.cpp'
    original = qlut.read_text()
    if '#include <vector>' not in original:
        qlut.write_text(original.replace('#include <cassert>', '#include <vector>\n#include <cassert>'))
    path_probe = source / 'onnxruntime/core/framework/tensorprotoutils.cc'
    original = path_probe.read_text()
    marker = '\n  std::filesystem::current_path(error_code);'
    if marker in original:
        path_probe.write_text(original.replace(marker, '\n  (void)std::filesystem::current_path(error_code);'))
    lut = source / 'onnxruntime/contrib_ops/cpu/quantization/qlinear_lookup_table.cc'
    original = lut.read_text()
    marker = '}  // namespace contrib'
    if '// WASM array overloads' not in original:
        overloads = ''.join(f'template void QlinearBuildLookupTable<{t}>(uint8_t*, const Tensor*, '
                            'const Tensor*, const Tensor*, const Tensor*, const LookupTableArrayTransformer&);\n'
                            for t in ('int8_t', 'uint8_t'))
        lut.write_text(original.replace(marker,'// WASM array overloads\n'+overloads+marker))
    from native_inputs import REVISIONS, CACHE
    threaded = '--threads' in sys.argv
    cpu_only = '--cpu' in sys.argv or threaded
    target = ROOT / ('out/ort-pthreads' if threaded else 'out/ort-cpu-portable' if cpu_only else 'out/ort-webgpu')
    flat = ROOT / 'out/flatc'
    subprocess.run([str(cmake), '-S', str(CACHE/'flatbuffers'), '-B', str(flat), '-G', 'Ninja',
                    '-DCMAKE_MAKE_PROGRAM='+str(ninja), '-DFLATBUFFERS_BUILD_TESTS=OFF',
                    '-DCMAKE_BUILD_TYPE=Release'], check=True)
    subprocess.run([str(cmake),'--build',str(flat),'--target','flatc','-j4'], check=True)
    for folder, filename in [('core/flatbuffers/schema','ort'),('core/flatbuffers/schema','ort_training_checkpoint'),
                             ('lora/adapter_format','adapter_schema')]:
        dest=source/'onnxruntime'/folder
        # The three backends share schema headers. Generating a second backend
        # must not truncate a header while another build is reading it.
        with tempfile.TemporaryDirectory(dir=dest) as temp:
            subprocess.run([str(flat/'flatc'), '--cpp', '--scoped-enums',
                            '--filename-suffix', '.fbs', '-o', temp, filename+'.fbs'],
                           cwd=dest, check=True)
            for header in Path(temp).glob('*.h'):
                output = dest / header.name
                if not output.exists() or output.read_bytes() != header.read_bytes():
                    header.replace(output)
    flags = ['-DCMAKE_BUILD_TYPE=Release', '-DCMAKE_CXX_STANDARD=20', '-Donnxruntime_BUILD_UNIT_TESTS=OFF',
             '-Donnxruntime_RUN_ONNX_TESTS=OFF', '-Donnxruntime_ENABLE_PYTHON=OFF',
             '-Donnxruntime_USE_JSEP='+('OFF' if cpu_only else 'ON'),'-Donnxruntime_ENABLE_WEBASSEMBLY_SIMD=ON','-Donnxruntime_ENABLE_WEBASSEMBLY_THREADS='+('ON' if threaded else 'OFF'),
             '-Donnxruntime_ENABLE_WEBASSEMBLY_EXCEPTION_CATCHING=ON',
             '-Donnxruntime_EMSCRIPTEN_SETTINGS=STACK_SIZE=5242880;MALLOC=dlmalloc;IMPORTED_MEMORY=1',
             '-Donnxruntime_ENABLE_CPUINFO=OFF','-Donnxruntime_USE_XNNPACK=OFF',
             '-Donnxruntime_USE_FULL_PROTOBUF=OFF', '-DCMAKE_POLICY_VERSION_MINIMUM=3.10',
             '-DCMAKE_EXPORT_NO_PACKAGE_REGISTRY=ON', '-DCMAKE_EXPORT_PACKAGE_REGISTRY=OFF',
             f'-DCMAKE_CXX_FLAGS=-ffile-prefix-map={ROOT}=src -fmacro-prefix-map={ROOT}=src -msimd128 -fexceptions -Wno-deprecated-pragma -Wno-deprecated-attributes -I'+str(CACHE/'protobuf/third_party/utf8_range'),
             f'-DCMAKE_C_FLAGS=-ffile-prefix-map={ROOT}=src -fmacro-prefix-map={ROOT}=src -msimd128 -Wno-deprecated-pragma',
             '-DCMAKE_TOOLCHAIN_FILE='+str(SDK / 'emscripten/cmake/Modules/Platform/Emscripten.cmake')]
    if threaded:
        flags=[f+' -pthread' if f.startswith(('-DCMAKE_CXX_FLAGS=','-DCMAKE_C_FLAGS=')) else f for f in flags]
    flags.extend('-DFETCHCONTENT_SOURCE_DIR_'+name.upper()+'='+str(CACHE/name) for name in REVISIONS)
    flags.append('-DONNX_CUSTOM_PROTOC_EXECUTABLE='+str(CACHE/'protoc/bin/protoc'))
    subprocess.run([str(cmake), '--compile-no-warning-as-error', '-S', str(source / 'cmake'), '-B', str(target), '-G', 'Ninja',
                    '-DCMAKE_MAKE_PROGRAM='+str(ninja), *flags], check=True, env=env)
    subprocess.run([str(cmake),'--build',str(target),'--target','onnxruntime_webassembly','-j',
                    os.environ.get('ORT_BUILD_JOBS','4')], check=True, env=env)

if __name__ == '__main__':
    build()
