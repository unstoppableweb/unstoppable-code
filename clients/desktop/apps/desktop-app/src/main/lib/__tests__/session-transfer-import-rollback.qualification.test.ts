import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type * as NodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Parser } from 'tar';
import {
  packSessionBundle,
  unpackSessionBundle,
} from '../session-bundle-archive';
import {
  discardStagedSessionImport,
  getStagedSessionImportPathForTesting,
  importChatSession,
  inspectChatSessionImport,
  sanitizeTabForExport,
} from '../session-transfer';
import { cleanupPersistedWorktreeData } from '../worktree-data-cleanup';
import { removeWorkEntryRow } from '../cowork-work-entries';

const mockBundle: { bytes: Buffer; contentHash: string } = {
  bytes: Buffer.alloc(0),
  contentHash: '',
};

jest.mock('electron', () => ({ app: { getVersion: (): string => '1.0.0' } }));
jest.mock('../canopy-cloud-account-store', () => ({
  subscribeCanopyCloudAccountChanges: jest.fn(),
  loadCanopyCloudAccount: jest.fn(() =>
    Promise.resolve({
      apiKey: 'key',
      capabilities: ['session-exports-v1'],
      account: { id: 'acct-1' },
    }),
  ),
}));
jest.mock('../../session-exports/canopy-server-client', () => ({
  getSessionExport: jest.fn(() =>
    Promise.resolve({ contentHash: mockBundle.contentHash }),
  ),
  downloadSessionExportBundle: jest.fn(() => Promise.resolve(mockBundle.bytes)),
}));
jest.mock('../sidebar-items', () => ({
  readAllSidebarItems: jest.fn(() =>
    Promise.resolve({
      items: [
        {
          id: 'cowork-1',
          type: 'cowork',
          name: 'Cowork',
          color: '#000000',
          order: 0,
          collapsed: false,
          worktrees: [],
        },
      ],
    }),
  ),
}));
jest.mock('../cowork-work-entries', () => ({
  createWorkEntry: jest.fn(() => Promise.resolve({ entry: { id: 'entry-1' } })),
  removeWorkEntryRow: jest.fn(() => Promise.resolve()),
}));
jest.mock('../worktree-data-cleanup', () => ({
  cleanupPersistedWorktreeData: jest.fn(() => Promise.resolve()),
}));
jest.mock('../chat-tabs-reader', () => ({
  readChatTabsFile: jest.fn(() =>
    Promise.resolve({ version: 1, tabs: [], activeTabId: '' }),
  ),
}));
jest.mock('../chat-tab-dispatch-utils', () => ({
  upsertPersistedChatTab: jest.fn(() => Promise.reject(new Error('disk full'))),
}));
jest.mock('../../browser/browser-profile-lifecycle', () => ({
  withBrowserTaskOwnerRemoval: (
    _projectId: string,
    _worktreeId: string,
    work: () => Promise<void>,
  ): Promise<void> => work(),
}));

describe('session import rollback (CAN-4113)', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'can-4113-'));
  const build = globalThis as Record<string, unknown>;
  const originalBaseUrl = build.__CANOPY_CLOUD_BASE_URL__;

  beforeAll(async () => {
    // The account context resolves the cloud base URL; the client is mocked.
    build.__CANOPY_CLOUD_BASE_URL__ = 'https://cloud.example.test';
    const bundleDir = join(scratch, 'bundle');
    mkdirSync(bundleDir);
    writeFileSync(
      join(bundleDir, 'canopy-session.json'),
      JSON.stringify({
        version: 1,
        appVersion: '1.0.0',
        exportedAt: '2026-11-05T10:00:00.000Z',
        source: {
          projectId: 'src-p',
          worktreeId: 'src-w',
          chatId: 'src-c',
          workspaceName: 'Src',
        },
        workspaceType: 'cowork',
        repos: [],
        tab: {
          id: 'src-c',
          title: 'Imported chat',
          createdAt: '2026-11-05T09:00:00.000Z',
          messages: [],
        },
      }),
    );
    const archivePath = join(scratch, 'bundle.tar.gz');
    await packSessionBundle(bundleDir, archivePath);
    mockBundle.bytes = readFileSync(archivePath);
    mockBundle.contentHash = createHash('sha256')
      .update(mockBundle.bytes)
      .digest('hex');
  });

  afterAll(() => {
    build.__CANOPY_CLOUD_BASE_URL__ = originalBaseUrl;
    rmSync(scratch, { recursive: true, force: true });
  });

  // CAN-8335: an exported chat another computer drives stays its in the
  // copy until a turn of this computer's own starts there.
  it("keeps another computer's remote-turn latch in an exported chat", () => {
    expect(
      sanitizeTabForExport({
        id: 'c1',
        title: 'Chat',
        createdAt: '2026-11-01T10:00:00.000Z',
        messages: [],
        remoteTurnLatch: 'remote-input',
      }).remoteTurnLatch,
    ).toBe('remote-input');
  });

  it('removes the new Work Entry and keeps the staged export when the chat write fails', async () => {
    await inspectChatSessionImport({
      workspaceId: 'cowork-1',
      exportId: 'exp-1',
    });
    await expect(
      importChatSession(
        { exportId: 'exp-1', workspaceId: 'cowork-1' },
        () => null,
      ),
    ).rejects.toThrow('disk full');
    expect(cleanupPersistedWorktreeData).toHaveBeenCalledWith(
      'cowork-1',
      'entry-1',
    );
    expect(removeWorkEntryRow).toHaveBeenCalledWith('cowork-1', 'entry-1');
    expect(getStagedSessionImportPathForTesting('exp-1')).not.toBeNull();

    await discardStagedSessionImport('exp-1');
    expect(getStagedSessionImportPathForTesting('exp-1')).toBeNull();
  });

  it('refuses a crafted archive on the inspect path a paired device drives (CAN-8915)', async () => {
    const stagedPrefix = `canopy-session-import-${process.pid}-`;
    const staged = (): string[] =>
      readdirSync(tmpdir()).filter((name) => name.startsWith(stagedPrefix));
    const before = staged();
    const original = { ...mockBundle };
    mockBundle.bytes = gzipSync(crafted.infinitePaxSize());
    mockBundle.contentHash = createHash('sha256')
      .update(mockBundle.bytes)
      .digest('hex');
    try {
      await expect(
        inspectChatSessionImport({
          workspaceId: 'cowork-1',
          exportId: 'exp-crafted',
        }),
      ).rejects.toBeInstanceOf(Error);
    } finally {
      Object.assign(mockBundle, original);
    }
    expect(getStagedSessionImportPathForTesting('exp-crafted')).toBeNull();
    expect(staged()).toEqual(before);
  });
});

function tarHeader(fields: {
  path: string;
  type?: string;
  linkpath?: string;
  size: number;
}): Buffer {
  const octal = (value: number, width: number): string =>
    `${value.toString(8).padStart(width - 1, '0')}\0`;
  const block = Buffer.alloc(512);
  block.write(fields.path, 0, 100, 'utf8');
  block.write(octal(0o644, 8), 100);
  block.write(octal(0, 8), 108);
  block.write(octal(0, 8), 116);
  block.write(octal(fields.size, 12), 124);
  block.write(octal(0, 12), 136);
  block.fill(' ', 148, 156);
  block.write(fields.type ?? '0', 156);
  block.write(fields.linkpath ?? '', 157, 100, 'utf8');
  block.write('ustar\0', 257);
  block.write('00', 263);
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  block.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  return block;
}

function tarEntry(
  fields: { path: string; type?: string; linkpath?: string },
  body: Buffer = Buffer.alloc(0),
): Buffer {
  const padding = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([
    tarHeader({ ...fields, size: body.length }),
    body,
    padding,
  ]);
}

function paxRecord(key: string, value: string): Buffer {
  const payload = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(payload) + 1;
  while (String(length).length + Buffer.byteLength(payload) !== length) {
    length = String(length).length + Buffer.byteLength(payload);
  }
  return Buffer.from(`${String(length)}${payload}`);
}

const paxHeader = (body: Buffer): Buffer =>
  tarEntry({ path: 'PaxHeader', type: 'x' }, body);

const archiveEnd = (): Buffer => Buffer.alloc(1024);

const crafted = {
  infinitePaxSize: (): Buffer =>
    Buffer.concat([
      paxHeader(Buffer.from('17 size=Infinity\n')),
      tarEntry({ path: 'a.txt' }, Buffer.from('hello')),
      tarEntry({ path: 'b.txt' }, Buffer.from('world')),
      archiveEnd(),
    ]),
  newlineSplitPaxPath: (): Buffer =>
    Buffer.concat([
      paxHeader(
        paxRecord('path', `${'A'.repeat(95)}\n24 path=forged-name.txt`),
      ),
      tarEntry({ path: 'A'.repeat(95) }, Buffer.from('content')),
      archiveEnd(),
    ]),
  entryInPaxBody: (): Buffer => {
    const first = paxRecord('size', '0');
    return Buffer.concat([
      tarEntry({ path: 'pax-1', type: 'x' }, first),
      tarHeader({ path: 'pax-2', type: 'x', size: 512 }),
      tarHeader({ path: 'hidden.txt', size: 0 }),
      archiveEnd(),
    ]);
  },
  linkpathAncestorOfPath: (): Buffer =>
    Buffer.concat([
      paxHeader(paxRecord('linkpath', 'a')),
      tarEntry({ path: 'a/b' }, Buffer.from('x')),
      archiveEnd(),
    ]),
  deepLinkpath: (): Buffer =>
    Buffer.concat([
      paxHeader(paxRecord('linkpath', `${'a/'.repeat(8192)}a`)),
      tarEntry({ path: 'x.txt' }, Buffer.from('x')),
      archiveEnd(),
    ]),
  zstdMagic: (): Buffer => Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3, 4]),
};

describe('session bundle import refuses crafted archives (CAN-8915)', () => {
  let root = '';
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'can-8915-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function unpackCrafted(
    archive: Buffer,
  ): Promise<{ outcome: unknown; files: string[] }> {
    const archivePath = join(root, 'bundle.tar.gz');
    const dest = join(root, 'out');
    mkdirSync(dest);
    writeFileSync(archivePath, archive);
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      unpackSessionBundle(archivePath, dest).then(
        () => 'resolved',
        (error: unknown) => error,
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('timed out'), 3000);
      }),
    ]).finally(() => clearTimeout(timer));
    return {
      outcome,
      files: readdirSync(dest, { recursive: true }).map(String),
    };
  }

  it('does not apply a PAX record forged by a newline inside a path', async () => {
    const { files } = await unpackCrafted(
      gzipSync(crafted.newlineSplitPaxPath()),
    );
    expect(files).not.toContain('forged-name.txt');
  });

  it('refuses an entry hidden in the body of a second PAX header', async () => {
    const { outcome, files } = await unpackCrafted(
      gzipSync(crafted.entryInPaxBody()),
    );
    expect(outcome).toBeInstanceOf(Error);
    expect(files).toEqual([]);
  });

  it('refuses an infinite PAX size with an error', async () => {
    const { outcome, files } = await unpackCrafted(
      gzipSync(crafted.infinitePaxSize()),
    );
    expect(outcome).toBeInstanceOf(Error);
    expect(files).toEqual([]);
  });

  it('refuses a bare zstd magic header with an error', async () => {
    const { outcome, files } = await unpackCrafted(crafted.zstdMagic());
    expect(outcome).toBeInstanceOf(Error);
    expect(files).toEqual([]);
  });

  it('settles when a linkpath is an ancestor of its own entry path', async () => {
    const { outcome } = await unpackCrafted(
      gzipSync(crafted.linkpathAncestorOfPath()),
    );
    expect(outcome).not.toBe('timed out');
  }, 10_000);

  it('keeps the path bookkeeping for a deep link target small', async () => {
    const started = performance.now();
    const { outcome } = await unpackCrafted(gzipSync(crafted.deepLinkpath()));
    expect(outcome).not.toBe('timed out');
    expect(performance.now() - started).toBeLessThan(1000);
  }, 30_000);
});

const archiveOf = (...entries: Buffer[]): Buffer =>
  gzipSync(Buffer.concat([...entries, archiveEnd()]));

describe('session bundle extraction pass refuses on its own (CAN-8915)', () => {
  let root = '';
  let dest = '';
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'can-8915-extract-'));
    dest = join(root, 'out');
    mkdirSync(dest);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  // The validation pass reads the archive through createReadStream and the
  // extraction pass reads the file itself, so serving a harmless archive to
  // the first read swaps the archive between the passes.
  async function unpackAfterSwap(
    harmless: Buffer,
    extracted: Buffer,
    limits = { maxEntries: 10_000, maxExpandedBytes: 512 * 1024 * 1024 },
  ): Promise<unknown> {
    const harmlessPath = join(root, 'harmless.tar.gz');
    const archivePath = join(root, 'bundle.tar.gz');
    writeFileSync(harmlessPath, harmless);
    writeFileSync(archivePath, extracted);
    const fs = jest.requireActual<typeof NodeFs>('node:fs');
    const realCreateReadStream = fs.createReadStream;
    const swap = jest
      .spyOn(fs, 'createReadStream')
      .mockImplementationOnce(() => realCreateReadStream(harmlessPath));
    const outcome = await unpackSessionBundle(archivePath, dest, limits).then(
      () => 'resolved',
      (error: unknown) => error,
    );
    expect(swap).toHaveBeenCalledTimes(1);
    return outcome;
  }

  const rootEntries = (): string[] => readdirSync(root).sort();
  const written = (): string[] => readdirSync(dest);
  const harmless = (): Buffer =>
    archiveOf(tarEntry({ path: 'first.txt' }, Buffer.from('first')));

  it('stops at a symbolic link entry', async () => {
    const outcome = await unpackAfterSwap(
      harmless(),
      archiveOf(
        tarEntry({ path: 'first.txt' }, Buffer.from('first')),
        tarEntry({ path: 'link', type: '2', linkpath: 'first.txt' }),
        tarEntry({ path: 'after.txt' }, Buffer.from('after')),
      ),
    );
    expect(outcome).toEqual(
      new Error(
        'Session bundle archive contains a forbidden symbolic link entry: link',
      ),
    );
    expect(written()).not.toContain('link');
    expect(written()).not.toContain('after.txt');
    expect(rootEntries()).toEqual(['bundle.tar.gz', 'harmless.tar.gz', 'out']);
  });

  it('stops at a hard link entry', async () => {
    const outcome = await unpackAfterSwap(
      harmless(),
      archiveOf(
        tarEntry({ path: 'first.txt' }, Buffer.from('first')),
        tarEntry({ path: 'hard', type: '1', linkpath: 'first.txt' }),
        tarEntry({ path: 'after.txt' }, Buffer.from('after')),
      ),
    );
    expect(outcome).toEqual(
      new Error(
        'Session bundle archive contains a forbidden hard link entry: hard',
      ),
    );
    expect(written()).not.toContain('hard');
    expect(written()).not.toContain('after.txt');
    expect(rootEntries()).toEqual(['bundle.tar.gz', 'harmless.tar.gz', 'out']);
  });

  it('stops past the entry-count limit', async () => {
    const outcome = await unpackAfterSwap(
      harmless(),
      archiveOf(
        tarEntry({ path: 'a.txt' }, Buffer.from('a')),
        tarEntry({ path: 'b.txt' }, Buffer.from('b')),
        tarEntry({ path: 'c.txt' }, Buffer.from('c')),
      ),
      { maxEntries: 2, maxExpandedBytes: 4096 },
    );
    expect(outcome).toEqual(
      new Error('Session bundle archive exceeds the 2 entry limit.'),
    );
    expect(written()).not.toContain('c.txt');
    expect(rootEntries()).toEqual(['bundle.tar.gz', 'harmless.tar.gz', 'out']);
  });

  it('stops past the expanded-size limit', async () => {
    const outcome = await unpackAfterSwap(
      harmless(),
      archiveOf(
        tarEntry({ path: 'a.txt' }, Buffer.alloc(3000, 'a')),
        tarEntry({ path: 'b.txt' }, Buffer.alloc(3000, 'b')),
      ),
      { maxEntries: 10, maxExpandedBytes: 4096 },
    );
    expect(outcome).toEqual(
      new Error(
        'Session bundle archive exceeds the 4096 byte expanded-size limit.',
      ),
    );
    expect(written()).not.toContain('b.txt');
    expect(rootEntries()).toEqual(['bundle.tar.gz', 'harmless.tar.gz', 'out']);
  });
});

describe('session bundle import keeps entries inside the import directory (CAN-8915)', () => {
  let root = '';
  let dest = '';
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'can-8915-paths-'));
    dest = join(root, 'out');
    mkdirSync(dest);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function unpack(archive: Buffer): Promise<unknown> {
    const archivePath = join(root, 'bundle.tar.gz');
    writeFileSync(archivePath, archive);
    return unpackSessionBundle(archivePath, dest).then(
      () => 'resolved',
      (error: unknown) => error,
    );
  }

  const inside = (): string[] =>
    readdirSync(dest, { recursive: true }).map(String);

  it('writes nothing outside for a parent-directory path', async () => {
    const outcome = await unpack(
      archiveOf(tarEntry({ path: '../escape' }, Buffer.from('escape'))),
    );
    expect(readdirSync(root).sort()).toEqual(['bundle.tar.gz', 'out']);
    if (outcome !== 'resolved') expect(outcome).toBeInstanceOf(Error);
    expect(inside().every((path) => !path.split('/').includes('..'))).toBe(
      true,
    );
  });

  it('writes nothing at an absolute path', async () => {
    const absolute = join(root, 'abs', 'target.txt');
    const outcome = await unpack(
      archiveOf(
        paxHeader(paxRecord('path', absolute)),
        tarEntry({ path: 'target.txt' }, Buffer.from('absolute')),
      ),
    );
    expect(readdirSync(root).sort()).toEqual(['bundle.tar.gz', 'out']);
    if (outcome === 'resolved') {
      expect(readFileSync(join(dest, absolute), 'utf8')).toBe('absolute');
    } else {
      expect(outcome).toBeInstanceOf(Error);
      expect(inside()).toEqual([]);
    }
  });
});

describe('session bundle import accepts highly compressible exports (CAN-8915)', () => {
  const RUN_BYTES = 32 * 1024 * 1024;
  let root = '';
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'can-8915-ratio-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // A long run of one character is what lets gzip pass 1000:1; a repeated
  // transcript line stays near 250:1.
  async function packCompressibleExport(): Promise<{
    archivePath: string;
    expandedBytes: number;
    ratio: number;
  }> {
    const bundleDir = join(root, 'bundle');
    mkdirSync(bundleDir);
    writeFileSync(
      join(bundleDir, 'canopy-session.json'),
      JSON.stringify({ version: 1, tab: { id: 'c', title: 'Chat' } }),
    );
    writeFileSync(
      join(bundleDir, 'transcript.jsonl'),
      `${JSON.stringify({ type: 'tool_result', content: ' '.repeat(RUN_BYTES) })}\n`,
    );
    const archivePath = join(root, 'bundle.tar.gz');
    const { sizeBytes } = await packSessionBundle(bundleDir, archivePath);
    const expandedBytes = gunzipSync(readFileSync(archivePath)).length;
    return { archivePath, expandedBytes, ratio: expandedBytes / sizeBytes };
  }

  it('imports an export that compresses past 1000:1 within the size limit', async () => {
    const { archivePath, expandedBytes, ratio } =
      await packCompressibleExport();
    expect(ratio).toBeGreaterThan(1000);
    expect(expandedBytes).toBeLessThan(512 * 1024 * 1024);
    const dest = join(root, 'out');
    mkdirSync(dest);

    await unpackSessionBundle(archivePath, dest);

    expect(readdirSync(dest).sort()).toEqual([
      'canopy-session.json',
      'transcript.jsonl',
    ]);
    expect(readFileSync(join(dest, 'transcript.jsonl')).length).toBeGreaterThan(
      RUN_BYTES,
    );
  }, 30_000);

  it('still refuses the same export past the expanded-size limit', async () => {
    const { archivePath } = await packCompressibleExport();
    const dest = join(root, 'out');
    mkdirSync(dest);

    await expect(
      unpackSessionBundle(archivePath, dest, {
        maxEntries: 10_000,
        maxExpandedBytes: 16 * 1024 * 1024,
      }),
    ).rejects.toThrow(
      'Session bundle archive exceeds the 16777216 byte expanded-size limit.',
    );
    expect(readdirSync(dest)).toEqual([]);
  }, 30_000);
});

describe('session bundle validation counts records it does not yield (CAN-8915)', () => {
  let root = '';
  let dest = '';
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'can-8915-records-'));
    dest = join(root, 'out');
    mkdirSync(dest);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const globalHeader = (body: Buffer): Buffer =>
    tarEntry({ path: 'GlobalHead', type: 'g' }, body);
  const largeComment = (): Buffer =>
    globalHeader(paxRecord('comment', 'x'.repeat(3000)));

  async function unpack(
    archive: Buffer,
    limits: { maxEntries: number; maxExpandedBytes: number },
  ): Promise<unknown> {
    const archivePath = join(root, 'bundle.tar.gz');
    writeFileSync(archivePath, archive);
    return unpackSessionBundle(archivePath, dest, limits).then(
      () => 'resolved',
      (error: unknown) => error,
    );
  }

  it('refuses metadata after the last entry past the expanded-size limit', async () => {
    const outcome = await unpack(
      archiveOf(
        tarEntry({ path: 'a.txt' }, Buffer.from('hello')),
        largeComment(),
        largeComment(),
        largeComment(),
      ),
      { maxEntries: 100, maxExpandedBytes: 8192 },
    );
    expect(outcome).toEqual(
      new Error(
        'Session bundle archive exceeds the 8192 byte expanded-size limit.',
      ),
    );
    expect(readdirSync(dest)).toEqual([]);
  });

  it('refuses an archive of only metadata past the expanded-size limit', async () => {
    const outcome = await unpack(
      archiveOf(largeComment(), largeComment(), largeComment()),
      { maxEntries: 100, maxExpandedBytes: 8192 },
    );
    expect(outcome).toEqual(
      new Error(
        'Session bundle archive exceeds the 8192 byte expanded-size limit.',
      ),
    );
    expect(readdirSync(dest)).toEqual([]);
  });

  it('refuses a flood of small metadata records past the entry limit', async () => {
    const flood = Array.from({ length: 32 }, () =>
      globalHeader(paxRecord('comment', 'x')),
    );
    const outcome = await unpack(
      archiveOf(...flood, tarEntry({ path: 'a.txt' }, Buffer.from('hello'))),
      { maxEntries: 4, maxExpandedBytes: 1024 * 1024 },
    );
    expect(outcome).toEqual(
      new Error('Session bundle archive exceeds the 4 entry limit.'),
    );
    expect(readdirSync(dest)).toEqual([]);
  });
});

describe('session bundle validation stops reading at the first limit (CAN-8915)', () => {
  const MIB = 1024 * 1024;
  let root = '';
  let dest = '';
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'can-8915-early-'));
    dest = join(root, 'out');
    mkdirSync(dest);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const globalComment = (bytes: number): Buffer =>
    tarEntry(
      { path: 'GlobalHead', type: 'g' },
      paxRecord('comment', 'x'.repeat(bytes)),
    );

  // Every decompressed byte reaches the parser through push().
  async function unpackCounting(
    archive: Buffer,
    limits: { maxEntries: number; maxExpandedBytes: number },
  ): Promise<{ outcome: unknown; parsedBytes: number }> {
    const push = jest.spyOn(Parser.prototype, 'push');
    const archivePath = join(root, 'bundle.tar.gz');
    writeFileSync(archivePath, archive);
    const outcome = await unpackSessionBundle(archivePath, dest, limits).then(
      () => 'resolved',
      (error: unknown) => error,
    );
    const parsedBytes = push.mock.calls.reduce(
      (sum, [chunk]) => sum + chunk.length,
      0,
    );
    push.mockRestore();
    return { outcome, parsedBytes };
  }

  // The record bound counts every block outside entry bodies, so large
  // metadata records trip the entry limit first; a high entry limit shows
  // the expanded-size limit stopping the read on its own.
  it('stops a metadata-only archive soon after either limit', async () => {
    const archive = archiveOf(
      ...Array.from({ length: 128 }, () => globalComment(512 * 1024)),
    );
    const byRecords = await unpackCounting(archive, {
      maxEntries: 8,
      maxExpandedBytes: MIB,
    });
    expect(byRecords.outcome).toEqual(
      new Error('Session bundle archive exceeds the 8 entry limit.'),
    );
    expect(byRecords.parsedBytes).toBeLessThan(2 * MIB);

    const byBytes = await unpackCounting(archive, {
      maxEntries: 1_000_000,
      maxExpandedBytes: MIB,
    });
    expect(byBytes.outcome).toEqual(
      new Error(
        'Session bundle archive exceeds the 1048576 byte expanded-size limit.',
      ),
    );
    expect(byBytes.parsedBytes).toBeLessThan(2 * MIB);
    expect(readdirSync(dest)).toEqual([]);
  }, 30_000);

  it('stops a flood of small metadata records soon after the entry limit', async () => {
    const flood = Array.from({ length: 20_000 }, () => globalComment(1));
    const { outcome, parsedBytes } = await unpackCounting(
      archiveOf(...flood, tarEntry({ path: 'a.txt' }, Buffer.from('hello'))),
      { maxEntries: 8, maxExpandedBytes: 512 * MIB },
    );
    expect(outcome).toEqual(
      new Error('Session bundle archive exceeds the 8 entry limit.'),
    );
    expect(parsedBytes).toBeLessThan(256 * 1024);
    expect(readdirSync(dest)).toEqual([]);
  }, 30_000);

  it('imports one large entry under a tight entry limit', async () => {
    const bundleDir = join(root, 'bundle');
    mkdirSync(bundleDir);
    writeFileSync(
      join(bundleDir, 'transcript.jsonl'),
      Buffer.alloc(64 * MIB, ' '),
    );
    const archivePath = join(root, 'bundle.tar.gz');
    await packSessionBundle(bundleDir, archivePath);

    await unpackSessionBundle(archivePath, dest, {
      maxEntries: 2,
      maxExpandedBytes: 65 * MIB,
    });

    expect(readdirSync(dest)).toEqual(['transcript.jsonl']);
    expect(readFileSync(join(dest, 'transcript.jsonl')).length).toBe(64 * MIB);
  }, 30_000);
});
