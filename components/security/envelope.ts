/** The same authenticated format is used by the packager, unlocker and password editor. */
export const PARTS = [
  'main',
  'styles',
  'worker-index',
  'worker-playback',
  'worker-download',
  'worker-analysis',
  'worker-coordinator',
  'worker-inference',
  'codec',
  'opencv',
  'jitter',
  'gpu-factory',
  'cpu-factory',
  'threads-factory',
  'ort-js',
  'lite-api',
  'lite-wasm',
  'lite-factory',
  'gpu-wasm',
  'cpu-wasm',
  'threads-wasm',
  'builtin',
  'notices',
  'manifest',
] as const;
export type Compression = 'gzip' | 'xz';
export interface Header {
  version: 1 | 2 | 3;
  id: string;
  locked: boolean;
  salt: string;
  wrapped: string;
}
export interface Part {
  name: string;
  codec: Compression;
  bytes: number;
  packed: number;
  iv: string;
  data: string;
}
export interface Envelope extends Header {
  parts: Part[];
}
export interface Asset {
  aad: Uint8Array<ArrayBuffer>;
  iv: Uint8Array<ArrayBuffer>;
  codec: Compression;
  bytes: number;
  cipher: Blob;
  key: CryptoKey;
}

const utf8 = new TextEncoder();
export function encode(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x6000)
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 0x6000))));
  return chunks.join('');
}
export function decode(value: string): Uint8Array<ArrayBuffer> {
  const text = atob(value);
  const result = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) result[i] = text.charCodeAt(i);
  return result;
}
export function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}
function hexRandom(length: number) {
  return hex(crypto.getRandomValues(new Uint8Array(length)).buffer);
}
function subtle() {
  if (!globalThis.crypto?.subtle)
    throw Error('当前浏览器未提供 Web Crypto，请在本机浏览器直接打开 HTML');
  return crypto.subtle;
}
async function wrappingKey(password: string, h: Pick<Header, 'salt' | 'id'>) {
  const api = subtle();
  const input = utf8.encode(password);
  let bits: ArrayBuffer | undefined;
  try {
    const base = await api.importKey('raw', input, 'PBKDF2', false, ['deriveBits']);
    bits = await api.deriveBits(
      {name: 'PBKDF2', hash: 'SHA-512', salt: decode(h.salt), iterations: 220000},
      base,
      512,
    );
    const seed = await api.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    return await api.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-512',
        salt: utf8.encode(h.id),
        info: utf8.encode('surveillance/page-wrap/v1'),
      },
      seed,
      {name: 'AES-KW', length: 256},
      false,
      ['wrapKey', 'unwrapKey'],
    );
  } finally {
    input.fill(0);
    if (bits) new Uint8Array(bits).fill(0);
  }
}
export async function openKey(header: Header, password: string) {
  const kek = await wrappingKey(password, header);
  try {
    return await subtle().unwrapKey(
      'raw',
      decode(header.wrapped),
      kek,
      'AES-KW',
      {name: 'AES-GCM', length: 256},
      false,
      ['decrypt'],
    );
  } catch {
    throw Error('启动密码错误或密钥记录损坏');
  }
}
export async function newEnvelope(password: string, version: Header['version'] = 3) {
  const header: Envelope = {
    version,
    id: hexRandom(16),
    locked: password.length > 0,
    salt: encode(crypto.getRandomValues(new Uint8Array(32))),
    wrapped: '',
    parts: [],
  };
  const key = await subtle().generateKey({name: 'AES-GCM', length: 256}, true, [
    'encrypt',
    'decrypt',
  ]);
  const kek = await wrappingKey(password, header);
  header.wrapped = encode(new Uint8Array(await subtle().wrapKey('raw', key, kek, 'AES-KW')));
  return {header, key};
}
function context(h: Header, p: Omit<Part, 'data'>) {
  return utf8.encode(
    JSON.stringify([h.version, h.id, h.locked, p.name, p.codec, p.bytes, p.packed]),
  );
}
export async function sealPart(
  h: Envelope,
  key: CryptoKey,
  description: Pick<Part, 'name' | 'codec' | 'bytes'>,
  packed: Uint8Array<ArrayBuffer>,
) {
  let nonce: Uint8Array<ArrayBuffer>, iv: string;
  do {
    nonce = crypto.getRandomValues(new Uint8Array(12));
    iv = encode(nonce);
  } while (h.parts.some((p) => p.iv === iv));
  const meta = {...description, packed: packed.byteLength, iv};
  const encrypted = await subtle().encrypt(
    {name: 'AES-GCM', iv: nonce, additionalData: context(h, meta), tagLength: 128},
    key,
    packed,
  );
  h.parts.push({...meta, data: encode(new Uint8Array(encrypted))});
}
function encodedLength(text: string, bytes: number) {
  if (typeof text !== 'string') return false;
  const value = decode(text);
  return value.length === bytes && encode(value) === text;
}
export function validated(value: Envelope): Envelope {
  if (
    !value ||
    (value.version !== 1 && value.version !== 2 && value.version !== 3) ||
    !/^[a-f0-9]{32}$/.test(value.id) ||
    typeof value.locked !== 'boolean' ||
    !encodedLength(value.salt, 32) ||
    !encodedLength(value.wrapped, 40) ||
    !Array.isArray(value.parts) ||
    value.parts.length !== PARTS.length - Number(value.version === 1) - Number(value.version < 3)
  )
    throw Error('发布数据格式无效');
  const names = new Set<string>(),
    ivs = new Set<string>();
  for (const p of value.parts) {
    if (
      !p ||
      !(PARTS as readonly string[]).includes(p.name) ||
      (value.version === 1 && p.name === 'jitter') ||
      (value.version < 3 && p.name === 'worker-coordinator') ||
      names.has(p.name) ||
      !['gzip', 'xz'].includes(p.codec) ||
      !Number.isSafeInteger(p.bytes) ||
      p.bytes <= 0 ||
      !Number.isSafeInteger(p.packed) ||
      p.packed <= 0 ||
      !encodedLength(p.iv, 12) ||
      ivs.has(p.iv) ||
      typeof p.data !== 'string' ||
      p.data.length !== 4 * Math.ceil((p.packed + 16) / 3)
    )
      throw Error('发布资源目录无效');
    names.add(p.name);
    ivs.add(p.iv);
  }
  return value;
}
export function asset(h: Header, p: Part, key: CryptoKey): Asset {
  return {
    aad: context(h, p),
    iv: decode(p.iv),
    codec: p.codec,
    bytes: p.bytes,
    cipher: new Blob([decode(p.data)]),
    key,
  };
}
export async function decryptPart(a: Asset) {
  try {
    return new Uint8Array<ArrayBuffer>(
      await subtle().decrypt(
        {name: 'AES-GCM', iv: a.iv, additionalData: a.aad, tagLength: 128},
        a.key,
        await a.cipher.arrayBuffer(),
      ),
    );
  } catch {
    throw Error('资源认证失败，请重新取得完整 HTML');
  }
}
