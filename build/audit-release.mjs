import {productPath, releasePaths} from './release-paths.mjs';
import {readFile, readdir} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {options} from './release-options.mjs';
import {verify} from './verify.mjs';
const {file, password} = await options();
const bytes = await readFile(file ?? productPath);
const html = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
if (!file) {
  const expected = releasePaths
    .filter((p) => p.startsWith('dist/'))
    .map((p) => p.slice(5))
    .sort();
  if (JSON.stringify((await readdir('dist')).sort()) !== JSON.stringify(expected))
    throw Error('dist 发布入口不完整');
  for (const alias of releasePaths)
    if (!bytes.equals(await readFile(alias))) throw Error('发布副本不一致 ' + alias);
}
const result = await verify(html, password);
const scan = JSON.parse(
  execFileSync('python3', ['tools/check_release.py', '--sources'], {encoding: 'utf8'}),
);
console.log(
  JSON.stringify(
    {
      ...result,
      paths: file ? [file] : releasePaths,
      parts: Object.keys(result.parts).length,
      ...scan,
    },
    null,
    2,
  ),
);
