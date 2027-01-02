import { randomBytes } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { dirname, extname, join, sep } from 'node:path';
import {
  openRegularFileForRead,
  type AuthorizedFileRoots,
} from '../../lib/authorized-file-open';

const CONTENT_TYPES: ReadonlyMap<string, string> = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
]);

const HTML_EXTENSIONS = new Set(['.html', '.htm']);

export const HTML_SERVER_IDLE_MS = 10 * 60 * 1000;
export const HTML_SERVERS_PER_OWNER = 4;

function hasHiddenSegment(relative: string): boolean {
  return relative.split(/[\\/]/).some((segment) => segment.startsWith('.'));
}

export function servedType(relative: string): string | undefined {
  if (hasHiddenSegment(relative)) return undefined;
  return CONTENT_TYPES.get(extname(relative).toLowerCase());
}

export function isServableHtmlFile(fileName: string): boolean {
  return HTML_EXTENSIONS.has(extname(fileName).toLowerCase());
}

export function servedRelativePath(
  rawUrl: string,
  token: string,
): string | null {
  const query = rawUrl.search(/[?#]/);
  const path = query === -1 ? rawUrl : rawUrl.slice(0, query);
  const prefix = `/${token}/`;
  if (!path.startsWith(prefix)) return null;
  const segments: string[] = [];
  for (const raw of path.slice(prefix.length).split('/')) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (
      segment === '' ||
      segment.startsWith('.') ||
      segment.includes('\\') ||
      segment.includes('\0') ||
      segment.includes('/')
    )
      return null;
    segments.push(segment);
  }
  return segments.length === 0 ? null : segments.join('/');
}

export interface HtmlFileServerDeps {
  now(): number;
  maxBytes: number;
}

interface RunningServer {
  owner: string;
  folder: string;
  hostname: string;
  token: string;
  port: number;
  server: Server;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface ServedHtmlFile {
  host: string;
  port: number;
  path: string;
}

export class HtmlFileServers {
  private readonly servers = new Set<RunningServer>();

  constructor(private readonly deps: HtmlFileServerDeps) {}

  async serve(
    owner: string,
    file: string,
    roots: AuthorizedFileRoots,
  ): Promise<ServedHtmlFile> {
    if (!isServableHtmlFile(file))
      throw new Error('Only HTML files open in a preview tab.');
    const opened = await openRegularFileForRead(file, roots);
    await opened.fileHandle.close();
    if (!isServableHtmlFile(opened.absolutePath))
      throw new Error('Only HTML files open in a preview tab.');
    const folder = dirname(opened.absolutePath);
    const within = roots.paths.filter(
      (root) => folder === root || folder.startsWith(`${root}${sep}`),
    );
    if (within.length === 0)
      throw new Error('Cannot serve a folder outside the project.');
    if (within.some((root) => hasHiddenSegment(folder.slice(root.length))))
      throw new Error('Cannot serve a hidden folder.');
    const running =
      this.find(owner, folder) ?? (await this.start(owner, folder));
    this.touch(running);
    const name = opened.absolutePath.slice(folder.length + 1);
    return {
      host: running.hostname,
      port: running.port,
      path: `/${running.token}/${encodeURIComponent(name)}`,
    };
  }

  ownsPort(owner: string, port: number): boolean {
    for (const running of this.servers)
      if (running.owner === owner && running.port === port) return true;
    return false;
  }

  isServerPort(port: number): boolean {
    for (const running of this.servers) if (running.port === port) return true;
    return false;
  }

  closeFor(owner: string): void {
    for (const running of Array.from(this.servers))
      if (running.owner === owner) this.close(running);
  }

  closeAll(): void {
    for (const running of Array.from(this.servers)) this.close(running);
  }

  get size(): number {
    return this.servers.size;
  }

  private find(owner: string, folder: string): RunningServer | undefined {
    for (const running of this.servers)
      if (running.owner === owner && running.folder === folder) return running;
    return undefined;
  }

  private async start(owner: string, folder: string): Promise<RunningServer> {
    const owned = Array.from(this.servers)
      .filter((running) => running.owner === owner)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    while (owned.length >= HTML_SERVERS_PER_OWNER) {
      const oldest = owned.shift();
      if (oldest) this.close(oldest);
    }
    const running: RunningServer = {
      owner,
      folder,
      hostname: `h-${randomBytes(16).toString('hex')}.localhost`,
      token: randomBytes(32).toString('base64url'),
      port: 0,
      server: createServer((request, response) => {
        void this.handle(running, request, response);
      }),
      lastUsedAt: this.deps.now(),
      idleTimer: null,
    };
    await new Promise<void>((resolve, reject) => {
      running.server.once('error', reject);
      running.server.listen({ host: '127.0.0.1', port: 0 }, () => {
        running.server.off('error', reject);
        resolve();
      });
    });
    const address = running.server.address();
    if (address === null || typeof address === 'string') {
      running.server.close();
      throw new Error('The HTML file server did not get a port.');
    }
    running.port = address.port;
    this.servers.add(running);
    return running;
  }

  private touch(running: RunningServer): void {
    running.lastUsedAt = this.deps.now();
    if (running.idleTimer) clearTimeout(running.idleTimer);
    running.idleTimer = setTimeout(
      () => this.close(running),
      HTML_SERVER_IDLE_MS,
    );
    running.idleTimer.unref?.();
  }

  private close(running: RunningServer): void {
    if (!this.servers.delete(running)) return;
    if (running.idleTimer) clearTimeout(running.idleTimer);
    running.server.close();
    running.server.closeAllConnections();
  }

  private async handle(
    running: RunningServer,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const refuse = (status: number): void => {
      response.writeHead(status, BASE_HEADERS);
      response.end();
    };
    if (!this.servers.has(running)) return refuse(404);
    if (request.headers.host !== `${running.hostname}:${String(running.port)}`)
      return refuse(404);
    const method = request.method;
    if (method !== 'GET' && method !== 'HEAD') return refuse(405);
    const relative = servedRelativePath(request.url ?? '', running.token);
    if (relative === null) return refuse(404);
    if (servedType(relative) === undefined) return refuse(404);
    this.touch(running);
    let opened: Awaited<ReturnType<typeof openRegularFileForRead>>;
    try {
      opened = await openRegularFileForRead(join(running.folder, relative), {
        paths: [running.folder],
      });
    } catch {
      return refuse(404);
    }
    try {
      const type = servedType(
        opened.absolutePath.slice(running.folder.length + 1),
      );
      if (type === undefined) return refuse(404);
      const size = opened.fileStat.size;
      if (size > this.deps.maxBytes) return refuse(404);
      response.writeHead(200, {
        ...BASE_HEADERS,
        'Content-Type': type,
        'Content-Length': String(size),
      });
      if (method === 'HEAD') {
        response.end();
        return;
      }
      const stream = opened.fileHandle.createReadStream({
        start: 0,
        end: Math.max(0, size - 1),
        autoClose: false,
      });
      await new Promise<void>((resolve) => {
        stream.on('error', () => {
          response.destroy();
          resolve();
        });
        stream.on('end', resolve);
        response.on('close', resolve);
        stream.pipe(response);
      });
    } finally {
      await opened.fileHandle.close().catch(() => undefined);
    }
  }
}

const BASE_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
});
