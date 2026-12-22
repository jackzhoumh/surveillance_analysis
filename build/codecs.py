"""Build the browser decoder from the registered FFmpeg release."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'buildtools'))
from toolchain import VERSION, prepare

def build():
    env = prepare()
    src = ROOT / 'out/src/ffmpeg-9.1'
    work = ROOT / 'out' / ('ffmpeg-portable-' + VERSION)
    output = ROOT / 'media/decoders/native'
    work.mkdir(parents=True, exist_ok=True)
    output.mkdir(parents=True, exist_ok=True)
    # Older builds could only identify H.264 in PS when a program stream map
    # described the track. Reconfigure those caches to include the raw probe.
    features = work / 'config_components.h'
    if (not (work / 'ffbuild/config.mak').exists() or not features.is_file()
            or '#define CONFIG_H264_DEMUXER 1' not in features.read_text().splitlines()):
        subprocess.run([str(src / 'configure'), '--target-os=none', '--arch=wasm32',
                        '--cc=emcc', '--cxx=em++', '--ar=emar', '--ranlib=emranlib',
                        '--nm=emnm', '--enable-cross-compile', '--disable-all', '--disable-autodetect',
                        '--disable-doc', '--disable-debug', '--disable-network', '--disable-pthreads',
                        '--enable-avcodec', '--enable-avformat', '--enable-avutil', '--enable-swscale',
                        '--enable-decoder=h264,aac,pcm_mulaw,pcm_alaw', '--enable-parser=h264,aac,mpegaudio',
                        '--enable-demuxer=mpegps,mov,mpegts,h264', '--enable-bsf=h264_mp4toannexb',
                        f'--extra-cflags=-O3 -msimd128 -ffile-prefix-map={ROOT}=src -fmacro-prefix-map={ROOT}=src'], cwd=work, env=env, check=True)
    subprocess.run(['make','-j6'], cwd=work, env=env, check=True)
    libs = [str(work / f'lib{lib}/lib{lib}.a') for lib in ('avformat','avcodec','swscale','avutil')]
    subprocess.run(['emcc', '-O3', '-msimd128','-sIMPORTED_MEMORY=1',f'-ffile-prefix-map={ROOT}=src', str(ROOT / 'media/decoders/bridge.c'),
                    '-I'+str(src), '-I'+str(work), *libs, '-sMODULARIZE', '-sEXPORT_ES6',
                    '-sENVIRONMENT=worker', '-sALLOW_MEMORY_GROWTH', '-sFILESYSTEM=0',
                    '-sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAP32,UTF8ToString',
                    '-o', str(output / 'codec.mjs')], env=env, check=True)

    receipt = ROOT / 'third_party/ffmpeg/build.json'
    record = json.loads(receipt.read_text())
    for filename in record['artifacts']:
        data = (ROOT / filename).read_bytes()
        record['artifacts'][filename] = {
            'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()
        }
    receipt.write_text(json.dumps(record, indent=2) + '\n')

if __name__ == '__main__':
    build()
