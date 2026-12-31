import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { finished } from 'node:stream/promises';
import { openObjectStore } from '../backends/local-fs';
import type { ObjectStoreName } from '../port';

let root: string;
let store: ReturnType<typeof open>;

const open = (
  name: ObjectStoreName = 'private',
  env: Record<string, string> = {},
) =>
  openObjectStore(name, {
    CANOPY_STORAGE_LOCAL_DIR: root,
    CANOPY_WEB_PROFILE: 'selfhost',
    BETTER_AUTH_URL: 'https://canopy.example',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
    ...env,
  });
const TEXT = { contentType: 'text/plain' };
const put = (key: string, body = key, options: object = {}): Promise<void> =>
  store.put(key, Buffer.from(body), { ...TEXT, ...options });
const read = async (key: string, from = store): Promise<string> =>
  (await from.get(key)).toString();
const keys = async (prefix = ''): Promise<string[]> =>
  (await store.list(prefix)).map(({ key }) => key);
const inStore = (name: string): string => path.join(root, 'private', name);
const age = async (name: string, ms: number): Promise<void> => {
  const then = new Date(Date.now() - ms);
  await fs.utimes(inStore(name), then, then);
};

async function failure(attempt: Promise<unknown>) {
  const error: unknown = await attempt.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof Error)) throw new Error('Expected a rejection.');
  return {
    status: 'code' in error ? error.code : undefined,
    message: error.message,
  };
}
const statusOf = async (attempt: Promise<unknown>): Promise<unknown> =>
  (await failure(attempt)).status;

async function files(): Promise<string[]> {
  const entries = await fs.readdir(root, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(root, path.join(entry.parentPath, entry.name)),
    )
    .sort();
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-fs-backend-'));
  store = open();
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('local filesystem object store', () => {
  it('returns an object as it was put, whole or as a stream', async () => {
    await put('a/b/doc.txt', 'hello', {
      metadata: { Owner: 'u1', 'X-Kind': 'note' },
    });
    expect(await read('a/b/doc.txt')).toBe('hello');
    const stream = await store.createReadStream('a/b/doc.txt', {
      validate: false,
    });
    expect((await buffer(stream)).toString()).toBe('hello');
    expect(await store.head('a/b/doc.txt')).toMatchObject({
      key: 'a/b/doc.txt',
      sizeBytes: 5,
      ...TEXT,
      metadata: { owner: 'u1', 'x-kind': 'note' },
      version: expect.stringMatching(/./),
      createdAt: expect.any(Date),
      updatedAt: expect.any(Date),
    });
  });

  it('answers 404 for a missing object, and deletes one without complaint', async () => {
    for (const attempt of [
      () => store.get('missing'),
      () => store.head('missing'),
      () => store.createReadStream('missing'),
      () => store.copyTo('missing', { toKey: 'fresh' }),
    ])
      expect(await statusOf(attempt())).toBe(404);
    await store.delete('missing');
    await store.delete('missing/deep', { ifVersion: 'v' });
    await put('present');
    await store.delete('absent', { ifVersion: 'v' });
  });

  it('writes and deletes on a condition only while it holds', async () => {
    await put('doc', 'v1');
    const { version } = await store.head('doc');
    for (const attempt of [
      () => put('doc', 'v2', { ifAbsent: true }),
      () => put('doc', 'v2', { ifVersion: 'nope' }),
      () => put('other', 'v2', { ifVersion: version }),
      () => store.delete('doc', { ifVersion: 'nope' }),
    ])
      expect(await statusOf(attempt())).toBe(412);
    expect(await read('doc')).toBe('v1');

    await put('doc', 'v2', { ifVersion: version });
    const next = await store.head('doc');
    expect(next.version).not.toBe(version);
    await store.delete('doc', { ifVersion: next.version });
    expect(await keys()).toEqual([]);
  });

  it('lets exactly one of two concurrent create-only writes win', async () => {
    const results = await Promise.allSettled(
      ['one', 'two'].map((body) => put('race', body, { ifAbsent: true })),
    );
    const winner = results.findIndex(({ status }) => status === 'fulfilled');
    expect(results[1 - winner]).toMatchObject({
      status: 'rejected',
      reason: { code: 412 },
    });
    expect(await read('race')).toBe(['one', 'two'][winner]);
    expect(await files()).toEqual(['private/o.race']);
  });

  it('copies an object with its type and metadata under a new version, into another store too', async () => {
    await put('avatar.png', 'png', {
      contentType: 'image/png',
      metadata: { Owner: 'u1' },
    });
    const { version } = await store.head('avatar.png');
    await store.copyTo('avatar.png', {
      toStore: 'public',
      toKey: 'users/u1.png',
      sourceVersion: version,
      ifAbsent: true,
    });
    const publicStore = open('public');
    const copy = await publicStore.head('users/u1.png');
    expect(copy).toMatchObject({
      contentType: 'image/png',
      metadata: { owner: 'u1' },
    });
    expect(copy.version).not.toBe(version);
    expect(await read('users/u1.png', publicStore)).toBe('png');
    await store.copyTo('avatar.png', { toKey: 'avatar.png' });
    expect(await read('avatar.png')).toBe('png');
    expect(await keys()).toEqual(['avatar.png']);
  });

  it('refuses to copy over an object or from an old version, leaving no trace', async () => {
    await put('src');
    await put('dst', 'old');
    expect(
      await statusOf(store.copyTo('src', { toKey: 'dst', ifAbsent: true })),
    ).toBe(412);
    expect(
      await statusOf(
        store.copyTo('src', { toKey: 'fresh', sourceVersion: 'nope' }),
      ),
    ).toBe(404);
    expect(await read('dst')).toBe('old');
    expect(await files()).toEqual(['private/o.dst', 'private/o.src']);
  });

  it('lists every key under a prefix in order, even one that ends inside a segment', async () => {
    const logs = [
      'logs/2025-01/old.txt',
      'logs/2026-11/a.txt',
      'logs/2026-11/b.txt',
      'logs/2026-12/c.txt',
      'logsx',
    ];
    for (const key of ['other/file', ...logs.toReversed()]) await put(key);
    expect(await keys('logs/2026-1')).toEqual(logs.slice(1, 4));
    expect(await keys('logs')).toEqual(logs);
    const all = await store.list('');
    expect(all).toHaveLength(6);
    expect(all[0]).toMatchObject({
      key: 'logs/2025-01/old.txt',
      sizeBytes: 20,
      createdAt: expect.any(Date),
    });
    expect(await open('public').list('')).toEqual([]);
  });

  it.each(['', 'a//b', 'a/./b', 'a/../b', 'a\0b', '..', '/a', 'x'.repeat(300)])(
    'refuses the key %j, storing nothing',
    async (key) => {
      expect(await statusOf(put(key, 'x'))).toBe(400);
      expect(await statusOf(store.get(key))).toBe(400);
      expect(await files()).toEqual([]);
    },
  );

  it('keeps unusual and look-alike keys apart, inside its own directory', async () => {
    const unusual = [
      'a',
      'a/b',
      'A',
      '100% done/file name.txt',
      'café/日本.txt',
      '%41',
      '..x/y..',
      'a\\..\\..\\b',
      '%2e%2e/%2fetc',
      'emoji/\u{1f600}',
    ];
    for (const key of unusual) await put(key);
    for (const key of unusual) expect(await read(key)).toBe(key);
    expect(await keys()).toEqual(
      unusual.toSorted((left, right) =>
        Buffer.compare(Buffer.from(left), Buffer.from(right)),
      ),
    );
    for (const file of await files())
      expect(file).toMatch(
        /^private\/(?:.+\/)?o\.(?:[a-z0-9._-]|%[0-9A-F]{2})+$/,
      );
  });

  it('waits for another writer, but not for one that crashed', async () => {
    await put('doc', 'v1');
    const { version } = await store.head('doc');
    await fs.writeFile(inStore('l.doc'), 'crashed holder');
    await age('l.doc', 60_000);
    await put('doc', 'v2', { ifVersion: version });
    expect(await read('doc')).toBe('v2');
    expect(await files()).toEqual(['private/o.doc']);

    await fs.writeFile(inStore('l.doc'), 'holder');
    let done = false;
    const pending = store.delete('doc').then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(done).toBe(false);
    await fs.rm(inStore('l.doc'));
    await pending;
    expect(await files()).toEqual([]);
  });

  it('fails on a corrupt file rather than calling it missing', async () => {
    await put('good');
    await fs.writeFile(inStore('o.bad'), 'not an object');
    for (const attempt of [
      () => store.head('bad'),
      () => store.get('bad'),
      () => store.list(''),
    ])
      expect(await statusOf(attempt())).toBeUndefined();
  });

  it('never lists unfinished writes, and removes old ones', async () => {
    await put('doc');
    for (const name of ['t.fresh', 't.old', 'l.doc'])
      await fs.writeFile(inStore(name), 'partial');
    await age('t.old', 2 * 60 * 60 * 1000);
    expect(await keys()).toEqual(['doc']);
    expect(await files()).toEqual([
      'private/l.doc',
      'private/o.doc',
      'private/t.fresh',
    ]);
  });

  it('stores a streamed write once it finishes, on the same conditions', async () => {
    const stream = await store.createWriteStream('streamed/doc', {
      ...TEXT,
      ifAbsent: true,
    });
    stream.write(Buffer.from('part one, '));
    expect(await keys()).toEqual([]);
    stream.end(Buffer.from('part two'));
    await finished(stream);
    const second = await store.createWriteStream('streamed/doc', {
      ...TEXT,
      ifAbsent: true,
    });
    second.end(Buffer.from('loser'));
    expect(await statusOf(finished(second))).toBe(412);
    expect(await read('streamed/doc')).toBe('part one, part two');
    expect(await store.head('streamed/doc')).toMatchObject({
      sizeBytes: 18,
      ...TEXT,
    });
  });

  it('stores nothing from an aborted stream', async () => {
    await put('doc', 'original');
    const stream = await store.createWriteStream('doc', TEXT);
    stream.write(Buffer.from('partial'));
    const closed = new Promise((resolve) => stream.once('close', resolve));
    stream.on('error', () => undefined);
    stream.destroy(new Error('aborted'));
    await closed;
    expect(await read('doc')).toBe('original');
    expect(await files()).toEqual(['private/o.doc']);
  });

  it('hands out transfer targets and public URLs on its own origin', async () => {
    const API = 'https://canopy.example/api/v1/storage';
    const id = '0123abcd-0123-4123-8123-0123456789ab';
    const expiresAt = new Date(Date.now() + 60_000);
    const containers = open('shared-containers');
    const upload = { contentLength: 5, expiresAt };
    expect(
      await containers.createUploadTarget(`staged/${id}/${id}/${id}/${id}`, {
        ...upload,
        contentType: 'image/png',
      }),
    ).toMatchObject({
      url: expect.stringMatching(`^${API}/transfers\\?token=.`),
      method: 'PUT',
      headers: { 'Content-Length': '5' },
    });
    expect(
      await containers.createDownloadTarget(
        `revisions/${id}/${id}/${id}/${id}`,
        { expiresAt, disposition: 'attachment' },
      ),
    ).toMatchObject({
      url: expect.stringMatching(`^${API}/transfers\\?token=.`),
    });

    const publicStore = open('public');
    expect(
      await statusOf(
        (async () => publicStore.createUploadTarget('users/u1.png', upload))(),
      ),
    ).toBe(400);
    const url = publicStore.publicUrl('users/a b%/é.png');
    expect(url).toMatch(`${API}/public/`);
    expect(publicStore.keyFromPublicUrl(url)).toBe('users/a b%/é.png');
    expect(
      publicStore.keyFromPublicUrl('https://elsewhere.example/x'),
    ).toBeNull();
  });

  it('names a directory it can’t write to once, and refuses a relative one', async () => {
    await fs.chmod(root, 0o500);
    try {
      const first = await failure(put('doc'));
      expect(first.status).toBeUndefined();
      expect(first.message).toContain(root);
      expect((await failure(put('doc'))).message).not.toContain(root);
    } finally {
      await fs.chmod(root, 0o700);
    }
    const relative = open('private', {
      CANOPY_STORAGE_LOCAL_DIR: 'relative/dir',
    });
    expect((await failure(relative.get('doc'))).message).toContain(
      'must be an absolute path',
    );
  });
});
