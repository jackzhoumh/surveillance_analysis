"""Resolve the registered release of every installed JavaScript package."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import time
from urllib.error import HTTPError, URLError
from http.client import IncompleteRead
from pathlib import Path
from urllib.parse import quote
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]

def release(name):
    address = 'https://registry.npmjs.org/' + quote(name, safe='@') + '/latest'
    for attempt in range(4):
        try:
            with urlopen(address, timeout=45) as response:
                return name, json.load(response)
        except (URLError, OSError, IncompleteRead) as exc:
            if attempt == 3 or (isinstance(exc, HTTPError) and exc.code < 500 and exc.code != 429):
                raise
            time.sleep(2 ** attempt)

def write(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--check', action='store_true')
    options = parser.parse_args()
    manifest = json.loads((ROOT / 'package.json').read_text())
    queue = set(manifest['dependencies']) | set(manifest['devDependencies'])
    records = {}
    while queue:
        next_queue = set()
        with ThreadPoolExecutor(max_workers=12) as executor:
            for name, data in executor.map(release, sorted(queue)):
                records[name] = data
                next_queue.update(data.get('dependencies', {}))
                next_queue.update(data.get('optionalDependencies', {}))
                next_queue.update(peer for peer in data.get('peerDependencies', {})
                                  if not data.get('peerDependenciesMeta', {}).get(peer, {}).get('optional'))
        queue = next_queue.difference(records)
    versions = {name: data['version'] for name, data in sorted(records.items())}
    if options.check:
        lock = json.loads((ROOT / 'package-lock.json').read_text())
        differences = []
        for path, entry in lock['packages'].items():
            if path and 'node_modules/' in path:
                name = entry.get('name') or path.rsplit('node_modules/', 1)[-1]
                if entry.get('version') != versions.get(name):
                    differences.append((name, entry.get('version'), versions.get(name)))
        print(json.dumps(differences, ensure_ascii=False, indent=2))
        raise SystemExit(bool(differences))
    for section in ('dependencies', 'devDependencies'):
        manifest[section] = {name: versions[name] for name in manifest[section]}
    manifest['overrides'] = versions
    write(ROOT / 'package.json', manifest)
    catalog = {name: {'version': data['version'], 'license': data.get('license'),
                      'url': data['dist']['tarball'], 'integrity': data['dist'].get('integrity')}
               for name, data in sorted(records.items())}
    path = ROOT / 'third_party' / 'npm.json'
    path.parent.mkdir(exist_ok=True)
    index = {}
    for name, entry in catalog.items():
        directory = name.removeprefix('@').replace('/', '__')
        record = path.parent / directory / 'source.json'
        record.parent.mkdir(exist_ok=True)
        write(record, {'name':name, **entry})
        index[name] = directory + '/source.json'
    write(path, index)

if __name__ == '__main__':
    main()
