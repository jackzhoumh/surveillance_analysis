import assert from 'node:assert/strict';
import {test} from 'node:test';
import {droppedFiles} from '../media/io/import-files.ts';

const signal = new AbortController().signal;
const denied = new DOMException('permission denied', 'NotAllowedError');
function transfer(items: object[], files: File[] = []) {
  return {items: items.map((item) => ({kind: 'file', ...item})), files} as unknown as DataTransfer;
}
function leaf(file: File) {
  return {kind: 'file', name: file.name, getFile: async () => file};
}
function folder(name: string, children: object[]) {
  return {
    kind: 'directory',
    name,
    async *values() {
      yield* children;
    },
  };
}

test('drop captures every handle in the event and uses the original loose File', async () => {
  const first = new File(['first'], '外门 % #.mp4'),
    second = new File(['two'], 'same.mp4');
  let active = true,
    calls = 0,
    legacyReads = 0;
  const source = (file: File) => ({
    getAsFile: () => file,
    webkitGetAsEntry: () => ({
      isFile: true,
      file() {
        legacyReads++;
        throw new DOMException('', 'EncodingError');
      },
    }),
    getAsFileSystemHandle() {
      assert.ok(active);
      calls++;
      return file === first ? new Promise(() => {}) : Promise.resolve(leaf(file));
    },
  });
  const pending = droppedFiles(transfer([source(first), source(second)], [first, second]), signal);
  active = false;
  assert.equal(calls, 2);
  const result = await pending;
  assert.deepEqual(result.issues, []);
  assert.deepEqual(
    result.files.map((item) => item.path),
    [first.name, second.name],
  );
  assert.equal(result.files[0].file, first);
  assert.equal(legacyReads, 0);
  assert.equal((await droppedFiles(transfer([], [first]), signal)).files[0].file, first);
});

test('mixed drops separate loose files, directory placeholders, unreadable children and unrelated documents', async () => {
  const clip = new File(['clip'], 'same.mp4');
  const unknown = new File(['bad'], 'notes.txt');
  const header = new Uint8Array(20);
  header.set(new TextEncoder().encode('ftyp'), 4);
  const renamed = new File([header], '无后缀');
  const broken = {
    kind: 'file',
    name: 'denied.mp4',
    getFile() {
      throw denied;
    },
  };
  const dir = folder('入口 #', [
    leaf(clip),
    leaf(unknown),
    leaf(renamed),
    folder('二楼', [leaf(clip), broken]),
  ]);
  const result = await droppedFiles(
    transfer([
      {getAsFile: () => unknown},
      {getAsFile: () => new File([], dir.name), getAsFileSystemHandle: async () => dir},
      {
        getAsFile: () => null,
        webkitGetAsEntry() {
          throw denied;
        },
      },
    ]),
    signal,
  );
  assert.deepEqual(
    new Set(result.files.map((f) => f.path)),
    new Set(['notes.txt', '入口 #/same.mp4', '入口 #/无后缀', '入口 #/二楼/same.mp4']),
  );
  assert.equal(result.issues.length, 2);
  assert.match(result.issues[0], /入口 #\/二楼\/denied.mp4.*读取权限/);
});

test('partly readable modern directories can recover through all legacy batches without duplicating files', async () => {
  const a = new File([], 'a.mp4'),
    b = new File([], 'b.mp4');
  const modern = {
    kind: 'directory',
    name: 'root',
    async *values() {
      yield leaf(a);
      throw denied;
    },
  };
  let reads = 0;
  const legacy = {
    name: 'root',
    isDirectory: true,
    createReader() {
      const batches = [a, b].map((f) => [
        {name: f.name, isFile: true, file: (ok: (f: File) => void) => ok(f)},
      ]);
      return {
        readEntries: (ok: (v: object[]) => void) => {
          reads++;
          ok(batches.shift() ?? []);
        },
      };
    },
  };
  const result = await droppedFiles(
    transfer([
      {
        getAsFile: () => null,
        getAsFileSystemHandle: async () => modern,
        webkitGetAsEntry: () => legacy,
      },
    ]),
    signal,
  );
  assert.deepEqual(
    result.files.map((f) => f.path),
    ['root/a.mp4', 'root/b.mp4'],
  );
  assert.equal(reads, 3);
  assert.deepEqual(result.issues, []);
});

test('clearing an import during directory enumeration rejects the whole pending result', async () => {
  const control = new AbortController();
  const dir = {
    kind: 'directory',
    name: 'cancel',
    async *values() {
      yield leaf(new File([], 'a.mp4'));
      control.abort();
      yield leaf(new File([], 'b.mp4'));
    },
  };
  await assert.rejects(
    droppedFiles(transfer([{getAsFileSystemHandle: async () => dir}]), control.signal),
    {name: 'AbortError'},
  );
});
