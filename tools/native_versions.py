"""Compare the native release manifest with upstream stable release channels."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import re
import subprocess
import sys
from urllib.request import Request,urlopen
from urllib.error import HTTPError
from urllib.parse import unquote
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'buildtools'))
from native_inputs import REVISIONS

def pins(filename):
    return dict(line.strip().split('==', 1) for line in
                (ROOT / 'buildtools' / filename).read_text().splitlines()
                if line.strip() and not line.lstrip().startswith('#'))

def request(url,as_json=True):
    with urlopen(Request(url,headers={'User-Agent':'offline-workbench-version-audit'}),timeout=30) as r:
        return json.load(r) if as_json else r.read().decode()
def check(row):
    name,(repo,pin)=row
    if name=='ffmpeg':
        current=re.search(r'releases/ffmpeg-(\d+\.\d+(?:\.\d+)?)\.tar\.xz',request('https://ffmpeg.org/download.html',False)).group(1)
    elif name=='eigen3':
        current=request('https://gitlab.com/api/v4/projects/libeigen%2Feigen/releases/permalink/latest')['tag_name']
    elif name=='mp11':
        refs=subprocess.check_output(['git','ls-remote','--tags','https://github.com/boostorg/mp11.git','refs/tags/boost-*'],text=True,timeout=45)
        versions=re.findall(r'refs/tags/boost-(\d+\.\d+\.\d+)$',refs,re.MULTILINE)
        current='boost-'+max(versions,key=lambda v:tuple(map(int,v.split('.'))))
    elif name in ('cmake','ninja','playwright-python'):
        current=request('https://pypi.org/pypi/'+repo+'/json')['info']['version']
    else:
        try:
            current=request('https://api.github.com/repos/'+repo+'/releases/latest')['tag_name']
        except HTTPError as error:
            if error.code not in (403,429):raise
            url='https://github.com/'+repo+'/releases/latest'
            with urlopen(Request(url,method='HEAD'),timeout=30) as response:
                current=unquote(response.geturl().split('/releases/tag/')[-1])
    return name,{'pinned':pin,'upstream':current,'match':pin.lstrip('v')==current.lstrip('v')}
if __name__=='__main__':
    requirements = {**pins('requirements.txt'), **pins('browser-requirements.txt')}
    libs={**REVISIONS,'ffmpeg':('FFmpeg/FFmpeg','9.1'),'onnxruntime':('microsoft/onnxruntime','v1.32.0'),
          'opencv':('opencv/opencv','5.1.0'),
          'emscripten':('emscripten-core/emscripten',json.loads((ROOT/'buildtools/emscripten.json').read_text())['version']),'cmake':('cmake',requirements['cmake']),
          'ninja':('ninja',requirements['ninja']),'playwright-python':('playwright',requirements['playwright'])}
    with ThreadPoolExecutor(max_workers=8) as pool:report=dict(pool.map(check,libs.items()))
    print(json.dumps(report,indent=2))
    raise SystemExit(any(not e['match'] for e in report.values()))
