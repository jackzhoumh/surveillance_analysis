"""Build the browser decoder from the registered FFmpeg release."""
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'buildtools'))
from toolchain import prepare

def build():
    env = prepare()
    src = ROOT / 'out/src/ffmpeg-9.1'
    work = ROOT / 'out/ffmpeg-portable'
    output = ROOT / 'media/decoders/native'
    work.mkdir(parents=True, exist_ok=True)
    output.mkdir(parents=True, exist_ok=True)
    if not (work / 'ffbuild/config.mak').exists():
        subprocess.run([str(src / 'configure'), '--target-os=none', '--arch=wasm32',
                        '--cc=emcc', '--cxx=em++', '--ar=emar', '--ranlib=emranlib',
                        '--nm=emnm', '--enable-cross-compile', '--disable-all', '--disable-autodetect',
                        '--disable-doc', '--disable-debug', '--disable-network', '--disable-pthreads',
                        '--enable-avcodec', '--enable-avformat', '--enable-avutil', '--enable-swscale',
                        '--enable-decoder=h264,aac,pcm_mulaw,pcm_alaw', '--enable-parser=h264,aac,mpegaudio',
                        '--enable-demuxer=mpegps,mov,mpegts', '--enable-bsf=h264_mp4toannexb',
                        f'--extra-cflags=-O3 -msimd128 -ffile-prefix-map={ROOT}=src -fmacro-prefix-map={ROOT}=src'], cwd=work, env=env, check=True)
    subprocess.run(['make','-j6'], cwd=work, env=env, check=True)
    libs = [str(work / f'lib{lib}/lib{lib}.a') for lib in ('avformat','avcodec','swscale','avutil')]
    subprocess.run(['emcc', '-O3', '-msimd128','-sIMPORTED_MEMORY=1',f'-ffile-prefix-map={ROOT}=src', str(ROOT / 'media/decoders/bridge.c'),
                    '-I'+str(src), '-I'+str(work), *libs, '-sMODULARIZE', '-sEXPORT_ES6',
                    '-sENVIRONMENT=worker', '-sALLOW_MEMORY_GROWTH', '-sFILESYSTEM=0',
                    '-sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAP32,UTF8ToString',
                    '-o', str(output / 'codec.mjs')], env=env, check=True)

if __name__ == '__main__':
    build()
