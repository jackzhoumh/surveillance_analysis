"""Prepare a relocatable Linux Emscripten SDK for the native release builds."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import tarfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
SPEC = json.loads((ROOT / 'buildtools/emscripten.json').read_text())
VERSION = SPEC['version']
SDK = ROOT / 'out/toolchain' / ('sdk-' + VERSION)
URL = SPEC['url']

def prepare():
    archive = ROOT / 'out/toolchain' / f'emscripten-{VERSION}.tar.xz'
    if not (SDK / 'emscripten/emcc').is_file():
        if not archive.exists():
            temporary = archive.with_suffix('.part')
            with urlopen(URL, timeout=120) as response, temporary.open('wb') as output:
                shutil.copyfileobj(response, output, 1 << 20)
            temporary.replace(archive)
        with archive.open('rb') as stream:
            digest = hashlib.file_digest(stream,'sha256').hexdigest()
        if SPEC['sha256'] != digest:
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
    settings = (f'LLVM_ROOT = {str(SDK / "bin")!r}\nBINARYEN_ROOT = {str(SDK)!r}\n'
                f'NODE_JS = [{shutil.which("node")!r}]\n')
    if not config.is_file() or config.read_text() != settings:
        config.write_text(settings)
    env = os.environ.copy()
    env.update(EM_CONFIG=str(config), EM_CACHE=str(ROOT / 'out/toolchain' / ('emcache-' + VERSION)),
               PATH=str(SDK / 'emscripten') + os.pathsep + env['PATH'])
    return env

if __name__ == '__main__':
    prepare()
