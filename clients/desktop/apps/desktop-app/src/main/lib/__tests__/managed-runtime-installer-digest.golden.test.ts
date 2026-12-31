import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tar from 'tar';
import { ManagedRuntimeInstaller } from '../managed-runtime-installer';

jest.mock('tar', () => {
  const actual = jest.requireActual<typeof tar>('tar');
  return { ...actual, list: jest.fn(actual.list) };
});

const EXECUTABLE = '#!/bin/sh\necho runtime\n';

describe('managed runtime install checks the archive digest before extracting (CAN-8915)', () => {
  let root = '';
  let server: Server;
  let served: Buffer = Buffer.alloc(0);
  let origin = '';

  beforeAll(async () => {
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-length': served.length });
      response.end(served);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${String(port)}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'managed-runtime-digest-'));
    jest.mocked(tar.list).mockClear();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function packRuntime(
    executable: string,
    gzip: { level: number } | true = true,
  ): Promise<Buffer> {
    const source = join(root, `source-${String(Date.now())}`);
    mkdirSync(join(source, 'package'), { recursive: true });
    writeFileSync(join(source, 'package/runtime'), executable, {
      mode: 0o755,
    });
    writeFileSync(join(source, 'package/package.json'), '{}\n');
    const file = join(source, 'runtime.tgz');
    await tar.create(
      { gzip, portable: true, mtime: new Date(0), cwd: source, file },
      ['package'],
    );
    const bytes = readFileSync(file);
    rmSync(source, { recursive: true, force: true });
    return bytes;
  }

  function installer(pinned: Buffer): {
    runtimeRoot: string;
    install: () => Promise<string>;
  } {
    const runtimeRoot = join(root, 'runtimes');
    const managed = new ManagedRuntimeInstaller({
      root: runtimeRoot,
      artifact: {
        version: '1.0.0',
        url: `${origin}/runtime.tgz`,
        integrity: `sha512-${createHash('sha512').update(pinned).digest('base64')}`,
        archiveBytes: pinned.length,
        executableSha256: createHash('sha256').update(EXECUTABLE).digest('hex'),
      },
      executableName: 'runtime',
      label: 'Runtime',
      allowLoopback: true,
    });
    return {
      runtimeRoot,
      install: () =>
        managed.install(new AbortController().signal, () => undefined),
    };
  }

  it('installs the executable from an archive whose digest matches', async () => {
    const archive = await packRuntime(EXECUTABLE);
    served = archive;
    const { runtimeRoot, install } = installer(archive);

    const executable = await install();

    expect(executable).toBe(join(runtimeRoot, '1.0.0/runtime'));
    expect(readFileSync(executable, 'utf8')).toBe(EXECUTABLE);
    expect(statSync(executable).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(runtimeRoot, '1.0.0'))).toEqual(['runtime']);
    expect(readdirSync(runtimeRoot)).toEqual(['1.0.0']);
    expect(tar.list).toHaveBeenCalledTimes(1);
  });

  it('refuses an archive whose digest does not match before reading any entry', async () => {
    // Stored gzip keeps the two archives the same length, so only the digest
    // tells them apart.
    const pinned = await packRuntime(EXECUTABLE, { level: 0 });
    const swapped = await packRuntime('#!/bin/sh\necho swapped\n', {
      level: 0,
    });
    expect(swapped.length).toBe(pinned.length);
    expect(swapped.equals(pinned)).toBe(false);
    served = swapped;
    const { runtimeRoot, install } = installer(pinned);

    await expect(install()).rejects.toThrow(
      'Runtime download checksum did not match. Try connecting again.',
    );

    expect(tar.list).not.toHaveBeenCalled();
    expect(readdirSync(runtimeRoot)).toEqual([]);
  });
});
