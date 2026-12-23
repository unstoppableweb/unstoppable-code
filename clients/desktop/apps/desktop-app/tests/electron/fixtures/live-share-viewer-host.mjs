/**
 * Installs a fake owner's computer behind the viewer's `live-share:viewer`
 * channel in Electron main (CAN-10565 captures and golden): one share from
 * "Aaron", connected, serving `layout`, with a chat, a few files and an HTML
 * report. `sendLayout(layout)` sends a layout frame; `follows` records what
 * the viewer said about following. `media` maps a relative path to base64
 * bytes the view's media URL serves in ranges, as the real media source
 * does over the owner's range reads. `row` adds fields to the share's
 * "Shared with you" row, such as `unread` (CAN-10740), or `kind`, `title` and
 * `entryName` for a Cowork entry's share (CAN-10742). `roots` replaces the
 * share's one content root. `sendRow(fields)` pushes the row with `row` and
 * then `fields` on top, so a push that clears a `row` field must say so, as
 * in `sendRow({ unread: false })`.
 */
export async function installFakeViewerHost(electronApp, options = {}) {
  await electronApp.evaluate(
    ({ BrowserWindow, ipcMain, protocol }, options) => {
      const grantId = '22222222-2222-4222-8222-222222222222';
      const send = (event) => {
        for (const window of BrowserWindow.getAllWindows())
          window.webContents.send('live-share:event', event);
      };
      const now = '2026-12-18T10:00:00.000Z';
      const files = options.files ?? {
        'src/retry.ts':
          'export function retryDelay(attempt: number): number {\n  return Math.min(30_000, 500 * 2 ** attempt);\n}\n',
        'notes.md':
          '# Retry notes\n\nBack off exponentially, capped at 30 s.\n',
        'README.md': '# Billing\n\nRetries back off.\n',
        'report.html':
          '<h1>Load test report</h1><p>p95 latency: 182 ms</p><ul><li>Retries: 14</li><li>Errors: 0</li></ul>',
      };
      const read = (relativePath) => {
        const content = files[relativePath];
        if (content === undefined) return null;
        const html = relativePath.endsWith('.html');
        return {
          fileRootId: 'project',
          relativePath,
          name: relativePath.split('/').pop(),
          contentKind: html ? 'html' : 'text',
          encoding: 'utf8',
          content,
          sizeBytes: content.length,
          returnedBytes: content.length,
          truncated: false,
          modifiedAt: now,
          version: '1',
        };
      };
      const state = { follows: [], layouts: [], mediaRanges: [] };
      const media = new Map(
        Object.entries(options.media ?? {}).map(([path, base64]) => [
          path,
          Buffer.from(base64, 'base64'),
        ]),
      );
      const mediaTypes = {
        mp4: 'video/mp4',
        webm: 'video/webm',
        pdf: 'application/pdf',
      };
      if (media.size > 0) {
        protocol.unhandle('canopy-live-share-media');
        protocol.handle('canopy-live-share-media', (request) => {
          const path = decodeURIComponent(
            new URL(request.url).pathname.slice(1),
          );
          const bytes = media.get(path);
          if (!bytes) return new Response(null, { status: 404 });
          const type =
            mediaTypes[path.split('.').pop()] ?? 'application/octet-stream';
          const range = /^bytes=(\d*)-(\d*)$/.exec(
            request.headers.get('range') ?? '',
          );
          const start = range && range[1] !== '' ? Number(range[1]) : 0;
          const end =
            range && range[2] !== ''
              ? Math.min(Number(range[2]), bytes.length - 1)
              : bytes.length - 1;
          state.mediaRanges.push(`${start}-${end}`);
          return new Response(bytes.subarray(start, end + 1), {
            status: range ? 206 : 200,
            headers: {
              'Content-Type': type,
              'Content-Length': String(end - start + 1),
              'Accept-Ranges': 'bytes',
              'Access-Control-Allow-Origin': '*',
              ...(range && {
                'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
              }),
            },
          });
        });
      }
      globalThis.__canopyLiveShareTest = {
        state,
        // The share's row as main's viewer service pushes it, with `fields`.
        sendRow: (fields) =>
          send({
            type: 'sharedWithMe',
            shares: [
              {
                grantId,
                shareId: '11111111-1111-4111-8111-111111111111',
                kind: 'worktree',
                title: 'Fix retry backoff',
                ownerName: 'Aaron',
                ownerImage: null,
                entryName: 'tarsier',
                sharedAt: now,
                ownerOnline: true,
                ...options.row,
                ...fields,
              },
            ],
          }),
        sendLayout: (layout) => {
          state.layouts.push(layout);
          send({
            type: 'frame',
            grantId,
            subscriptionId: 'layout',
            frame: { kind: 'item', item: { layout } },
          });
        },
      };
      const text = (id, role, value, timestamp) => ({
        id,
        role,
        blocks: [{ type: 'text', text: value }],
        timestamp,
      });
      ipcMain.removeHandler('live-share:viewer');
      ipcMain.handle('live-share:viewer', (_event, request) => {
        switch (request?.type) {
          case 'list':
            return {
              ok: true,
              value: [
                {
                  grantId,
                  shareId: '11111111-1111-4111-8111-111111111111',
                  kind: 'worktree',
                  title: 'Fix retry backoff',
                  ownerName: 'Aaron',
                  ownerImage: null,
                  entryName: 'tarsier',
                  sharedAt: now,
                  ownerOnline: true,
                  ...options.row,
                },
              ],
            };
          case 'open':
            setTimeout(
              () =>
                send({
                  type: 'status',
                  grantId,
                  status: 'connected',
                  title: options.row?.title ?? 'Fix retry backoff',
                  viewing: 1,
                  serves: options.serves ?? ['layout'],
                }),
              50,
            );
            return { ok: true, value: null };
          case 'follow':
            state.follows.push(request.following);
            return { ok: true, value: null };
          case 'mediaOpen':
            return media.has(request.relativePath)
              ? {
                  ok: true,
                  value: {
                    url: `canopy-live-share-media://media/${encodeURIComponent(request.relativePath)}`,
                  },
                }
              : { ok: false, reason: 'failed', message: 'Not served.' };
          case 'mediaClose':
            return { ok: true, value: null };
          case 'subscribe':
            if (request.subscriptionId === 'layout' && state.layouts.length > 0)
              setTimeout(
                () =>
                  send({
                    type: 'frame',
                    grantId,
                    subscriptionId: 'layout',
                    frame: {
                      kind: 'item',
                      item: { layout: state.layouts[state.layouts.length - 1] },
                    },
                  }),
                20,
              );
            return { ok: true, value: null };
          case 'unsubscribe':
          case 'close':
            return { ok: true, value: null };
          case 'call':
            switch (request.operation) {
              case 'core.liveShareTranscript.chats.list':
                return {
                  ok: true,
                  value: {
                    chats: [
                      {
                        chatId: 'chat-1',
                        title: 'Fix retry backoff',
                        state: 'idle',
                        createdAt: now,
                      },
                    ],
                    approvals: [],
                  },
                };
              case 'core.liveShareTranscript.page':
                return {
                  ok: true,
                  value: {
                    messages: [
                      text(
                        'm1',
                        'user',
                        'Make retries back off exponentially, capped at 30 seconds.',
                        1,
                      ),
                      text(
                        'm2',
                        'assistant',
                        'Done. `retryDelay` now doubles from 500 ms and stops at 30 s. I added notes in notes.md.',
                        2,
                      ),
                    ],
                    totalMessages: 2,
                    transcriptRevision: 2,
                  },
                };
              case 'core.liveShareComment.viewer.list':
                return { ok: true, value: { comments: [] } };
              case 'core.liveShareHost.files.roots':
                return {
                  ok: true,
                  value: {
                    roots: options.roots ?? [
                      {
                        fileRootId: 'project',
                        name: 'tarsier',
                        kind: 'git-repo',
                      },
                    ],
                  },
                };
              case 'core.liveShareHost.files.directory':
                return {
                  ok: true,
                  value: {
                    entries: [...Object.keys(files), ...media.keys()]
                      .filter((path) => !path.includes('/'))
                      .map((path) => ({
                        name: path,
                        relativePath: path,
                        kind: 'file',
                        isIgnored: false,
                        isSymlink: false,
                        hasChildren: false,
                      }))
                      .concat([
                        {
                          name: 'src',
                          relativePath: 'src',
                          kind: 'directory',
                          isIgnored: false,
                          isSymlink: false,
                          hasChildren: true,
                        },
                      ]),
                    withheld: {},
                  },
                };
              case 'core.liveShareHost.files.read': {
                const result = read(request.params?.relativePath);
                return result
                  ? { ok: true, value: result }
                  : {
                      ok: false,
                      reason: 'failed',
                      message: 'That item is no longer there.',
                    };
              }
              default:
                return { ok: false, reason: 'failed', message: 'Not served.' };
            }
          default:
            return {
              ok: false,
              reason: 'unavailable',
              message: 'Not available.',
            };
        }
      });
      send({
        type: 'sharedWithMe',
        shares: [
          {
            grantId,
            shareId: '11111111-1111-4111-8111-111111111111',
            kind: 'worktree',
            title: 'Fix retry backoff',
            ownerName: 'Aaron',
            ownerImage: null,
            entryName: 'tarsier',
            sharedAt: now,
            ownerOnline: true,
            ...options.row,
          },
        ],
      });
    },
    options,
  );
}

export const LIVE_SHARE_TEST_GRANT = '22222222-2222-4222-8222-222222222222';
