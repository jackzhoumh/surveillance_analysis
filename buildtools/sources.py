"""Restore registered source archives. Prebuilt runtime files are already in the project."""
import hashlib
import json
from pathlib import Path
import shutil
import tarfile
from urllib.request import urlopen
ROOT=Path(__file__).resolve().parents[1]
def restore():
    dest=ROOT/'out/src'
    dest.mkdir(parents=True,exist_ok=True)
    for name in ('ffmpeg','onnxruntime','opencv'):
        spec=json.loads((ROOT/'third_party'/name/'source.json').read_text())
        if (dest/(name+'-'+spec['version'])).is_dir():continue
        if name == 'ffmpeg':
            archive = ROOT / 'third_party/ffmpeg' / f"ffmpeg-{spec['version']}.tar.xz"
        else:
            archive=dest/(name+'.archive')
            with urlopen(spec['url'],timeout=120) as response,archive.open('wb') as out:
                shutil.copyfileobj(response,out,1<<20)
        with archive.open('rb') as f:
            if hashlib.file_digest(f,'sha256').hexdigest()!=spec['sha256']:
                raise ValueError('Source checksum mismatch: '+name)
        with tarfile.open(archive) as tar:tar.extractall(dest,filter='data')
if __name__=='__main__':
    restore()
