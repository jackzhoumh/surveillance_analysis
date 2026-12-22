"""Build the trimmed OpenCV (core + imgproc + video) WASM motion module from the registered release."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'buildtools'))
from toolchain import SDK, VERSION, prepare


def build():
    env = prepare()
    pytools = ROOT / 'out/toolchain/python'
    cmake = pytools / 'cmake/data/bin/cmake'
    ninja = pytools / 'bin/ninja'
    spec = json.loads((ROOT / 'third_party/opencv/source.json').read_text())
    version = spec['version']
    src = ROOT / f'out/src/opencv-{version}'
    work = ROOT / 'out' / ('opencv-portable-' + VERSION)
    output = ROOT / 'components/analysis/motion/native'
    work.mkdir(parents=True, exist_ok=True)
    output.mkdir(parents=True, exist_ok=True)

    license_dst = ROOT / 'third_party/opencv/LICENSE'
    if (src / 'LICENSE').is_file() and not license_dst.exists():
        shutil.copyfile(src / 'LICENSE', license_dst)

    # Disable unused FileStorage gzip support (-sFILESYSTEM=0) so opencv_core needs no zlib.
    persistence_hpp = src / 'modules/core/src/persistence.hpp'
    orig_persistence = persistence_hpp.read_text()
    if '#define USE_ZLIB 1' in orig_persistence:
        persistence_hpp.write_text(orig_persistence.replace('#define USE_ZLIB 1', '#define USE_ZLIB 0', 1))

    prefix_map = f'-ffile-prefix-map={ROOT}=src -fmacro-prefix-map={ROOT}=src'
    cflags = f'-O3 -msimd128 -ffunction-sections -fdata-sections -Wno-deprecated-declarations -Wno-deprecated-pragma {prefix_map}'
    cxxflags = f'-O3 -msimd128 -ffunction-sections -fdata-sections -fexceptions -Wno-deprecated-declarations -Wno-deprecated-pragma {prefix_map}'

    if not (work / 'build.ninja').exists():
        flags = [
            '-DCMAKE_BUILD_TYPE=Release',
            '-DCMAKE_TOOLCHAIN_FILE=' + str(SDK / 'emscripten/cmake/Modules/Platform/Emscripten.cmake'),
            '-DBUILD_LIST=core,imgproc,video',
            '-DBUILD_SHARED_LIBS=OFF',
            '-DBUILD_TESTS=OFF',
            '-DBUILD_PERF_TESTS=OFF',
            '-DBUILD_EXAMPLES=OFF',
            '-DBUILD_DOCS=OFF',
            '-DBUILD_opencv_apps=OFF',
            '-DBUILD_opencv_js=OFF',
            '-DBUILD_opencv_python2=OFF',
            '-DBUILD_opencv_python3=OFF',
            '-DBUILD_JAVA=OFF',
            '-DBUILD_ZLIB=OFF',
            '-DBUILD_PNG=OFF',
            '-DBUILD_JPEG=OFF',
            '-DBUILD_TIFF=OFF',
            '-DBUILD_WEBP=OFF',
            '-DBUILD_OPENJPEG=OFF',
            '-DBUILD_OPENEXR=OFF',
            '-DBUILD_PROTOBUF=OFF',
            '-DBUILD_ITT=OFF',
            '-DWITH_1394=OFF',
            '-DWITH_ADE=OFF',
            '-DWITH_CUDA=OFF',
            '-DWITH_EIGEN=OFF',
            '-DWITH_FFMPEG=OFF',
            '-DWITH_GSTREAMER=OFF',
            '-DWITH_GTK=OFF',
            '-DWITH_IPP=OFF',
            '-DWITH_ITT=OFF',
            '-DWITH_JASPER=OFF',
            '-DWITH_JPEG=OFF',
            '-DWITH_LAPACK=OFF',
            '-DWITH_OPENCL=OFF',
            '-DWITH_OPENEXR=OFF',
            '-DWITH_OPENJPEG=OFF',
            '-DWITH_PNG=OFF',
            '-DWITH_PROTOBUF=OFF',
            '-DWITH_PTHREADS_PF=OFF',
            '-DWITH_QUIRC=OFF',
            '-DWITH_TBB=OFF',
            '-DWITH_TIFF=OFF',
            '-DWITH_V4L=OFF',
            '-DWITH_VTK=OFF',
            '-DWITH_WEBP=OFF',
            '-DWITH_FLATBUFFERS=OFF',
            '-DCV_TRACE=OFF',
            '-DENABLE_CXX11=ON',
            '-DCV_ENABLE_INTRINSICS=ON',
            '-DCPU_BASELINE=WASM_SIMD',
            '-DCPU_DISPATCH=',
            '-DOPENCV_ENABLE_NONFREE=OFF',
            '-DCMAKE_POLICY_VERSION_MINIMUM=3.10',
            f'-DCMAKE_C_FLAGS={cflags}',
            f'-DCMAKE_CXX_FLAGS={cxxflags}',
        ]
        subprocess.run(
            [str(cmake), '-S', str(src), '-B', str(work), '-G', 'Ninja',
             '-DCMAKE_MAKE_PROGRAM=' + str(ninja), *flags],
            env=env,
            check=True,
        )

    # Strip host paths and build timestamps from cv::getBuildInformation().
    version_inc = work / 'modules/core/version_string.inc'
    if version_inc.is_file():
        clean_inc = f'"OpenCV {version} (WASM SIMD)\\n"\n'
        if version_inc.read_text() != clean_inc:
            version_inc.write_text(clean_inc)

    jobs = os.environ.get('OPENCV_BUILD_JOBS', '8')
    subprocess.run(
        [str(cmake), '--build', str(work), '--target', 'opencv_core', 'opencv_imgproc',
         'opencv_video', '-j', jobs],
        env=env,
        check=True,
    )

    libs = [
        str(work / 'lib/libopencv_video.a'),
        str(work / 'lib/libopencv_imgproc.a'),
        str(work / 'lib/libopencv_core.a'),
    ]
    includes = [
        '-I' + str(work),
        '-I' + str(src / 'include'),
        '-I' + str(src / 'modules/core/include'),
        '-I' + str(src / 'modules/imgproc/include'),
        '-I' + str(src / 'modules/video/include'),
    ]
    subprocess.run(
        [
            'em++', '-O3', '-msimd128', '-std=c++17', '-fexceptions',
            '-ffunction-sections', '-fdata-sections', '-Wl,--gc-sections',
            '-Wno-deprecated-declarations',
            '-sIMPORTED_MEMORY=1',
            '-sINITIAL_MEMORY=16777216',
            f'-ffile-prefix-map={ROOT}=src',
            f'-fmacro-prefix-map={ROOT}=src',
            str(output / 'opencv_bridge.cpp'),
            *includes,
            *libs,
            '-sMODULARIZE',
            '-sEXPORT_ES6',
            '-sENVIRONMENT=worker',
            '-sALLOW_MEMORY_GROWTH',
            '-sFILESYSTEM=0',
            '-sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAPF32',
            '-o', str(output / 'opencv.mjs'),
        ],
        env=env,
        check=True,
    )

    artifacts = {}
    for rel in ('components/analysis/motion/native/opencv.mjs',
                'components/analysis/motion/native/opencv.wasm'):
        p = ROOT / rel
        with p.open('rb') as f:
            artifacts[rel] = {
                'bytes': p.stat().st_size,
                'sha256': hashlib.file_digest(f, 'sha256').hexdigest(),
            }
    (ROOT / 'third_party/opencv/build.json').write_text(
        json.dumps(
            {
                'version': version,
                'recipe': 'python3 build/opencv.py',
                'toolchain': 'buildtools/emscripten.json',
                'artifacts': artifacts,
            },
            indent=2,
        )
        + '\n'
    )
    print(json.dumps(artifacts, indent=2))


if __name__ == '__main__':
    build()
