import {spawnSync} from 'node:child_process';
import {options} from '../build/release-options.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PARTS,
  asset,
  decode,
  decryptPart,
  encode,
  newEnvelope,
  openKey,
  sealPart,
  validated,
} from '../components/security/envelope.ts';
import {
  MASK,
  DOCTYPE,
  anchorSource,
  digest512,
  originalDOM,
  policy,
  readAnchor,
  sealDocument,
  shellDOM,
  SHELLS,
  templateOf,
} from '../components/security/document.ts';

test('fresh releases have independent credentials and authenticated resources', async () => {
  const password = '演示 🌙  ' + crypto.randomUUID(),
    first = await newEnvelope(password),
    second = await newEnvelope(password);
  assert.notEqual(first.header.id, second.header.id);
  assert.notEqual(first.header.salt, second.header.salt);
  assert.notEqual(first.header.wrapped, second.header.wrapped);
  const bytes = new Uint8Array([1, 4, 9]);
  for (const name of PARTS)
    await sealPart(first.header, first.key, {name, bytes: 20, codec: 'gzip'}, bytes);
  assert.equal(validated(first.header), first.header);
  const key = await openKey(first.header, password);
  assert.equal(key.extractable, false);
  await assert.rejects(openKey(first.header, ''));
  const part = first.header.parts[0];
  assert.deepEqual(await decryptPart(asset(first.header, part, key)), bytes);
  const altered = decode(part.data);
  altered[altered.length - 1] ^= 1;
  for (const changed of [
    {...part, name: 'codec'},
    {...part, bytes: 21},
    {...part, codec: 'xz' as const},
    {...part, data: encode(altered)},
  ])
    await assert.rejects(decryptPart(asset(first.header, changed, key)), /认证失败/);
  await assert.rejects(
    decryptPart(asset(second.header, part, await openKey(second.header, password))),
    /认证失败/,
  );
  assert.throws(() => validated({...first.header, parts: first.header.parts.slice(1)}));
  assert.throws(() =>
    validated({...first.header, parts: [part, part, ...first.header.parts.slice(2)]}),
  );
});
test('preview digests cover their exact host nodes and regenerate a clean full document', async () => {
  const host = {
    head: '<meta data-host="a"><style>one</style>',
    print: '<style>two</style>',
    policy: 'a',
  };
  const csp = policy('test', 'testwatch'),
    masked =
      '<html lang="zh-CN"><head><meta charset="utf-8">' +
      csp +
      '<meta name="release-sha512" content="' +
      MASK +
      '"></head><body><script type="application/json" id="sealed-release">{"a":1}</script></body></html>';
  const file = await sealDocument(masked, host, csp),
    anchor = file.match(/name="release-sha512" content="([^"]+)"/)![1];
  const hashes = readAnchor(anchor);
  for (const [index, structure] of SHELLS.entries()) {
    const preview = shellDOM(masked, structure, host, csp);
    assert.equal(hashes[index], await digest512(preview));
    assert.equal(originalDOM(preview, structure, host, csp), masked);
    assert.notEqual(await digest512(preview.replace('{"a":1}', '{"a":2}')), hashes[index]);
  }
  assert.equal(file, anchorSource(masked, anchor));
  assert.ok(file.startsWith(DOCTYPE));
  assert.ok(templateOf(masked)('{"a":2}').includes('>{"a":2}</script>'));
  assert.throws(() => readAnchor(MASK));
  assert.throws(() => readAnchor('v4:' + Array(3).fill(hashes[0]).join(':')));
});

test('release options reject ambiguous policies and multiline passwords, preserving spaces and Unicode', async () => {
  for (const checks of ['', 'full,full', 'unknown'])
    await assert.rejects(options(['--integrity-checks', checks]));
  const code =
    "import {options} from './build/release-options.mjs';const c=await options(['--password-stdin']);process.exitCode=c.password==='  本机🌙  '?0:3";
  const run = (input: string) =>
    spawnSync(process.execPath, ['--input-type=module', '-e', code], {input, encoding: 'utf8'});
  assert.equal(run('  本机🌙  \r\n').status, 0);
  const invalid = run('line1\nline2\n');
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /单行密码框/);
});

test('versioned catalogs require the coordinator only in new releases', async () => {
  for (const version of [1,2,3] as const) {
    const release=await newEnvelope('',version);
    for (const name of PARTS) {
      if (version<3 && name==='worker-coordinator' || version===1 && name==='jitter') continue;
      await sealPart(release.header,release.key,{name,bytes:1,codec:'gzip'},Uint8Array.of(1));
    }
    assert.equal(validated(release.header).version,version);
    assert.throws(()=>validated({...release.header,parts:release.header.parts.slice(1)}));
  }
});
