import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {execFileSync} from 'node:child_process';
import {asset, validated, openKey, decryptPart} from '../components/security/envelope.ts';
import {
  DOCTYPE,
  MASK,
  policy,
  readAnchor,
  shellDOM,
  SHELLS,
} from '../components/security/document.ts';
import {host} from './host.mjs';
import {nativeAssets, registeredAssets, verifyNativeOutputs} from './notices.mjs';
export const hash = (data, alg = 'sha256') => createHash(alg).update(data).digest('hex');

// Pages imports this module from its isolated build. Only the private recording
// names below come from the caller's checkout, which may have no node_modules.
const buildRoot = new URL('../', import.meta.url);
const privateTokens = [];
for (const name of existsSync('data') ? readdirSync('data') : []) {
  if (name.startsWith('.') || name.length <= 8) continue;
  privateTokens.push(name);
  for (const [t] of name.matchAll(/(?<!\d)20\d{12}(?!\d)/g))
    privateTokens.push(t, t.replace(/^(....)(..)(..)(..)(..)(..)$/, '$1-$2-$3 $4:$5:$6'));
}
export function checkPrivate(label, bytes) {
  const text = Buffer.from(bytes).toString('latin1');
  if (
    /(?:\/home\/|\/Users\/)[^/\s"']+\/|[A-Z]:[\\/]Users[\\/][^\\/]+[\\/]|-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|(?:X-Amz-Signature|X-Goog-Signature|access_token|api_key)=[A-Za-z0-9_-]{16,}/i.test(
      text,
    ) ||
    privateTokens.some((s) => bytes.includes(Buffer.from(s)))
  )
    throw Error('个人信息扫描命中 ' + label);
}
export function inspectDocument(html) {
  if (!html.startsWith(DOCTYPE) || !html.endsWith('</body></html>'))
    throw Error('无效 HTML 文档边界');
  const anchor = /<meta name="release-sha512" content="([^"]+)">/,
    entries = [...html.slice(0, html.indexOf('</head>')).matchAll(new RegExp(anchor, 'g'))];
  if (entries.length !== 1) throw Error('摘要槽数量错误');
  const expected = readAnchor(entries[0][1]),
    masked = html
      .slice(DOCTYPE.length)
      .replace(anchor, '<meta name="release-sha512" content="' + MASK + '">');
  const script = html.match(/<script id="release-boot">([\s\S]*?)<\/script><\/body><\/html>$/)?.[1];
  const stamp = html.match(/<meta name="release-script" content="([^"]+)">/)?.[1];
  if (!script || createHash('sha256').update(script).digest('base64') !== stamp)
    throw Error('启动脚本与 CSP 不匹配');
  const watchdog = html.match(/<script id="release-watchdog">([\s\S]*?)<\/script>/)?.[1];
  const watchStamp = html.match(/<meta name="release-watch" content="([^"]+)">/)?.[1];
  if (!watchdog || createHash('sha256').update(watchdog).digest('base64') !== watchStamp)
    throw Error('启动监测脚本与 CSP 不匹配');
  const csp = policy(stamp, watchStamp);
  for (const [i, mode] of SHELLS.entries())
    if (hash(shellDOM(masked, mode, host, csp), 'sha512') !== expected[i])
      throw Error('启动完整性校验失败 ' + mode);
  const packet = html.match(
    /<script type="application\/json" id="sealed-release">([^<]+)<\/script>/,
  )?.[1];
  if (!packet) throw Error('缺少受保护资源');
  return {envelope: validated(JSON.parse(packet)), masked, csp};
}
export async function verify(html, password, originals) {
  const {envelope} = inspectDocument(html);
  const key = await openKey(envelope, password);
  const parts = {};
  let demuxer;
  const files = new Map(
    registeredAssets.map((src) => {
      const data = readFileSync(new URL(src, buildRoot));
      return [src, {bytes: data.length, sha256: hash(data)}];
    }),
  );
  const catalog = JSON.parse(
    readFileSync(new URL('components/analysis/detection/models/catalog.json', buildRoot), 'utf8'),
  );
  for (const p of envelope.parts) {
    const packed = await decryptPart(asset(envelope, p, key));
    const raw =
      p.codec === 'gzip'
        ? gunzipSync(packed, {maxOutputLength: p.bytes})
        : execFileSync(
            'python3',
            [
              '-c',
              'import lzma,sys; d=lzma.LZMADecompressor(); b=d.decompress(sys.stdin.buffer.read(),max_length=int(sys.argv[1])+1); assert len(b)==int(sys.argv[1]) and d.eof and not d.unused_data; sys.stdout.buffer.write(b)',
              String(p.bytes),
            ],
            {input: packed, maxBuffer: p.bytes + 1048576},
          );
    if (raw.length !== p.bytes || (originals && !raw.equals(originals.get(p.name))))
      throw Error('解密资源内容不一致 ' + p.name);
    checkPrivate(p.name, raw);
    const digest = hash(raw);
    if (nativeAssets[p.name] && digest !== files.get(nativeAssets[p.name]).sha256)
      throw Error('内嵌资源与登记文件不符 ' + p.name);
    if (p.name === 'builtin' && digest !== catalog[0].digest) throw Error('内置模型摘要错误');
    if (p.name === 'manifest') {
      const recorded = JSON.parse(raw);
      demuxer = recorded.registries?.demuxer;
      const includesLibmedia = Object.keys(recorded.registries?.npm ?? {}).some((name) =>
        name.startsWith('@libmedia/'),
      );
      if (
        !['ffmpeg', 'libmedia'].includes(demuxer) ||
        includesLibmedia !== (demuxer === 'libmedia')
      )
        throw Error('Inconsistent demuxer manifest');
      if (!recorded.artifacts || Object.keys(recorded.artifacts).length !== files.size)
        throw Error('依赖登记数量错误');
      verifyNativeOutputs(recorded.artifacts, recorded.registries);
      for (const [src, expected] of files) {
        const ref = recorded.artifacts[src];
        if (ref?.bytes !== expected.bytes || ref?.sha256 !== expected.sha256)
          throw Error('依赖登记不符 ' + src);
      }
    }
    parts[p.name] = digest;
  }
  if (!demuxer) throw Error('Missing demuxer manifest');
  checkPrivate('HTML', Buffer.from(html));
  return {
    bytes: Buffer.byteLength(html),
    sha256: hash(html),
    sha512: hash(html, 'sha512'),
    locked: envelope.locked,
    demuxer,
    parts,
    private_matches: 0,
  };
}
