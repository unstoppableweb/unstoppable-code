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

/**
 * Serves a paired computer's HTML file, with the assets beside it, to the
 * controller that asked (CAN-8743; docs/remote-control-protocol.md "HTML
 * files in a preview tab"). Each server is default-deny:
 *
 * - it listens on `127.0.0.1` only, on a port only its own controller's
 *   tunnel may dial (`ownsPort`); every request must name its own random
 *   `h-<hex>.localhost` host and start with its random token;
 * - it answers GET and HEAD only, with no listings and no writes;
 * - it serves regular files inside the clicked file's folder, by realpath,
 *   whose extension is a web asset's, and no path segment starting with `.`;
 * - its pages run at their own origin, `http://h-<hex>.localhost:<port>`, so
 *   they can't read the host-only cookies or the storage of the preview's
 *   other loopback servers, and their requests to them are cross-origin;
 * - it closes when idle, and its owner closes it when preview ends.
 */

/** The only types served; any other extension is refused. */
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

/** Whether a segment of `relative` starts with `.`; a Windows host uses `\`. */
function hasHiddenSegment(relative: string): boolean {
  return relative.split(/[\\/]/).some((segment) => segment.startsWith('.'));
}

/**
 * The content type a file inside the folder is served as, by its own path
 * relative to the folder, or undefined to refuse it: a segment starting with
 * `.` (dotfiles, `.git`) or a type outside the allow-list. Applied to the
 * requested path and again to the path it resolves to, so a link with an
 * allowed name can't serve a denied file.
 */
export function servedType(relative: string): string | undefined {
  if (hasHiddenSegment(relative)) return undefined;
  return CONTENT_TYPES.get(extname(relative).toLowerCase());
}

/** Whether `fileName` may be served as the page a server starts on. */
export function isServableHtmlFile(fileName: string): boolean {
  return HTML_EXTENSIONS.has(extname(fileName).toLowerCase());
}

/**
 * The file a request names, relative to the served folder, or null to
 * refuse it: anything but `/<token>/<path>`, malformed or encoded
 * separators, a backslash or NUL, an empty, `.` or `..` segment, or any
 * segment starting with `.` (dotfiles, `.git`). Decoded exactly once.
 */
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
  idleMs?: number;
  /** Serves a regular file inside `roots`; the server's folder is its only root. */
  openFile?: typeof openRegularFileForRead;
}

interface RunningServer {
  owner: string;
  folder: string;
  /** `h-<hex>.localhost`: the page's own origin, and a second key. */
  hostname: string;
  token: string;
  port: number;
  server: Server;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface ServedHtmlFile {
  /** `h-<hex>.localhost`, which the controller's preview dials as loopback. */
  host: string;
  port: number;
  /** The page's path on that server, token included: `/<token>/<name>`. */
  path: string;
}

/** Every HTML file server on this computer, by owning session. */
export class HtmlFileServers {
  private readonly servers = new Set<RunningServer>();

  constructor(private readonly deps: HtmlFileServerDeps) {}

  /**
   * Serves `file`'s folder for `owner` and returns the page's address.
   * `file` must already be authorized, as a realpath inside `roots`; the
   * folder is checked against `roots` again.
   */
  async serve(
    owner: string,
    file: string,
    roots: AuthorizedFileRoots,
  ): Promise<ServedHtmlFile> {
    if (!isServableHtmlFile(file))
      throw new Error('Only HTML files open in a preview tab.');
    const open = this.deps.openFile ?? openRegularFileForRead;
    const opened = await open(file, roots);
    await opened.fileHandle.close();
    // The file a link leads to must be an HTML file too.
    if (!isServableHtmlFile(opened.absolutePath))
      throw new Error('Only HTML files open in a preview tab.');
    // The folder of the page's realpath, inside a root (roots are realpaths).
    const folder = dirname(opened.absolutePath);
    const within = roots.paths.filter(
      (root) => folder === root || folder.startsWith(`${root}${sep}`),
    );
    if (within.length === 0)
      throw new Error('Cannot serve a folder outside the project.');
    // A hidden folder would be the server's root, out of the dotfile rule.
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

  /** Whether `port` is one of `owner`'s servers; the tunnel dials no other. */
  ownsPort(owner: string, port: number): boolean {
    for (const running of this.servers)
      if (running.owner === owner && running.port === port) return true;
    return false;
  }

  /** Whether `port` is any HTML file server's, whoever owns it. */
  isServerPort(port: number): boolean {
    for (const running of this.servers) if (running.port === port) return true;
    return false;
  }

  /** Closes every server `owner` started. */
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
      this.deps.idleMs ?? HTML_SERVER_IDLE_MS,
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
    // Only the server's own name: not 127.0.0.1, localhost or another host.
    if (request.headers.host !== `${running.hostname}:${String(running.port)}`)
      return refuse(404);
    // Read-only: GET and HEAD are the server's only endpoints.
    const method = request.method;
    if (method !== 'GET' && method !== 'HEAD') return refuse(405);
    const relative = servedRelativePath(request.url ?? '', running.token);
    if (relative === null) return refuse(404);
    if (servedType(relative) === undefined) return refuse(404);
    this.touch(running);
    const open = this.deps.openFile ?? openRegularFileForRead;
    let opened: Awaited<ReturnType<typeof openRegularFileForRead>>;
    try {
      opened = await open(join(running.folder, relative), {
        paths: [running.folder],
      });
    } catch {
      return refuse(404);
    }
    try {
      // The rules again, on the file the path resolved to inside the folder.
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
