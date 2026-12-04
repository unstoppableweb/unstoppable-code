/**
 * CAN-8743: the static server a paired computer runs for a controller that
 * opens one of its HTML files. The real `HtmlFileServers` serves a real
 * folder on this computer's loopback, and real HTTP requests check that it
 * is default-deny: only its token's paths, GET and HEAD, web asset types,
 * files inside the folder by realpath (no traversal, encoded separators,
 * symlinks out, dotfiles or `.git`), only its own `h-<hex>.localhost` Host
 * (its page's own origin), the port owned by one controller, and closed when
 * idle or by its owner.
 */
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HtmlFileServers,
  servedRelativePath,
  servedType,
} from '../host/html-file-servers';

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** Sends to the server at `served` with its own Host unless `hostHeader`. */
function send(
  served: { host: string; port: number },
  path: string,
  method = 'GET',
  hostHeader = `${served.host}:${String(served.port)}`,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: served.port,
        path,
        method,
        headers: { host: hostHeader },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

let base: string;
let project: string;
let site: string;
let servers: HtmlFileServers;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'html-servers-')));
  project = join(base, 'project');
  site = join(project, 'site');
  await mkdir(join(site, 'assets'), { recursive: true });
  await mkdir(join(site, '.git'), { recursive: true });
  await mkdir(join(base, 'outside'), { recursive: true });
  await writeFile(join(site, 'index.html'), '<h1>Studio</h1>');
  await writeFile(join(site, 'assets', 'app.css'), 'h1{color:red}');
  await writeFile(join(site, 'logo.png'), 'PNG');
  await writeFile(join(site, '.env'), 'SECRET=1');
  await writeFile(join(site, '.git', 'config'), '[core]');
  await writeFile(join(site, 'key.pem'), 'PRIVATE');
  await writeFile(join(site, 'README'), 'readme');
  await writeFile(join(project, 'sibling.css'), 'sibling{}');
  await writeFile(join(base, 'outside', 'secret.css'), 'secret{}');
  await symlink(join(base, 'outside', 'secret.css'), join(site, 'link.css'));
  await symlink(join(base, 'outside'), join(site, 'linked-dir'));
  // Allowed names inside the folder that lead to denied files there.
  await symlink(join(site, '.env'), join(site, 'notes.txt'));
  await symlink(join(site, '.git', 'config'), join(site, 'data.json'));
  await symlink(join(site, 'key.pem'), join(site, 'page.html'));
  servers = new HtmlFileServers({ now: Date.now, maxBytes: 1024 });
});

afterEach(async () => {
  servers.closeAll();
  await rm(base, { recursive: true, force: true });
});

const roots = (): { paths: string[] } => ({ paths: [project] });

describe('HTML file servers on a paired computer (CAN-8743)', () => {
  it('serves the page and its assets, on loopback, behind its token', async () => {
    const page = await servers.serve(
      'studio',
      join(site, 'index.html'),
      roots(),
    );
    const token = page.path.split('/')[1];
    expect(page.path).toBe(`/${token}/index.html`);
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(page.host).toMatch(/^h-[0-9a-f]{32}\.localhost$/);
    const html = await send(page, page.path);
    expect([html.status, html.body, html.headers['content-type']]).toEqual([
      200,
      '<h1>Studio</h1>',
      'text/html; charset=utf-8',
    ]);
    expect(html.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(html.headers['x-content-type-options']).toBe('nosniff');
    expect(html.headers['cache-control']).toBe('no-store');
    expect(html.headers['referrer-policy']).toBe('no-referrer');
    const css = await send(page, `/${token}/assets/app.css`);
    expect([css.status, css.body, css.headers['content-type']]).toEqual([
      200,
      'h1{color:red}',
      'text/css; charset=utf-8',
    ]);
    expect((await send(page, `/${token}/logo.png`)).status).toBe(200);
    expect((await send(page, `/${token}/logo.png`, 'HEAD')).status).toBe(200);
    // The same folder reuses its server.
    const again = await servers.serve(
      'studio',
      join(site, 'index.html'),
      roots(),
    );
    expect(again).toEqual(page);
    expect(servers.size).toBe(1);
  });

  it('refuses anything but its own Host, its token, GET and HEAD', async () => {
    const page = await servers.serve(
      'studio',
      join(site, 'index.html'),
      roots(),
    );
    const token = page.path.split('/')[1];
    for (const path of [
      '/index.html',
      '/wrong-token/index.html',
      `/${token}`,
      `/${token}/`,
    ])
      expect([path, (await send(page, path)).status]).toEqual([path, 404]);
    // Its page's own origin is a second key: not 127.0.0.1, localhost,
    // another server's name, or its name on another port.
    for (const hostHeader of [
      `127.0.0.1:${String(page.port)}`,
      `localhost:${String(page.port)}`,
      `h-${'0'.repeat(32)}.localhost:${String(page.port)}`,
      page.host,
      `${page.host}:1`,
    ])
      expect([
        hostHeader,
        (await send(page, page.path, 'GET', hostHeader)).status,
      ]).toEqual([hostHeader, 404]);
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS'])
      expect([method, (await send(page, page.path, method)).status]).toEqual([
        method,
        405,
      ]);
  });

  it('refuses traversal, encoded separators, symlinks out, dotfiles and other types', async () => {
    const page = await servers.serve(
      'studio',
      join(site, 'index.html'),
      roots(),
    );
    const token = page.path.split('/')[1];
    const refused = [
      '../sibling.css',
      '%2e%2e/sibling.css',
      '%2E%2E/sibling.css',
      'assets/..%2f..%2fsibling.css',
      'assets%2fapp.css',
      'assets%5capp.css',
      '..%5csibling.css',
      '%252e%252e/sibling.css',
      'index.html%00.css',
      'link.css',
      'linked-dir/secret.css',
      'notes.txt',
      'data.json',
      'page.html',
      '.env',
      '.git/config',
      'assets/.hidden.css',
      'key.pem',
      'README',
      'missing.css',
    ];
    for (const path of refused) {
      const reply = await send(page, `/${token}/${path}`);
      expect([path, reply.status, reply.body]).toEqual([path, 404, '']);
    }
  });

  it('starts only for an HTML file inside the project, and refuses its siblings', async () => {
    await expect(
      servers.serve('studio', join(site, 'assets', 'app.css'), roots()),
    ).rejects.toThrow('Only HTML files open in a preview tab.');
    await expect(
      servers.serve('studio', join(site, 'index.html'), {
        paths: [join(base, 'outside')],
      }),
    ).rejects.toThrow();
    await writeFile(join(base, 'outside', 'page.html'), '<p>out</p>');
    await symlink(
      join(base, 'outside', 'page.html'),
      join(site, 'escape.html'),
    );
    await expect(
      servers.serve('studio', join(site, 'escape.html'), roots()),
    ).rejects.toThrow();
    // An HTML name that leads to another type doesn't start a server.
    await expect(
      servers.serve('studio', join(site, 'page.html'), roots()),
    ).rejects.toThrow('Only HTML files open in a preview tab.');
    // A page in a hidden folder, or a link to one, would make that folder
    // the server's root, so its files would pass the dotfile rule.
    await mkdir(join(project, '.secrets'));
    await writeFile(join(project, '.secrets', 'index.html'), '<p>hidden</p>');
    await writeFile(join(project, '.secrets', 'settings.json'), '{"k":1}');
    await symlink(
      join(project, '.secrets', 'index.html'),
      join(site, 'hidden.html'),
    );
    // A folder link whose target is hidden: judged by the page's realpath.
    await symlink(join(project, '.secrets'), join(project, 'docs'));
    for (const page of [
      join(site, 'hidden.html'),
      join(project, '.secrets', 'index.html'),
      join(project, 'docs', 'index.html'),
    ])
      await expect(servers.serve('studio', page, roots())).rejects.toThrow(
        'Cannot serve a hidden folder.',
      );
    expect(servers.size).toBe(0);
    // A page in an ordinary subfolder still starts one.
    await writeFile(join(site, 'assets', 'about.html'), '<p>about</p>');
    const about = await servers.serve(
      'studio',
      join(site, 'assets', 'about.html'),
      roots(),
    );
    expect((await send(about, about.path)).status).toBe(200);
  });

  it("gives each server's port to its own session only, and closes with its owner or when idle", async () => {
    const studio = await servers.serve(
      'studio',
      join(site, 'index.html'),
      roots(),
    );
    expect(servers.ownsPort('studio', studio.port)).toBe(true);
    expect(servers.ownsPort('office', studio.port)).toBe(false);
    expect(servers.isServerPort(studio.port)).toBe(true);
    servers.closeFor('studio');
    expect(servers.isServerPort(studio.port)).toBe(false);
    await expect(send(studio, studio.path)).rejects.toThrow();

    const idle = new HtmlFileServers({
      now: Date.now,
      maxBytes: 1024,
      idleMs: 50,
    });
    const page = await idle.serve('studio', join(site, 'index.html'), roots());
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(idle.size).toBe(0);
    await expect(send(page, page.path)).rejects.toThrow();
  });

  it('decodes a request path once and keeps only plain segments', () => {
    expect(servedRelativePath('/t/a/b.css?x=1', 't')).toBe('a/b.css');
    expect(servedRelativePath('/t/my%20page.html', 't')).toBe('my page.html');
    expect(servedRelativePath('/t/%E0%A4%A', 't')).toBeNull();
    expect(servedRelativePath('/t/a//b.css', 't')).toBeNull();
    expect(servedRelativePath('/t/./a.css', 't')).toBeNull();
  });

  it('applies the dotfile and type rules to a resolved path with either separator', () => {
    expect(servedType('assets/app.css')).toBe('text/css; charset=utf-8');
    expect(servedType('assets\\app.css')).toBe('text/css; charset=utf-8');
    // A Windows host resolves links to backslash paths.
    expect(servedType('sub\\.secrets\\x.json')).toBeUndefined();
    expect(servedType('sub/.secrets/x.json')).toBeUndefined();
    expect(servedType('.env')).toBeUndefined();
  });
});
