"""Restore versioned source inputs for the ONNX Runtime WASM release."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import shutil
import tarfile
import zipfile
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / 'out/native-inputs'
REVISIONS = {
    'abseil_cpp': ('abseil/abseil-cpp','20260817.0'),
    'date': ('HowardHinnant/date','v3.0.6'),
    'eigen3': ('eigen-mirror/eigen','5.0.1'),
    'flatbuffers': ('google/flatbuffers','v25.12.19-2026-02-06-03fffb2'),
    'gsl': ('microsoft/GSL','v5.0.1'),
    'mp11': ('boostorg/mp11','boost-1.92.0'),
    'nlohmann_json': ('nlohmann/json','v3.12.0'),
    'onnx': ('onnx/onnx','v1.23.2'),
    'protobuf': ('protocolbuffers/protobuf','v36.2'),
    're2': ('google/re2','2026-12-08'),
    'safeint': ('dcleblanc/SafeInt','3.0.28a'),
}
def restore(item):
    name,(repo,tag)=item
    url=f'https://codeload.github.com/{repo}/tar.gz/refs/tags/{tag}'
    if name=='protobuf':
        url='https://github.com/protocolbuffers/protobuf/releases/download/v36.2/protobuf-36.2.tar.gz'
    if name=='protoc':
        url='https://github.com/protocolbuffers/protobuf/releases/download/v36.2/protoc-36.2-linux-x86_64.zip'
    dst=CACHE/name
    archive=CACHE/(name+('.zip' if name=='protoc' else '.tar.gz'))
    if not archive.is_file():
        tmp=archive.with_suffix('.part')
        with urlopen(Request(url,headers={'User-Agent':'offline-workbench'}),timeout=90) as source,tmp.open('wb') as f:
            shutil.copyfileobj(source,f,1<<20)
        tmp.replace(archive)
    with archive.open('rb') as f: digest=hashlib.file_digest(f,'sha256').hexdigest()
    registry=ROOT/'third_party/onnxruntime/native.json'
    if registry.exists():
        expected=json.loads(registry.read_text()).get(name,{})
        if expected.get('version')==tag and expected['sha256']!=digest:raise ValueError('Checksum mismatch: '+name)
    if not (dst/'.ready').is_file():
        dst.mkdir(parents=True,exist_ok=True)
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
        (dst/'.ready').touch()
    return name,{'version':tag,'url':url,'sha256':digest}

if __name__=='__main__':
    CACHE.mkdir(parents=True,exist_ok=True)
    with ThreadPoolExecutor(max_workers=6) as pool:
        catalog=dict(pool.map(restore,{**REVISIONS,'protoc':('protocolbuffers/protobuf','v36.2')}.items()))
    (ROOT/'third_party/onnxruntime/native.json').write_text(json.dumps(catalog,indent=2)+'\n')
