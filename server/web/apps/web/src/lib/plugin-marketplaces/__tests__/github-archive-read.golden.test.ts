import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import {
  fetchGitHubRepositorySnapshot,
  type MarketplaceFetch,
} from '../github-source';

const REVISION = 'a'.repeat(40);
const CONTENT = Buffer.from('# Plugin\n');
const CONTENT_SHA = createHash('sha1')
  .update(`blob ${String(CONTENT.byteLength)}\0`)
  .update(CONTENT)
  .digest('hex');

function tarEntry(
  fields: { path: string; type?: string },
  body: Buffer = Buffer.alloc(0),
): Buffer {
  const octal = (value: number, width: number): string =>
    `${value.toString(8).padStart(width - 1, '0')}\0`;
  const header = Buffer.alloc(512);
  header.write(fields.path, 0, 100, 'utf8');
  header.write(octal(0o644, 8), 100);
  header.write(octal(0, 8), 108);
  header.write(octal(0, 8), 116);
  header.write(octal(body.length, 12), 124);
  header.write(octal(0, 12), 136);
  header.fill(' ', 148, 156);
  header.write(fields.type ?? '0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  const padding = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([header, body, padding]);
}

const archives = {
  valid: (): Buffer =>
    gzipSync(
      Buffer.concat([
        tarEntry({ path: `repo-${REVISION}/plugin/README.md` }, CONTENT),
        Buffer.alloc(1024),
      ]),
    ),
  infinitePaxSize: (): Buffer =>
    gzipSync(
      Buffer.concat([
        tarEntry(
          { path: 'PaxHeader', type: 'x' },
          Buffer.from('17 size=Infinity\n'),
        ),
        tarEntry({ path: `repo-${REVISION}/plugin/README.md` }, CONTENT),
        Buffer.alloc(1024),
      ]),
    ),
  zstdMagic: (): Buffer => Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3, 4]),
};

function githubFetch(archive: Buffer): MarketplaceFetch {
  const json = (value: unknown): Response =>
    new Response(JSON.stringify(value), {
      headers: { 'content-type': 'application/json' },
    });
  return (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/repos/owner/repo/commits/main') {
      return Promise.resolve(json({ sha: REVISION }));
    }
    if (url.pathname === `/repos/owner/repo/git/trees/${REVISION}`) {
      return Promise.resolve(
        json({
          truncated: false,
          tree: [
            {
              path: 'plugin/README.md',
              type: 'blob',
              mode: '100644',
              sha: CONTENT_SHA,
              size: CONTENT.byteLength,
            },
          ],
        }),
      );
    }
    if (url.pathname === `/repos/owner/repo/tarball/${REVISION}`) {
      return Promise.resolve(new Response(new Uint8Array(archive)));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
}

async function readPluginReadme(archive: Buffer): Promise<Buffer> {
  const snapshot = await fetchGitHubRepositorySnapshot(
    { type: 'github', owner: 'owner', repo: 'repo', ref: 'main' },
    githubFetch(archive),
  );
  return snapshot.readFile('plugin/README.md');
}

describe('GitHub marketplace archive read (CAN-8915)', () => {
  it('reads a file from the repository archive', async () => {
    await expect(readPluginReadme(archives.valid())).resolves.toEqual(CONTENT);
  });

  it('refuses an infinite PAX size with an error', async () => {
    await expect(
      readPluginReadme(archives.infinitePaxSize()),
    ).rejects.toBeInstanceOf(Error);
  });

  it('refuses a bare zstd magic header with an error', async () => {
    await expect(readPluginReadme(archives.zstdMagic())).rejects.toThrow();
  });
});
