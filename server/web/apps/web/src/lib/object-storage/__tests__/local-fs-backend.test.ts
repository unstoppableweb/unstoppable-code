import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { openObjectStore } from '../backends/local-fs';
import { isNotFound, isPreconditionFailure } from '../errors';
import type { ObjectStoreName } from '../port';

let root: string;

function env(): Record<string, string | undefined> {
  return {
    CANOPY_STORAGE_LOCAL_DIR: root,
    CANOPY_WEB_PROFILE: 'selfhost',
    BETTER_AUTH_URL: 'https://canopy.example',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
  };
}

function open(store: ObjectStoreName = 'private') {
  return openObjectStore(store, env());
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected a rejection.');
}

function statusOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await fs
    .readdir(dir, { recursive: true, withFileTypes: true })
    .catch(() => []);
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(root, path.join(entry.parentPath, entry.name)),
    )
    .sort();
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-fs-backend-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('local filesystem object store', () => {
  it('round-trips put, get and head', async () => {
    const store = open();
    await store.put('a/b/doc.txt', Buffer.from('hello'), {
      contentType: 'text/plain',
      metadata: { Owner: 'u1', 'X-Kind': 'note' },
    });
    expect((await store.get('a/b/doc.txt')).toString()).toBe('hello');
    const head = await store.head('a/b/doc.txt');
    expect(head).toMatchObject({
      key: 'a/b/doc.txt',
      sizeBytes: 5,
      contentType: 'text/plain',
      metadata: { owner: 'u1', 'x-kind': 'note' },
    });
    expect(head.version).not.toBe('');
    expect(head.createdAt).toBeInstanceOf(Date);
    expect(head.updatedAt).toBeInstanceOf(Date);
    expect(store.backend).toBe('local');
  });

  it('reports a missing object as 404 from get, head and createReadStream', async () => {
    const store = open();
    // Start each read only when it is awaited: a rejection created early and
    // awaited later is unhandled in between, and Jest can fail the test on it.
    for (const read of [
      () => store.get('missing'),
      () => store.head('missing'),
      () => store.createReadStream('missing'),
    ]) {
      const error = await caught(read());
      expect(statusOf(error)).toBe(404);
      expect(isNotFound(error)).toBe(true);
    }
  });

  it('streams only the body', async () => {
    const store = open();
    await store.put('doc', Buffer.from('body bytes'), {
      contentType: 'text/plain',
    });
    const stream = await store.createReadStream('doc', { validate: false });
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    }
    expect(Buffer.concat(chunks).toString()).toBe('body bytes');
  });

  it('enforces ifAbsent and ifVersion with 412', async () => {
    const store = open();
    await store.put('doc', Buffer.from('v1'), { contentType: 'text/plain' });
    const { version } = await store.head('doc');

    const absent = await caught(
      store.put('doc', Buffer.from('v2'), {
        contentType: 'text/plain',
        ifAbsent: true,
      }),
    );
    expect(statusOf(absent)).toBe(412);

    const wrongPut = await caught(
      store.put('doc', Buffer.from('v2'), {
        contentType: 'text/plain',
        ifVersion: 'nope',
      }),
    );
    expect(isPreconditionFailure(wrongPut)).toBe(true);

    const missingPut = await caught(
      store.put('other', Buffer.from('v2'), {
        contentType: 'text/plain',
        ifVersion: version,
      }),
    );
    expect(statusOf(missingPut)).toBe(412);

    const wrongDelete = await caught(
      store.delete('doc', { ifVersion: 'nope' }),
    );
    expect(statusOf(wrongDelete)).toBe(412);
    expect((await store.get('doc')).toString()).toBe('v1');

    await store.put('doc', Buffer.from('v2'), {
      contentType: 'text/plain',
      ifVersion: version,
    });
    const next = await store.head('doc');
    expect(next.version).not.toBe(version);
    await store.delete('doc', { ifVersion: next.version });
    expect(statusOf(await caught(store.get('doc')))).toBe(404);
  });

  it('treats deleting a missing object as success', async () => {
    const store = open();
    await expect(store.delete('missing')).resolves.toBeUndefined();
    await expect(
      store.delete('missing/deep', { ifVersion: 'v' }),
    ).resolves.toBeUndefined();
    await store.put('present', Buffer.from('x'), { contentType: 'text/plain' });
    await expect(
      store.delete('absent', { ifVersion: 'v' }),
    ).resolves.toBeUndefined();
  });

  it('distinguishes a missing copy source (404) from an existing destination (412)', async () => {
    const store = open();
    await store.put('src', Buffer.from('data'), { contentType: 'text/plain' });
    await store.put('dst', Buffer.from('old'), { contentType: 'text/plain' });

    const wrongVersion = await caught(
      store.copyTo('src', { toKey: 'fresh', sourceVersion: 'nope' }),
    );
    expect(statusOf(wrongVersion)).toBe(404);
    const missingSource = await caught(
      store.copyTo('nothing', { toKey: 'fresh' }),
    );
    expect(statusOf(missingSource)).toBe(404);

    const exists = await caught(
      store.copyTo('src', { toKey: 'dst', ifAbsent: true }),
    );
    expect(statusOf(exists)).toBe(412);
    expect((await store.get('dst')).toString()).toBe('old');
    expect((await filesUnder(root)).some((file) => /t\./.test(file))).toBe(
      false,
    );
  });

  it('copies content type and metadata with a new version, across stores', async () => {
    const privateStore = open('private');
    await privateStore.put('avatar.png', Buffer.from('png'), {
      contentType: 'image/png',
      metadata: { Owner: 'u1' },
    });
    const source = await privateStore.head('avatar.png');
    await privateStore.copyTo('avatar.png', {
      toStore: 'public',
      toKey: 'users/u1.png',
      sourceVersion: source.version,
      ifAbsent: true,
    });
    const publicStore = open('public');
    const copy = await publicStore.head('users/u1.png');
    expect(copy.contentType).toBe('image/png');
    expect(copy.metadata).toEqual({ owner: 'u1' });
    expect(copy.version).not.toBe(source.version);
    expect((await publicStore.get('users/u1.png')).toString()).toBe('png');
    expect(await privateStore.list('users/')).toEqual([]);

    await privateStore.copyTo('avatar.png', { toKey: 'avatar.png' });
    expect((await privateStore.get('avatar.png')).toString()).toBe('png');
  });

  it('lists completely, sorted, by a prefix that ends inside a segment', async () => {
    const store = open();
    const keys = [
      'logs/2026-11/b.txt',
      'logs/2026-11/a.txt',
      'logs/2026-12/c.txt',
      'logs/2025-01/old.txt',
      'logsx',
      'other/file',
    ];
    for (const key of keys) {
      await store.put(key, Buffer.from(key), { contentType: 'text/plain' });
    }
    expect((await store.list('logs/2026-1')).map(({ key }) => key)).toEqual([
      'logs/2026-11/a.txt',
      'logs/2026-11/b.txt',
      'logs/2026-12/c.txt',
    ]);
    expect((await store.list('logs')).map(({ key }) => key)).toEqual([
      'logs/2025-01/old.txt',
      'logs/2026-11/a.txt',
      'logs/2026-11/b.txt',
      'logs/2026-12/c.txt',
      'logsx',
    ]);
    const all = await store.list('');
    expect(all).toHaveLength(keys.length);
    expect(all[0]).toMatchObject({
      key: 'logs/2025-01/old.txt',
      sizeBytes: 20,
    });
    expect(all[0]?.createdAt).toBeInstanceOf(Date);
    expect(await open('public').list('')).toEqual([]);
  });

  it('rejects invalid keys before any I/O', async () => {
    const store = open();
    for (const key of ['', 'a//b', 'a/./b', 'a/../b', 'a\0b', '..', '/a']) {
      const error = await caught(
        store.put(key, Buffer.from('x'), { contentType: 'text/plain' }),
      );
      expect(statusOf(error)).toBe(400);
      expect(statusOf(await caught(store.get(key)))).toBe(400);
    }
    expect(await filesUnder(root)).toEqual([]);
  });

  it('keeps a and a/b, and A and a, as distinct objects', async () => {
    const store = open();
    await store.put('a', Buffer.from('leaf'), { contentType: 'text/plain' });
    await store.put('a/b', Buffer.from('child'), { contentType: 'text/plain' });
    await store.put('A', Buffer.from('upper'), { contentType: 'text/plain' });
    expect((await store.get('a')).toString()).toBe('leaf');
    expect((await store.get('a/b')).toString()).toBe('child');
    expect((await store.get('A')).toString()).toBe('upper');
    expect((await store.list('')).map(({ key }) => key)).toEqual([
      'A',
      'a',
      'a/b',
    ]);
  });

  it('round-trips keys with %, spaces and non-ASCII through list, inside the root', async () => {
    const store = open();
    const keys = [
      '100% done/file name.txt',
      'café/日本.txt',
      '%41',
      '..x/y..',
      'a\\..\\..\\b',
      '%2e%2e/%2fetc',
      'emoji/\u{1f600}',
    ];
    for (const key of keys) {
      await store.put(key, Buffer.from(key), { contentType: 'text/plain' });
    }
    const listed = (await store.list('')).map(({ key }) => key);
    expect(listed).toEqual(
      [...keys].sort((left, right) =>
        Buffer.compare(Buffer.from(left), Buffer.from(right)),
      ),
    );
    for (const key of keys) {
      expect((await store.get(key)).toString()).toBe(key);
    }
    for (const file of await filesUnder(root)) {
      expect(file.startsWith(`private${path.sep}`)).toBe(true);
      expect(path.basename(file)).toMatch(/^o\.(?:[a-z0-9._-]|%[0-9A-F]{2})+$/);
    }
  });

  it('rejects a key segment too long for a file name', async () => {
    const error = await caught(
      open().put('x'.repeat(300), Buffer.from('x'), {
        contentType: 'text/plain',
      }),
    );
    expect(statusOf(error)).toBe(400);
  });

  it('lets exactly one of two concurrent create-only writes win', async () => {
    const store = open();
    const results = await Promise.allSettled(
      ['one', 'two'].map((body) =>
        store.put('race', Buffer.from(body), {
          contentType: 'text/plain',
          ifAbsent: true,
        }),
      ),
    );
    const winners = results.filter((result) => result.status === 'fulfilled');
    const losers = results.filter((result) => result.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(
      losers.map((result) =>
        result.status === 'rejected' ? statusOf(result.reason) : undefined,
      ),
    ).toEqual([412]);
    expect(['one', 'two']).toContain((await store.get('race')).toString());
    expect(await filesUnder(root)).toEqual([path.join('private', 'o.race')]);
  });

  it('takes over a stale lock', async () => {
    const store = open();
    await store.put('doc', Buffer.from('v1'), { contentType: 'text/plain' });
    const { version } = await store.head('doc');
    const lockPath = path.join(root, 'private', 'l.doc');
    await fs.writeFile(lockPath, 'crashed-holder');
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lockPath, old, old);

    await store.put('doc', Buffer.from('v2'), {
      contentType: 'text/plain',
      ifVersion: version,
    });
    expect((await store.get('doc')).toString()).toBe('v2');
    expect(await filesUnder(root)).toEqual([path.join('private', 'o.doc')]);
  });

  it('waits for a held lock', async () => {
    const store = open();
    await store.put('doc', Buffer.from('v1'), { contentType: 'text/plain' });
    const { version } = await store.head('doc');
    const lockPath = path.join(root, 'private', 'l.doc');
    await fs.writeFile(lockPath, 'holder');
    let done = false;
    const pending = store.delete('doc', { ifVersion: version }).then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(done).toBe(false);
    await fs.rm(lockPath);
    await pending;
    expect(statusOf(await caught(store.head('doc')))).toBe(404);
  });

  it('reports a corrupt header as an error without a 4xx status', async () => {
    const store = open();
    await fs.mkdir(path.join(root, 'private'), { recursive: true });
    await fs.writeFile(path.join(root, 'private', 'o.bad'), 'not an object');
    // Start each read only when it is awaited: a rejection created early and
    // awaited later is unhandled in between, and Jest can fail the test on it.
    for (const read of [
      () => store.head('bad'),
      () => store.get('bad'),
      () => store.list(''),
    ]) {
      const error = await caught(read());
      expect(error).toBeInstanceOf(Error);
      expect(statusOf(error)).toBeUndefined();
      expect(isNotFound(error)).toBe(false);
    }
  });

  it('skips temp and lock files when listing and sweeps old temp files', async () => {
    const store = open();
    await store.put('doc', Buffer.from('x'), { contentType: 'text/plain' });
    const dir = path.join(root, 'private');
    await fs.writeFile(path.join(dir, 't.fresh'), 'partial');
    await fs.writeFile(path.join(dir, 't.old'), 'partial');
    await fs.writeFile(path.join(dir, 'l.doc'), 'lock');
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(path.join(dir, 't.old'), old, old);

    expect((await store.list('')).map(({ key }) => key)).toEqual(['doc']);
    expect(await filesUnder(root)).toEqual(
      ['l.doc', 'o.doc', 't.fresh'].map((name) => path.join('private', name)),
    );
  });

  it('stores a write stream on finish', async () => {
    const store = open();
    const stream = await store.createWriteStream('streamed/doc', {
      contentType: 'application/octet-stream',
      ifAbsent: true,
    });
    stream.write(Buffer.from('part one, '));
    stream.end(Buffer.from('part two'));
    await finished(stream);
    expect((await store.get('streamed/doc')).toString()).toBe(
      'part one, part two',
    );
    expect(await store.head('streamed/doc')).toMatchObject({
      sizeBytes: 18,
      contentType: 'application/octet-stream',
    });

    const second = await store.createWriteStream('streamed/doc', {
      contentType: 'text/plain',
      ifAbsent: true,
    });
    second.end(Buffer.from('loser'));
    const error = await caught(finished(second));
    expect(statusOf(error)).toBe(412);
    expect((await store.get('streamed/doc')).toString()).toBe(
      'part one, part two',
    );
  });

  it('stores nothing from a destroyed write stream', async () => {
    const store = open();
    await store.put('doc', Buffer.from('original'), {
      contentType: 'text/plain',
    });
    const stream = await store.createWriteStream('doc', {
      contentType: 'text/plain',
    });
    stream.write(Buffer.from('partial'));
    const closed = new Promise((resolve) => stream.once('close', resolve));
    stream.on('error', () => undefined);
    stream.destroy(new Error('aborted'));
    await closed;
    expect((await store.get('doc')).toString()).toBe('original');
    expect(await filesUnder(root)).toEqual([path.join('private', 'o.doc')]);
  });

  it('issues relay transfer targets and public URLs', async () => {
    const U = '0123abcd-0123-4123-8123-0123456789ab';
    const containers = open('shared-containers');
    const upload = await containers.createUploadTarget(
      `staged/${U}/${U}/${U}/${U}`,
      {
        contentLength: 5,
        contentType: 'image/png',
        expiresAt: new Date(Date.now() + 60_000),
      },
    );
    expect(
      upload.url.startsWith(
        'https://canopy.example/api/v1/storage/transfers?token=',
      ),
    ).toBe(true);
    expect(upload.method).toBe('PUT');
    expect(upload.headers['Content-Length']).toBe('5');

    const download = await containers.createDownloadTarget(
      `revisions/${U}/${U}/${U}/${U}`,
      { expiresAt: new Date(Date.now() + 60_000), disposition: 'attachment' },
    );
    expect(
      download.url.startsWith(
        'https://canopy.example/api/v1/storage/transfers?token=',
      ),
    ).toBe(true);

    // The relay serves no upload into `public` (CAN-8151). The local method
    // throws synchronously, so it is called inside an async arrow.
    const store = open('public');
    const refused = await caught(
      (async () =>
        store.createUploadTarget('users/u1.png', {
          contentLength: 5,
          expiresAt: new Date(Date.now() + 60_000),
        }))(),
    );
    expect(statusOf(refused)).toBe(400);

    const key = 'users/a b%/é.png';
    const url = store.publicUrl(key);
    expect(
      url.startsWith('https://canopy.example/api/v1/storage/public/'),
    ).toBe(true);
    expect(store.keyFromPublicUrl(url)).toBe(key);
    expect(store.keyFromPublicUrl('https://elsewhere.example/x')).toBeNull();
    expect(store.nativeUri).toBeUndefined();
  });

  it('names the storage directory in the first failed write', async () => {
    await fs.chmod(root, 0o500);
    try {
      const store = open();
      const first = await caught(
        store.put('doc', Buffer.from('x'), { contentType: 'text/plain' }),
      );
      expect(statusOf(first)).toBeUndefined();
      expect(first instanceof Error ? first.message : '').toContain(root);
      const second = await caught(
        store.put('doc', Buffer.from('x'), { contentType: 'text/plain' }),
      );
      expect(second instanceof Error ? second.message : root).not.toContain(
        root,
      );
    } finally {
      await fs.chmod(root, 0o700);
    }
  });

  it('refuses a relative storage directory', async () => {
    const store = openObjectStore('private', {
      ...env(),
      CANOPY_STORAGE_LOCAL_DIR: 'relative/dir',
    });
    const error = await caught(store.get('doc'));
    expect(error).toBeInstanceOf(Error);
    expect(statusOf(error)).toBeUndefined();
  });
});
