"""Prepare a relocatable Linux Emscripten SDK for the native release builds."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import tarfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
SDK = ROOT / 'out/toolchain/sdk'
REVISION = '37507073fae362a05ae25400b361901be4d35ce0'
URL = f'https://storage.googleapis.com/webassembly/emscripten-releases-builds/linux/{REVISION}/wasm-binaries.tar.xz'

def prepare():
    archive = ROOT / 'out/toolchain/emscripten-7.0.2.tar.xz'
    if not (SDK / 'emscripten/emcc').is_file():
        if not archive.exists():
            temporary = archive.with_suffix('.part')
            with urlopen(URL, timeout=120) as response, temporary.open('wb') as output:
                shutil.copyfileobj(response, output, 1 << 20)
            temporary.replace(archive)
        with archive.open('rb') as stream:
            digest = hashlib.file_digest(stream,'sha256').hexdigest()
        spec = json.loads((ROOT/'buildtools/emscripten.json').read_text())
        if spec['sha256'] != digest:
            raise ValueError('Emscripten archive checksum mismatch')
        SDK.mkdir(parents=True, exist_ok=True)
        with tarfile.open(archive) as package:
            for entry in package:
                parts = Path(entry.name).parts
                if len(parts) < 2:
                    continue
                entry.name = str(Path(*parts[1:]))
                package.extract(entry, SDK, filter='data')
    config = ROOT / 'out/toolchain/emscripten.cfg'
    config.write_text(f'LLVM_ROOT = {str(SDK / "bin")!r}\nBINARYEN_ROOT = {str(SDK)!r}\n'
                      f'NODE_JS = [{shutil.which("node")!r}]\n')
    env = os.environ.copy()
    env.update(EM_CONFIG=str(config), EM_CACHE=str(ROOT / 'out/toolchain/emcache'),
               PATH=str(SDK / 'emscripten') + os.pathsep + env['PATH'])
    return env

if __name__ == '__main__':
    prepare()
