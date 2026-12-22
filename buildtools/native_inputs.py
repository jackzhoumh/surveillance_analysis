"""Restore versioned source inputs for the ONNX Runtime WASM release."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import shutil
import tempfile
import time
from http.client import IncompleteRead
import tarfile
import zipfile
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / 'out/native-inputs'
REVISIONS = {
    'abseil_cpp': ('abseil/abseil-cpp','20260817.0'),
    'date': ('HowardHinnant/date','v3.0.6'),
    'eigen3': ('eigen-mirror/eigen','5.0.1'),
    'flatbuffers': ('google/flatbuffers','v26.12.11'),
    'gsl': ('microsoft/GSL','v5.0.1'),
    'mp11': ('boostorg/mp11','boost-1.93.0'),
    'nlohmann_json': ('nlohmann/json','v3.12.0'),
    'onnx': ('onnx/onnx','v1.24.0'),
    'protobuf': ('protocolbuffers/protobuf','v37.1'),
    're2': ('google/re2','2026-12-08'),
    'safeint': ('dcleblanc/SafeInt','3.0.29'),
}
def restore(item):
    name,(repo,tag)=item
    url=f'https://codeload.github.com/{repo}/tar.gz/refs/tags/{tag}'
    if name=='protobuf':
        url=f'https://github.com/protocolbuffers/protobuf/releases/download/{tag}/protobuf-{tag.removeprefix("v")}.tar.gz'
    if name=='protoc':
        url=f'https://github.com/protocolbuffers/protobuf/releases/download/{tag}/protoc-{tag.removeprefix("v")}-linux-x86_64.zip'
    dst=CACHE/name
    archive=CACHE/(name+('.zip' if name=='protoc' else '.tar.gz'))
    registry=ROOT/'third_party/onnxruntime/native.json'
    expected=json.loads(registry.read_text()).get(name,{}) if registry.exists() else {}
    changed=expected.get('version')!=tag
    if not archive.is_file() or changed:
        for attempt in range(4):
            try:
                with tempfile.TemporaryDirectory(dir=CACHE) as tmp:
                    fresh=Path(tmp)/archive.name
                    with urlopen(Request(url,headers={'User-Agent':'offline-workbench'}),timeout=100) as source,fresh.open('wb') as f:
                        shutil.copyfileobj(source,f,1<<20)
                    if not changed and hashlib.sha256(fresh.read_bytes()).hexdigest()!=expected['sha256']:
                        raise ValueError('Checksum mismatch: '+name)
                    fresh.replace(archive)
                break
            except (OSError, IncompleteRead):
                if attempt==3:raise
                time.sleep(2 ** attempt)
    with archive.open('rb') as f: digest=hashlib.file_digest(f,'sha256').hexdigest()
    if not changed and expected['sha256']!=digest:raise ValueError('Checksum mismatch: '+name)
    ready=dst/'.ready'
    if not ready.is_file() or ready.read_text()!=digest:
        if dst.exists():
            # Never overlay different versions of a dependency.
            previous=Path(tempfile.mkdtemp(prefix=name+'-previous-',dir=CACHE))
            dst.rename(previous/name)
        dst.mkdir()
        if name=='protoc':
            with zipfile.ZipFile(archive) as z:z.extractall(dst)
            (dst/'bin/protoc').chmod(0o755)
        else:
            with tarfile.open(archive) as tar:
                for member in tar:
                    parts=Path(member.name).parts
                    if len(parts)<2:continue
                    member.name=str(Path(*parts[1:]))
                    tar.extract(member,dst,filter='data')
        ready.write_text(digest)
    return name,{'version':tag,'url':url,'sha256':digest}

if __name__=='__main__':
    CACHE.mkdir(parents=True,exist_ok=True)
    with ThreadPoolExecutor(max_workers=6) as pool:
        catalog=dict(pool.map(restore,{**REVISIONS,'protoc':REVISIONS['protobuf']}.items()))
    (ROOT/'third_party/onnxruntime/native.json').write_text(json.dumps(catalog,indent=2)+'\n')
