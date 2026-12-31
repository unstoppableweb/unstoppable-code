// CAN-9913 — Electron golden coverage for ten desktop route families already
// switched to core-daemon on darwin, linux, and win32 under the zero-fallback
// default (runs in the Electron `parallel` lane with no platform skips).
//
// SCOPE. Drives ten desktop domains whose production route selections are
// enabled on `darwin`, `linux`, and `win32` (`win32: true`) and previously had
// no Electron golden coverage:
//   1. `files`, `file_mutations`, and `filesystem_watch` (`worker.filesystem.*`)
//   2. `collection_store` (`core.catalog.collection.*`)
//   3. `agent_definitions` (`core.agentDefinitions.*`)
//   4. `terminal_settings` (`core.terminal.settings.*`)
//   5. `panel_layout` (`core.panelLayout.*`)
//   6. `workspace_repo_rules` (`core.workspace.repoRules.*`)
//   7. `bots` (`core.bots.{create, update, delete, settings.get, settings.save}`)
//   8. `memory_explorer` & `memory_sync` (`core.memory.document.*`, `core.memory.sync.state.get`)
//   9. `script_definition_writes` & `script_definition_reads` (`core.script.definition.{upsert, list, delete}`)
//  10. `hook_config` (`core.hookConfig.{save, delete}`)
//
// VERIFICATION SIGNALS.
//   - Every launch runs under `launchCanopyApp`'s zero-fallback default with no
//     `intentionalDaemonFault` exemption.
//   - Installs a passive IPC-socket wire observer in Electron main on both
//     launches (decoding Canopy's 4-byte length-prefixed JSON-RPC frames) to
//     prove every exercised operation across all ten domains — including every
//     proven-owner-only route — is transmitted to the live daemon and returns a
//     daemon JSON-RPC result (or expected daemon `conflict` error), and that
//     `worker.filesystem.watch` delivers a real non-overflow filesystem change
//     item from the daemon rather than only the initial synthetic rescan.
//   - Connects directly to the live daemon at `<userDataDir>/runtime/core.json`
//     to verify public operations and `worker.filesystem.watch` are advertised
//     and proven-owner-only operations are NOT leaked to an ordinary peer.
//   - Reads Electron main's `__CANOPY_WORK_COUNTERS__` and
//     `__CANOPY_FILES_MAIN_EVIDENCE__` to prove every Files read and mutation
//     (`roots`, `directory`, `file`, `create-directory`, `create-file`, `save`,
//     `copy`, `move`, `delete`) and `scriptDefinitions.{upsert,list,delete}`
//     incremented `.daemon.served > 0` with `.direct === 0`,
//     `.daemon.not_capable === 0`, and zero `daemon.fallback.*` / `daemon.bypassed`
//     counters across the whole snapshot.
//   - Reads `window.api.backgroundService.getStatus()` on both launches to
//     verify `state === 'ok'` with no unreachable reason or fallback latch.
//   - Relaunches Electron against the same data root to verify durable
//     persistence across restart and delete/cleanup outcomes.

import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { require as tsRequire } from 'tsx/cjs/api';
import {
  cleanupDemoWorkspaces,
  seedDemoWorkspaces,
} from './demoWorkspaces.mjs';
import {
  closeCanopy,
  daemonFallbackCounters,
  launchCanopyApp,
} from './launchCanopy.mjs';
import { seededWorktreeIdentity } from './seededWorktreeIdentity.mjs';

/**
 * The E2E override snapshot hides Bots by default; turn it on so the Bots
 * daemon routes (`core.bots.*`) run their live create/edit/settings/delete
 * flows instead of refusing with `experiment_off`.
 */
const BOTS_ON_ENV = {
  // Even a signed-out delete checks for a share before archiving the Bot.
  // E2E daemons only serve that check with the Cloud account fixture enabled.
  CANOPY_E2E_DAEMON_CLOUD_ACCOUNT: '1',
  CANOPY_E2E_CLIENT_FEATURE_FLAGS: JSON.stringify({
    'canopy-desktop-labs-bots': 'on',
  }),
};

const SAMPLE_PANEL_LAYOUT = {
  version: 1,
  grid: {
    orientation: 1,
    width: 1200,
    height: 800,
    root: {
      type: 'leaf',
      groupId: 'g-daemon-golden',
      panels: [{ panelId: 'p-daemon-golden', kind: 'chat' }],
      activePanelId: 'p-daemon-golden',
      size: 1200,
    },
  },
  activeGroupId: 'g-daemon-golden',
  mostRecentActiveGroupIds: ['g-daemon-golden'],
};

const SEEDED_REPO_RULE_CONTENT = [
  '---',
  'description: Daemon golden repo rule',
  'alwaysApply: true',
  '---',
  '',
  'Always verify daemon routes under zero-fallback defaults.',
  '',
].join('\n');

const SEEDED_MEMORY_TOPIC = [
  '# Daemon Golden Topic',
  '',
  '- Initial fact seeded before launch',
  '',
].join('\n');

const PUBLIC_DAEMON_OPERATIONS = [
  'worker.filesystem.roots.list',
  'worker.filesystem.directory.list',
  'worker.filesystem.file.read',
  'worker.filesystem.directory.create',
  'worker.filesystem.file.write',
  'worker.filesystem.entry.copy',
  'worker.filesystem.entry.move',
  'worker.filesystem.entry.delete',
  'core.terminal.settings.get',
  'core.workspace.repoRules.presence',
  'core.workspace.repoRules.scan',
  'core.workspace.repoRules.preview',
  'core.workspace.repoRules.apply',
  'core.workspace.repoRules.status',
  'core.workspace.repoRules.check',
  'core.script.definition.list',
  'core.script.definition.upsert',
  'core.script.definition.delete',
];

// Proven-desktop-owner operations must NOT be advertised to an unprivileged
// ordinary client; Electron main connects as the proven owner that spawned the
// daemon. Verifying these stay hidden from an ordinary peer while the main-side
// IPC wire observer proves each one succeeds over Electron's live daemon socket
// checks both the security boundary and real daemon execution.
const OWNER_ONLY_DAEMON_OPERATIONS = [
  'core.catalog.collection.index.get',
  'core.catalog.collection.get',
  'core.catalog.collection.save',
  'core.catalog.collection.delete',
  'core.agentDefinitions.list',
  'core.agentDefinitions.get',
  'core.agentDefinitions.save',
  'core.agentDefinitions.delete',
  'core.terminal.settings.update',
  'core.panelLayout.default.get',
  'core.panelLayout.default.save',
  'core.panelLayout.mode.get',
  'core.panelLayout.mode.initialize',
  'core.panelLayout.mode.save',
  'core.panelLayout.worktree.get',
  'core.panelLayout.worktree.save',
  'core.panelLayout.worktree.delete',
  'core.bots.create',
  'core.bots.update',
  'core.bots.delete',
  'core.bots.settings.get',
  'core.bots.settings.save',
  'core.memory.sync.state.get',
  'core.memory.document.list',
  'core.memory.document.read',
  'core.memory.document.write',
  'core.memory.document.delete',
  'core.hookConfig.save',
  'core.hookConfig.delete',
];

const REQUIRED_DAEMON_STREAMS = ['worker.filesystem.watch'];

const LAUNCH1_DAEMON_WIRE_OPERATIONS = [
  'worker.filesystem.roots.list',
  'worker.filesystem.directory.list',
  'worker.filesystem.file.read',
  'worker.filesystem.directory.create',
  'worker.filesystem.file.write',
  'worker.filesystem.entry.copy',
  'worker.filesystem.entry.move',
  'worker.filesystem.entry.delete',
  'worker.filesystem.watch',
  'core.catalog.collection.save',
  'core.catalog.collection.get',
  'core.catalog.collection.index.get',
  'core.agentDefinitions.save',
  'core.agentDefinitions.get',
  'core.agentDefinitions.list',
  'core.terminal.settings.get',
  'core.terminal.settings.update',
  'core.panelLayout.default.save',
  'core.panelLayout.default.get',
  'core.panelLayout.mode.initialize',
  'core.panelLayout.mode.get',
  'core.panelLayout.mode.save',
  'core.panelLayout.worktree.save',
  'core.panelLayout.worktree.get',
  'core.workspace.repoRules.presence',
  'core.workspace.repoRules.scan',
  'core.workspace.repoRules.preview',
  'core.workspace.repoRules.apply',
  'core.workspace.repoRules.status',
  'core.workspace.repoRules.check',
  'core.bots.create',
  'core.bots.update',
  'core.bots.settings.save',
  'core.bots.settings.get',
  'core.memory.sync.state.get',
  'core.memory.document.list',
  'core.memory.document.read',
  'core.memory.document.write',
  'core.script.definition.upsert',
  'core.hookConfig.save',
];

const LAUNCH2_DAEMON_WIRE_OPERATIONS = [
  'worker.filesystem.file.read',
  'core.catalog.collection.get',
  'core.catalog.collection.delete',
  'core.agentDefinitions.get',
  'core.agentDefinitions.delete',
  'core.terminal.settings.get',
  'core.panelLayout.default.get',
  'core.panelLayout.mode.get',
  'core.panelLayout.worktree.get',
  'core.panelLayout.worktree.delete',
  'core.memory.sync.state.get',
  'core.memory.document.read',
  'core.memory.document.delete',
  'core.memory.document.list',
  'core.workspace.repoRules.status',
  'core.bots.settings.get',
  'core.bots.delete',
  'core.script.definition.list',
  'core.script.definition.delete',
  'core.hookConfig.delete',
];

function readDaemonDescriptor(userDataDir) {
  const descriptorPath = path.join(userDataDir, 'runtime', 'core.json');
  if (!existsSync(descriptorPath)) return null;
  return JSON.parse(readFileSync(descriptorPath, 'utf8'));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists even when signaling is restricted.
    return error?.code === 'EPERM';
  }
}

/**
 * Connects directly to the live running daemon at `<userDataDir>/runtime/core.json`
 * and verifies it advertises every operation and stream exercised by this golden.
 * Workspace TS modules load lazily via `tsx/cjs/api` so Playwright lane
 * collection stays free of ESM/CJS protocol graph duplication (CAN-6351).
 */
async function assertLiveDaemonAdvertisesOperations(userDataDir) {
  const { connectCanopyClient, parseCanopyRuntimeDescriptor } = tsRequire(
    '@canopy/core-client/node',
    import.meta.url,
  );
  const runtime = tsRequire('@canopy/core-runtime', import.meta.url);
  const root = realpathSync(userDataDir);
  const rawDescriptor = JSON.parse(
    readFileSync(path.join(root, 'runtime', 'core.json'), 'utf8'),
  );
  const descriptor = parseCanopyRuntimeDescriptor(rawDescriptor);
  if (!descriptor) throw new Error('Daemon has no valid public descriptor.');
  const client = await connectCanopyClient({
    endpoint: {
      ...descriptor.endpoint,
      auth: {
        secret: readFileSync(descriptor.tokenRef, 'utf8'),
        dataRootHash: createHash('sha256').update(root).digest('hex'),
      },
    },
    timeoutMs: 15_000,
    clientName: 'daemon-routed-domains-golden',
    clientVersion: '1',
    definitions: {
      queries: runtime.CANOPY_RUNTIME_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
  });
  try {
    const missingPublicOperations = PUBLIC_DAEMON_OPERATIONS.filter(
      (op) => !client.manifest.has('operations', op),
    );
    const leakedOwnerOperations = OWNER_ONLY_DAEMON_OPERATIONS.filter((op) =>
      client.manifest.has('operations', op),
    );
    const missingStreams = REQUIRED_DAEMON_STREAMS.filter(
      (stream) => !client.manifest.has('streams', stream),
    );
    expect(missingPublicOperations).toEqual([]);
    expect(leakedOwnerOperations).toEqual([]);
    expect(missingStreams).toEqual([]);
  } finally {
    await client.close();
  }
}

async function readFilesEvidenceSnapshot(electronApp) {
  return electronApp.evaluate(
    () => globalThis.__CANOPY_FILES_MAIN_EVIDENCE__?.snapshot() ?? null,
  );
}

async function readWorkCountersSnapshot(electronApp) {
  return electronApp.evaluate(
    () => globalThis.__CANOPY_WORK_COUNTERS__?.snapshot() ?? null,
  );
}

/**
 * Installs a passive IPC-socket wire observer inside Electron main that decodes
 * Canopy's 4-byte length-prefixed JSON-RPC frames (`packages/core-transport/src/codec.ts`)
 * on Unix-domain / Windows named-pipe sockets (`remoteAddress === undefined`),
 * correlating every outgoing JSON-RPC request with its incoming daemon response
 * and capturing `worker.filesystem.watch.item` stream notifications.
 *
 * Test-only observation: forwards every write untouched and removes all
 * listeners / restores `net.Socket.prototype.write` on uninstall.
 */
async function installDaemonWireObserver(electronApp) {
  await electronApp.evaluate(() => {
    const net = process.getBuiltinModule('node:net');
    const KEY = '__CANOPY_GOLDEN_DAEMON_WIRE_OBSERVER__';
    globalThis[KEY]?.uninstall?.();

    const MAX_FRAME_BYTES = 16 * 1024 * 1024;
    const sent = Object.create(null);
    const succeeded = Object.create(null);
    const errors = Object.create(null);
    const watchSubscriptionIds = new Set();
    const watchItems = [];
    const socketState = new WeakMap();
    const attached = [];

    function createFrameDecoder(onMessage) {
      let buffer = Buffer.alloc(0);
      let messageParts = null;
      let nonCanopy = false;
      return {
        feed(chunk) {
          if (nonCanopy || !chunk || chunk.length === 0) return;
          buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
          while (buffer.length >= 4) {
            const length = buffer.readUInt32BE(0);
            if (length === 0 || length > MAX_FRAME_BYTES) {
              nonCanopy = true;
              buffer = Buffer.alloc(0);
              return;
            }
            if (buffer.length < 4 + length) return;
            const body = buffer.subarray(4, 4 + length);
            buffer = buffer.subarray(4 + length);
            const tag = body[0];
            if (tag === 0x7b) {
              try {
                onMessage(JSON.parse(body.toString('utf8')));
              } catch {
                // Ignore malformed test-unrelated frames.
              }
            } else if (tag === 0x01 && body.length >= 2) {
              const flags = body[1];
              messageParts ??= [];
              messageParts.push(Buffer.from(body.subarray(2)));
              if ((flags & 0x01) !== 0) {
                const combined = Buffer.concat(messageParts);
                messageParts = null;
                try {
                  onMessage(JSON.parse(combined.toString('utf8')));
                } catch {
                  // Ignore malformed test-unrelated frames.
                }
              }
            } else if (tag === 0x00) {
              // Binary channel data frame: skip cleanly.
            } else {
              nonCanopy = true;
              buffer = Buffer.alloc(0);
              return;
            }
          }
        },
      };
    }

    function toBuffer(chunk, encoding) {
      if (Buffer.isBuffer(chunk)) return chunk;
      if (typeof chunk === 'string') {
        return Buffer.from(
          chunk,
          typeof encoding === 'string' ? encoding : 'utf8',
        );
      }
      if (ArrayBuffer.isView(chunk)) {
        return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      }
      return null;
    }

    function ensureSocket(socket) {
      let entry = socketState.get(socket);
      if (entry) return entry;
      const pending = new Map();
      const inDecoder = createFrameDecoder((msg) => {
        if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
        if (
          msg.id !== undefined &&
          msg.id !== null &&
          typeof msg.method !== 'string'
        ) {
          const key = String(msg.id);
          const method = pending.get(key);
          if (!method) return;
          pending.delete(key);
          if ('result' in msg) {
            succeeded[method] = (succeeded[method] ?? 0) + 1;
            if (
              method === 'worker.filesystem.watch' &&
              msg.result &&
              typeof msg.result.subscriptionId === 'string'
            ) {
              watchSubscriptionIds.add(msg.result.subscriptionId);
            }
          } else if ('error' in msg) {
            errors[method] ??= [];
            errors[method].push({
              code: msg.error?.data?.code ?? null,
              kind: msg.error?.data?.kind ?? null,
              message: msg.error?.message ?? '',
            });
          }
          return;
        }
        if (
          msg.method === 'worker.filesystem.watch.item' &&
          msg.params &&
          typeof msg.params === 'object' &&
          msg.params.item &&
          typeof msg.params.item === 'object'
        ) {
          watchItems.push({
            subscriptionId:
              typeof msg.params.subscriptionId === 'string'
                ? msg.params.subscriptionId
                : null,
            kind:
              typeof msg.params.item.kind === 'string'
                ? msg.params.item.kind
                : null,
            relativePath:
              typeof msg.params.item.relativePath === 'string'
                ? msg.params.item.relativePath
                : '',
            eventCount:
              typeof msg.params.item.eventCount === 'number'
                ? msg.params.item.eventCount
                : 1,
          });
        }
      });
      const outDecoder = createFrameDecoder((msg) => {
        if (
          !msg ||
          typeof msg !== 'object' ||
          msg.jsonrpc !== '2.0' ||
          typeof msg.method !== 'string'
        ) {
          return;
        }
        sent[msg.method] = (sent[msg.method] ?? 0) + 1;
        if (msg.id !== undefined && msg.id !== null) {
          pending.set(String(msg.id), msg.method);
        }
      });
      const onData = (data) => {
        try {
          const buf = toBuffer(data, 'utf8');
          if (buf) inDecoder.feed(buf);
        } catch {
          // Observer never interferes with transport delivery.
        }
      };
      socket.on('data', onData);
      entry = { outDecoder, onData };
      socketState.set(socket, entry);
      attached.push({ socket, onData });
      return entry;
    }

    const originalWrite = net.Socket.prototype.write;
    const wrappedDaemonWireWrite = function wrappedDaemonWireWrite(
      chunk,
      encoding,
    ) {
      try {
        // IPC sockets (Unix domain sockets & Windows named pipes) have no IP
        // remoteAddress; ignore TCP/HTTP sockets completely.
        if (this && this.remoteAddress === undefined) {
          const buf = toBuffer(chunk, encoding);
          if (buf) ensureSocket(this).outDecoder.feed(buf);
        }
      } catch {
        // Observer never interferes with transport writes.
      }
      return originalWrite.apply(this, arguments);
    };
    net.Socket.prototype.write = wrappedDaemonWireWrite;

    globalThis[KEY] = {
      snapshot() {
        return {
          sent: { ...sent },
          succeeded: { ...succeeded },
          errors: Object.fromEntries(
            Object.entries(errors).map(([k, list]) => [k, [...list]]),
          ),
          watchSubscriptionIds: [...watchSubscriptionIds],
          watchItems: [...watchItems],
        };
      },
      uninstall() {
        if (net.Socket.prototype.write === wrappedDaemonWireWrite) {
          net.Socket.prototype.write = originalWrite;
        }
        for (const { socket, onData } of attached) {
          try {
            socket.off('data', onData);
          } catch {
            // Ignore already-closed sockets during teardown.
          }
        }
        attached.length = 0;
        delete globalThis[KEY];
      },
    };
  });
}

async function readDaemonWireSnapshot(electronApp) {
  return electronApp.evaluate(
    () => globalThis.__CANOPY_GOLDEN_DAEMON_WIRE_OBSERVER__?.snapshot() ?? null,
  );
}

async function uninstallDaemonWireObserver(electronApp) {
  await electronApp.evaluate(() => {
    globalThis.__CANOPY_GOLDEN_DAEMON_WIRE_OBSERVER__?.uninstall?.();
  });
}

test.describe('daemon-routed desktop domains under zero-fallback default (CAN-9913)', () => {
  test.setTimeout(180_000);

  let launched = null;
  let launchFailed = false;
  let launchInFlight = false;
  let seeded = null;
  let owner = null;
  let workspace = null;
  let worktreeId = null;

  async function launchTracked(options) {
    launchInFlight = true;
    try {
      const result = await launchCanopyApp(options);
      launchInFlight = false;
      return result;
    } catch (error) {
      launchFailed = true;
      launchInFlight = false;
      throw error;
    }
  }

  test.beforeEach(() => {
    launchFailed = false;
    launchInFlight = false;
    // Keep the root short so Unix daemon sockets stay under 103 B (macOS) and
    // 107 B (Linux); Windows uses named pipes.
    owner = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'drd-')));
    const userDataDir = path.join(owner, 'data');
    seeded = seedDemoWorkspaces({ userDataDir });
    workspace = seeded.workspaces.find(
      (entry) => entry.type === 'single-repo' && entry.worktreePath,
    );
    if (!workspace) throw new Error('No single-repo demo workspace seeded.');
    ({ id: worktreeId } = seededWorktreeIdentity(
      userDataDir,
      workspace.id,
      path.basename(workspace.worktreePath),
    ));

    // Seed a Cursor rule file in both the source repo (checked by
    // editorSetup.presence) and the worktree (checked by repoRules.scan).
    const workspaceManifest = JSON.parse(
      readFileSync(
        path.join(userDataDir, 'workspaces', workspace.id, 'workspace.json'),
        'utf8',
      ),
    );
    for (const rootDir of [
      workspace.worktreePath,
      workspaceManifest.repoPath,
    ].filter(Boolean)) {
      const rulesDir = path.join(rootDir, '.cursor', 'rules');
      mkdirSync(rulesDir, { recursive: true });
      writeFileSync(
        path.join(rulesDir, 'daemon-golden.mdc'),
        SEEDED_REPO_RULE_CONTENT,
        'utf8',
      );
    }
  });

  test.afterEach(async ({}, testInfo) => {
    const failed = testInfo.status !== testInfo.expectedStatus;
    let closeError = null;
    if (launched) {
      try {
        await closeCanopy(launched.electronApp, launched.userDataDir, {
          keepUserData: true,
        });
      } catch (error) {
        closeError = error;
      } finally {
        launched = null;
      }
    }
    const launchUnsafeToClean = launchFailed || launchInFlight;
    try {
      if (owner && (failed || closeError !== null || launchUnsafeToClean)) {
        cpSync(owner, testInfo.outputPath('data-root'), {
          recursive: true,
          filter: (from) => {
            if (from.includes(`${path.sep}worktrees${path.sep}`)) return false;
            if (from.endsWith('.token')) return false;
            const entry = lstatSync(from);
            return !entry.isSocket() && !entry.isFIFO();
          },
        });
      }
    } catch (error) {
      console.warn('Could not keep the failed run’s data root.', error);
    } finally {
      // Only remove demo fixtures and the temp owner root when both launch and
      // closeCanopy completed cleanly (and no launch is still pending at the
      // test deadline) so a surviving process never loses files in use and
      // cleanup failures never mask closeError.
      if (closeError === null && !launchUnsafeToClean) {
        try {
          cleanupDemoWorkspaces(seeded);
        } catch (error) {
          console.warn('Could not clean up demo workspaces.', error);
        }
        if (owner) {
          rmSync(owner, { recursive: true, force: true });
        }
      }
      seeded = null;
      owner = null;
    }
    if (closeError !== null && !failed) {
      throw closeError;
    }
  });

  test('serves switched daemon routes without fallback and persists across restart', async () => {
    const userDataDir = path.join(owner, 'data');

    // ---- Launch 1: exercise writes and reads across all 10 domains --------
    launched = await launchTracked({ userDataDir, env: BOTS_ON_ENV });
    const { electronApp, window } = launched;
    await installDaemonWireObserver(electronApp);

    // 1. Files reads, mutations, and live filesystem watch (worker.filesystem.*)
    const rootsResult = await window.evaluate(
      (req) => window.api.getFileTreeRoots(req),
      { projectId: workspace.id, worktreeId },
    );
    expect(rootsResult.roots.length).toBeGreaterThan(0);
    const primaryRoot = rootsResult.roots[0];
    const repoId = primaryRoot.repoId;
    const targetFileAbsPath = path.join(
      primaryRoot.absolutePath,
      'daemon-golden-dir',
      'alpha.txt',
    );

    // Attach the watch stream, wait for Electron main's initial debounced
    // synthetic rescan on subscription acceptance to drain completely, and
    // snapshot the baseline count BEFORE issuing mutations so the startup
    // rescan can never satisfy our post-mutation renderer assertion.
    await window.evaluate(
      async ({ projectId, wtId }) => {
        const events = [];
        const stop = window.api.onFileTreeChanged((event) => {
          if (event.projectId === projectId && event.worktreeId === wtId) {
            events.push(event);
          }
        });
        globalThis.__daemonGoldenWatch = { events, stop };
        await window.api.startFileTreeWatch({ projectId, worktreeId: wtId });
      },
      { projectId: workspace.id, wtId: worktreeId },
    );
    await expect
      .poll(
        () =>
          window.evaluate(() => globalThis.__daemonGoldenWatch.events.length),
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);
    // Drain past FILE_TREE_CHANGE_DEBOUNCE_MS (120 ms) before snapshotting.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const watchBaselineCount = await window.evaluate(
      () => globalThis.__daemonGoldenWatch.events.length,
    );

    await window.evaluate((req) => window.api.mutateFileTree(req), {
      projectId: workspace.id,
      worktreeId,
      operation: 'create-directory',
      target: { repoId, relativePath: 'daemon-golden-dir' },
    });
    await window.evaluate((req) => window.api.mutateFileTree(req), {
      projectId: workspace.id,
      worktreeId,
      operation: 'create-file',
      target: { repoId, relativePath: 'daemon-golden-dir/alpha.txt' },
    });
    const saveFileRes = await window.evaluate(
      (req) => window.api.saveFileContent(req),
      {
        projectId: workspace.id,
        worktreeId,
        absolutePath: targetFileAbsPath,
        content: 'served-by-core-daemon-v1\n',
      },
    );
    expect(saveFileRes.filename).toBe('alpha.txt');

    const readFileRes = await window.evaluate(
      (req) => window.api.readFileContent(req),
      {
        absolutePath: targetFileAbsPath,
        workspaceTarget: { projectId: workspace.id, worktreeId },
        repoId,
      },
    );
    expect(readFileRes.content).toBe('served-by-core-daemon-v1\n');

    const dirRes = await window.evaluate(
      (req) => window.api.getFileTreeDirectory(req),
      {
        projectId: workspace.id,
        worktreeId,
        repoId,
        relativeDir: 'daemon-golden-dir',
      },
    );
    expect(dirRes.entries.map((entry) => entry.name)).toContain('alpha.txt');

    await window.evaluate((req) => window.api.mutateFileTree(req), {
      projectId: workspace.id,
      worktreeId,
      operation: 'copy',
      source: { repoId, relativePath: 'daemon-golden-dir/alpha.txt' },
      target: { repoId, relativePath: 'daemon-golden-dir/beta.txt' },
    });
    await window.evaluate((req) => window.api.mutateFileTree(req), {
      projectId: workspace.id,
      worktreeId,
      operation: 'move',
      source: { repoId, relativePath: 'daemon-golden-dir/beta.txt' },
      target: { repoId, relativePath: 'daemon-golden-dir/gamma.txt' },
    });
    await window.evaluate((req) => window.api.mutateFileTree(req), {
      projectId: workspace.id,
      worktreeId,
      operation: 'delete',
      target: { repoId, relativePath: 'daemon-golden-dir/gamma.txt' },
    });

    // Wait for BOTH a real non-overflow daemon watch item referencing our
    // mutated subtree (proving native watcher delivery rather than only the
    // synthetic `overflow` rescan emitted on subscription acceptance) AND a
    // post-baseline renderer `onFileTreeChanged` delivery. If native watcher
    // attachment lagged slightly behind subscription acceptance under CI load,
    // re-save alpha.txt with identical content at most once per second while
    // polling so a healthy build never flakes on attach timing.
    let lastProbeAt = Date.now();
    await expect
      .poll(
        async () => {
          const [wire, rendererChanges] = await Promise.all([
            readDaemonWireSnapshot(electronApp),
            window.evaluate(
              (baseline) =>
                globalThis.__daemonGoldenWatch.events
                  .slice(baseline)
                  .reduce((sum, event) => sum + (event.changeCount ?? 0), 0),
              watchBaselineCount,
            ),
          ]);
          const wireChanges = (wire?.watchItems ?? []).filter(
            (item) =>
              item.kind !== 'overflow' &&
              item.relativePath.includes('daemon-golden-dir'),
          ).length;
          if (wireChanges > 0 && rendererChanges > 0) {
            return true;
          }
          if (Date.now() - lastProbeAt >= 1_000) {
            lastProbeAt = Date.now();
            await window.evaluate((req) => window.api.saveFileContent(req), {
              projectId: workspace.id,
              worktreeId,
              absolutePath: targetFileAbsPath,
              content: 'served-by-core-daemon-v1\n',
            });
          }
          return false;
        },
        { timeout: 10_000 },
      )
      .toBe(true);

    await window.evaluate(
      async (req) => {
        globalThis.__daemonGoldenWatch?.stop?.();
        delete globalThis.__daemonGoldenWatch;
        await window.api.stopFileTreeWatch(req);
      },
      { projectId: workspace.id, worktreeId },
    );

    // Verify filesystem mutation outcomes on disk.
    expect(readFileSync(targetFileAbsPath, 'utf8')).toBe(
      'served-by-core-daemon-v1\n',
    );
    expect(
      existsSync(
        path.join(primaryRoot.absolutePath, 'daemon-golden-dir', 'beta.txt'),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(primaryRoot.absolutePath, 'daemon-golden-dir', 'gamma.txt'),
      ),
    ).toBe(false);

    // Verify the live daemon descriptor, advertised manifest, Files read AND
    // mutation counters, and zero fallbacks across all work counters.
    const launch1Descriptor = readDaemonDescriptor(userDataDir);
    expect(launch1Descriptor).not.toBeNull();
    expect(isProcessAlive(Number(launch1Descriptor.pid))).toBe(true);
    await assertLiveDaemonAdvertisesOperations(userDataDir);

    const filesEvidence = await readFilesEvidenceSnapshot(electronApp);
    expect(filesEvidence?.source).toBe('desktop-main-files-singleton-v1');
    expect(daemonFallbackCounters(filesEvidence)).toEqual({});

    const workCounters = await readWorkCountersSnapshot(electronApp);
    expect(workCounters).not.toBeNull();
    expect(daemonFallbackCounters(workCounters)).toEqual({});
    const routeCounters = workCounters?.route ?? {};
    for (const op of [
      'roots',
      'directory',
      'file',
      'create-directory',
      'create-file',
      'save',
      'copy',
      'move',
      'delete',
    ]) {
      expect(routeCounters[`files.${op}.daemon.served`] ?? 0).toBeGreaterThan(
        0,
      );
      expect(routeCounters[`files.${op}.direct`] ?? 0).toBe(0);
      expect(routeCounters[`files.${op}.daemon.not_capable`] ?? 0).toBe(0);
    }

    // 2. Collection store (core.catalog.collection.*)
    const savedCollection = await window.evaluate(() =>
      window.collections.saveCollection({
        name: 'Daemon Golden Collection',
        description: 'Persisted through core-daemon',
      }),
    );
    expect(savedCollection.id).toBeTruthy();
    expect(savedCollection.name).toBe('Daemon Golden Collection');

    const loadedCollection = await window.evaluate(
      (id) => window.collections.loadCollection(id),
      savedCollection.id,
    );
    expect(loadedCollection?.name).toBe('Daemon Golden Collection');

    const collectionIndex = await window.evaluate(() =>
      window.collections.loadIndex(),
    );
    expect(collectionIndex.map((entry) => entry.id)).toContain(
      savedCollection.id,
    );

    // 3. Agent definitions (core.agentDefinitions.*)
    const savedAgent = await window.evaluate(() =>
      window.agents.save({
        name: 'Daemon Golden Agent',
        modelIdSlug: 'daemon_golden_agent',
        baseModel: 'claude-sonnet-4-6',
        instructions: 'Verify core-daemon agent definitions persistence.',
        pluginSelections: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
        },
      }),
    );
    expect(savedAgent.id).toBeTruthy();
    expect(savedAgent.name).toBe('Daemon Golden Agent');

    const loadedAgent = await window.evaluate(
      (id) => window.agents.get(id),
      savedAgent.id,
    );
    expect(loadedAgent?.instructions).toBe(
      'Verify core-daemon agent definitions persistence.',
    );

    const agentList = await window.evaluate(() => window.agents.list());
    expect(agentList.agents.map((entry) => entry.id)).toContain(savedAgent.id);

    // 4. Terminal settings (core.terminal.settings.*)
    const initialTerminalSettings = await window.evaluate(() =>
      window.api.terminal.getSettings(),
    );
    expect(typeof initialTerminalSettings.revision).toBe('number');

    const updatedTerminalSettings = await window.evaluate(
      (req) => window.api.terminal.updateSettings(req),
      {
        expectedRevision: initialTerminalSettings.revision,
        disabledTerminalShellProfileIds:
          initialTerminalSettings.disabledTerminalShellProfileIds,
        terminalPresets: [
          ...initialTerminalSettings.terminalPresets,
          {
            id: 'daemon-golden-preset',
            name: 'Daemon Golden Preset',
            terminalProfileId: 'default',
            command: 'echo daemon-ready',
            enabled: true,
          },
        ],
        idempotencyKey: 'daemon-golden-terminal-settings-1',
      },
    );
    expect(updatedTerminalSettings.ok).toBe(true);
    expect(updatedTerminalSettings.settings.revision).toBeGreaterThan(
      initialTerminalSettings.revision,
    );

    const conflictTerminalSettings = await window.evaluate(
      (req) => window.api.terminal.updateSettings(req),
      {
        expectedRevision: initialTerminalSettings.revision,
        disabledTerminalShellProfileIds:
          initialTerminalSettings.disabledTerminalShellProfileIds,
        terminalPresets: initialTerminalSettings.terminalPresets,
        idempotencyKey: 'daemon-golden-terminal-settings-conflict',
      },
    );
    expect(conflictTerminalSettings.ok).toBe(false);
    expect(conflictTerminalSettings.error?.code).toBe('conflict');

    // 5. Panel layout (core.panelLayout.*)
    await window.evaluate(
      (req) => window.api.panelLayout.saveDefaultLayout(req),
      { surface: 'code', layout: SAMPLE_PANEL_LAYOUT },
    );
    const loadedDefaultLayout = await window.evaluate(() =>
      window.api.panelLayout.loadDefaultLayout({ surface: 'code' }),
    );
    expect(loadedDefaultLayout.layout?.activeGroupId).toBe('g-daemon-golden');

    const initializedMode = await window.evaluate(
      (req) => window.api.panelLayout.initializeWorktreeMode(req),
      { projectId: workspace.id, worktreeId, mode: 'minimal' },
    );
    expect(initializedMode.mode).toBe('minimal');

    await window.evaluate(
      (req) => window.api.panelLayout.saveWorktreeMode(req),
      { projectId: workspace.id, worktreeId, mode: 'advanced' },
    );
    const loadedMode = await window.evaluate(
      (req) => window.api.panelLayout.loadWorktreeMode(req),
      { projectId: workspace.id, worktreeId },
    );
    expect(loadedMode.mode).toBe('advanced');

    await window.evaluate(
      (req) => window.api.panelLayout.saveWorktreeLayout(req),
      {
        projectId: workspace.id,
        worktreeId,
        layout: SAMPLE_PANEL_LAYOUT,
      },
    );
    const loadedWorktreeLayout = await window.evaluate(
      (req) => window.api.panelLayout.loadWorktreeLayout(req),
      { projectId: workspace.id, worktreeId },
    );
    expect(loadedWorktreeLayout.fileState).toBe('present');
    expect(loadedWorktreeLayout.layout?.activeGroupId).toBe('g-daemon-golden');

    // 6. Workspace repo rules (core.workspace.repoRules.*)
    const presence = await window.evaluate(
      (workspaceId) => window.api.editorSetup.presence({ workspaceId }),
      workspace.id,
    );
    expect(presence.cursorRulesPresent).toBe(true);

    const scanResult = await window.evaluate(
      (req) => window.api.repoRules.scan(req),
      { workspaceId: workspace.id, worktreeId },
    );
    expect(scanResult.scanId).toBeTruthy();
    expect(scanResult.proposals.length).toBeGreaterThan(0);
    const goldenRule = scanResult.proposals.find((rule) =>
      rule.path.endsWith('daemon-golden.mdc'),
    );
    expect(goldenRule).toBeTruthy();

    const previewResult = await window.evaluate(
      (req) => window.api.repoRules.preview(req),
      {
        workspaceId: workspace.id,
        scanId: scanResult.scanId,
        ruleId: goldenRule.id,
      },
    );
    expect(previewResult.body).toContain('zero-fallback defaults');

    const applyResult = await window.evaluate(
      (req) => window.api.repoRules.apply(req),
      {
        workspaceId: workspace.id,
        enabled: true,
        scanId: scanResult.scanId,
        disabledRuleIds: [],
      },
    );
    expect(applyResult.enabled).toBe(true);

    const repoRulesStatus = await window.evaluate(
      (workspaceId) => window.api.repoRules.status({ workspaceId }),
      workspace.id,
    );
    expect(repoRulesStatus.enabled).toBe(true);

    const repoRulesCheck = await window.evaluate(
      (workspaceId) => window.api.repoRules.check({ workspaceId }),
      workspace.id,
    );
    expect(repoRulesCheck.blocked).toEqual([]);

    // 7. Bots CRUD and settings (core.bots.*)
    const createdBot = await window.evaluate(() =>
      window.api.bots.create({
        idempotencyKey: 'daemon-golden-bot-create-1',
        name: 'Daemon Golden Bot',
        description: 'Created through core-daemon',
        pins: [],
      }),
    );
    expect(createdBot.ok).toBe(true);
    const botId = createdBot.bot.botId;
    expect(botId).toBeTruthy();

    const savedBotSettings = await window.evaluate(
      (id) =>
        window.api.bots.saveSettings({
          botId: id,
          kind: 'workAtOnce',
          workAtOnce: 2,
        }),
      botId,
    );
    expect(savedBotSettings).toEqual({
      kind: 'workAtOnce',
      workAtOnce: 2,
    });

    const loadedBotSettings = await window.evaluate(
      (id) => window.api.bots.loadSettings({ botId: id }),
      botId,
    );
    expect(loadedBotSettings.workAtOnce).toBe(2);

    const editedBot = await window.evaluate(
      ({ id, expectedRevision }) =>
        window.api.bots.edit({
          botId: id,
          expectedRevision,
          idempotencyKey: 'daemon-golden-bot-edit-1',
          name: 'Daemon Golden Bot Renamed',
        }),
      { id: botId, expectedRevision: createdBot.bot.revision },
    );
    expect(editedBot.ok).toBe(true);
    expect(editedBot.bot.name).toBe('Daemon Golden Bot Renamed');

    // 8. Local memory explorer (core.memory.document.*) & memory sync state
    const memorySyncState = await window.evaluate(() =>
      window.api.getMemorySyncState(),
    );
    expect(memorySyncState.availability).toBe('signed_out');

    // Bot memory scopes bypass cloud-account replica reconciliation and exercise
    // core.memory.document.{list,read,write,delete} directly in core-daemon.
    const botMemoryTopicsDir = path.join(
      userDataDir,
      'bots',
      botId,
      'memory',
      'topics',
    );
    mkdirSync(botMemoryTopicsDir, { recursive: true });
    writeFileSync(
      path.join(botMemoryTopicsDir, 'daemon-golden.md'),
      SEEDED_MEMORY_TOPIC,
      'utf8',
    );

    const botMemoryScope = { scope: 'bot', botId };
    const memoryFiles = await window.evaluate(
      (scope) => window.api.listLocalMemoryFiles(scope),
      botMemoryScope,
    );
    expect(memoryFiles.map((file) => file.fileKey)).toContain(
      'topics/daemon-golden.md',
    );

    const readMemoryDoc = await window.evaluate(
      (req) => window.api.readLocalMemoryFile(req),
      { ...botMemoryScope, fileKey: 'topics/daemon-golden.md' },
    );
    expect(readMemoryDoc.fileKey).toBe('topics/daemon-golden.md');
    expect(readMemoryDoc.revision).toBeTruthy();

    const updatedMemoryDoc = await window.evaluate(
      (req) => window.api.updateLocalMemoryFile(req),
      {
        ...botMemoryScope,
        fileKey: 'topics/daemon-golden.md',
        revision: readMemoryDoc.revision,
        title: 'Daemon Golden Topic Updated',
        body: '- Updated through core-daemon\n',
      },
    );
    expect(updatedMemoryDoc.revision).not.toBe(readMemoryDoc.revision);

    // 9. Script definition writes (core.script.definition.upsert)
    await window.evaluate((req) => window.api.saveWorkspaceScripts(req), {
      workspaceId: workspace.id,
      scripts: {
        'daemon-golden-script': 'echo daemon-script-persisted',
      },
    });

    // 10. Hook config writes (core.hookConfig.save)
    await window.evaluate((req) => window.api.saveWorkspaceHooks(req), {
      workspaceId: workspace.id,
      hooks: {
        'after-setup': [
          { type: 'command', command: 'echo daemon-hook-persisted' },
        ],
      },
    });

    // Verify wire-level daemon execution for ALL ten domains on Launch 1,
    // including every proven-owner-only operation, the stale-revision terminal
    // settings conflict returned by core-daemon, script definition counters,
    // and background service health.
    const wire1 = await readDaemonWireSnapshot(electronApp);
    expect(wire1).not.toBeNull();
    const missingLaunch1WireOps = LAUNCH1_DAEMON_WIRE_OPERATIONS.filter(
      (op) => (wire1?.succeeded?.[op] ?? 0) < 1,
    );
    expect(missingLaunch1WireOps).toEqual([]);
    expect(
      (wire1?.errors?.['core.terminal.settings.update'] ?? []).some(
        (entry) => entry.kind === 'conflict',
      ),
    ).toBe(true);

    const launch1CountersEnd = await readWorkCountersSnapshot(electronApp);
    expect(launch1CountersEnd).not.toBeNull();
    expect(daemonFallbackCounters(launch1CountersEnd)).toEqual({});
    expect(
      launch1CountersEnd?.route?.['scriptDefinitions.upsert.daemon.served'] ??
        0,
    ).toBeGreaterThan(0);
    expect(
      launch1CountersEnd?.route?.['scriptDefinitions.upsert.direct'] ?? 0,
    ).toBe(0);

    const launch1BgStatus = await window.evaluate(() =>
      window.api.backgroundService.getStatus(),
    );
    expect(launch1BgStatus.state).toBe('ok');
    expect(launch1BgStatus.reason).toBeUndefined();
    expect(launch1BgStatus.settingsHeld).not.toBe(true);
    expect(launch1BgStatus.operationTrackingLost).not.toBe(true);

    // Uninstall wire observer and close Launch 1 cleanly while preserving
    // userDataDir for restart proof.
    await uninstallDaemonWireObserver(electronApp);
    await closeCanopy(electronApp, userDataDir, { keepUserData: true });
    launched = null;

    // ---- Launch 2: prove persistence across restart & clean deletes -------
    launched = await launchTracked({ userDataDir, env: BOTS_ON_ENV });
    await installDaemonWireObserver(launched.electronApp);
    const window2 = launched.window;

    // Files: file written in Launch 1 still reads through daemon.
    const persistedFile = await window2.evaluate(
      (req) => window.api.readFileContent(req),
      {
        absolutePath: targetFileAbsPath,
        workspaceTarget: { projectId: workspace.id, worktreeId },
        repoId,
      },
    );
    expect(persistedFile.content).toBe('served-by-core-daemon-v1\n');

    // Collections: persisted across restart, then deleted.
    const persistedCollection = await window2.evaluate(
      (id) => window.collections.loadCollection(id),
      savedCollection.id,
    );
    expect(persistedCollection?.name).toBe('Daemon Golden Collection');
    await window2.evaluate(
      (id) => window.collections.deleteCollection(id),
      savedCollection.id,
    );
    const deletedCollection = await window2.evaluate(
      (id) => window.collections.loadCollection(id),
      savedCollection.id,
    );
    expect(deletedCollection).toBeNull();

    // Agent definitions: persisted across restart, then deleted.
    const persistedAgent = await window2.evaluate(
      (id) => window.agents.get(id),
      savedAgent.id,
    );
    expect(persistedAgent?.name).toBe('Daemon Golden Agent');
    await window2.evaluate((id) => window.agents.delete({ id }), savedAgent.id);
    const deletedAgent = await window2.evaluate(
      (id) => window.agents.get(id),
      savedAgent.id,
    );
    expect(deletedAgent).toBeNull();

    // Terminal settings: preset persisted across restart.
    const persistedTerminalSettings = await window2.evaluate(() =>
      window.api.terminal.getSettings(),
    );
    expect(
      persistedTerminalSettings.terminalPresets.some(
        (preset) => preset.id === 'daemon-golden-preset',
      ),
    ).toBe(true);

    // Panel layout: default, mode, and worktree layout persisted; delete works.
    const persistedDefaultLayout = await window2.evaluate(() =>
      window.api.panelLayout.loadDefaultLayout({ surface: 'code' }),
    );
    expect(persistedDefaultLayout.layout?.activeGroupId).toBe(
      'g-daemon-golden',
    );
    const persistedMode = await window2.evaluate(
      (req) => window.api.panelLayout.loadWorktreeMode(req),
      { projectId: workspace.id, worktreeId },
    );
    expect(persistedMode.mode).toBe('advanced');
    const persistedWorktreeLayout = await window2.evaluate(
      (req) => window.api.panelLayout.loadWorktreeLayout(req),
      { projectId: workspace.id, worktreeId },
    );
    expect(persistedWorktreeLayout.fileState).toBe('present');
    await window2.evaluate(
      (req) => window.api.panelLayout.deleteWorktreeLayout(req),
      { projectId: workspace.id, worktreeId },
    );
    const deletedWorktreeLayout = await window2.evaluate(
      (req) => window.api.panelLayout.loadWorktreeLayout(req),
      { projectId: workspace.id, worktreeId },
    );
    expect(deletedWorktreeLayout.fileState).toBe('absent');
    expect(deletedWorktreeLayout.layout).toBeNull();

    // Local memory explorer: updated Bot topic persisted, then deleted.
    const memorySyncState2 = await window2.evaluate(() =>
      window.api.getMemorySyncState(),
    );
    expect(memorySyncState2.availability).toBe('signed_out');

    const persistedMemory = await window2.evaluate(
      (req) => window.api.readLocalMemoryFile(req),
      { ...botMemoryScope, fileKey: 'topics/daemon-golden.md' },
    );
    expect(persistedMemory.markdown).toContain('Updated through core-daemon');
    await window2.evaluate((req) => window.api.deleteLocalMemoryFile(req), {
      ...botMemoryScope,
      fileKey: 'topics/daemon-golden.md',
      revision: persistedMemory.revision,
    });
    const memoryFilesAfterDelete = await window2.evaluate(
      (scope) => window.api.listLocalMemoryFiles(scope),
      botMemoryScope,
    );
    expect(memoryFilesAfterDelete.map((file) => file.fileKey)).not.toContain(
      'topics/daemon-golden.md',
    );

    // Repo rules: opt-in persisted across restart.
    const persistedRepoRulesStatus = await window2.evaluate(
      (workspaceId) => window.api.repoRules.status({ workspaceId }),
      workspace.id,
    );
    expect(persistedRepoRulesStatus.enabled).toBe(true);

    // Bots: renamed Bot & settings persisted across restart, then Bot deleted
    // and verified absent.
    const persistedBotRecord = JSON.parse(
      readFileSync(path.join(userDataDir, 'bots.json'), 'utf8'),
    ).bots?.find((entry) => entry.botId === botId);
    expect(persistedBotRecord?.name).toBe('Daemon Golden Bot Renamed');
    const persistedBotSettings = await window2.evaluate(
      (id) => window.api.bots.loadSettings({ botId: id }),
      botId,
    );
    expect(persistedBotSettings.workAtOnce).toBe(2);
    const deletedBot = await window2.evaluate(
      (id) => window.api.bots.delete({ botId: id }),
      botId,
    );
    expect(deletedBot.ok, deletedBot.reason).toBe(true);
    const botAfterDelete = await window2.evaluate(async (id) => {
      try {
        await window.api.bots.loadSettings({ botId: id });
        return { loaded: true };
      } catch (error) {
        return { loaded: false, message: String(error) };
      }
    }, botId);
    expect(botAfterDelete.loaded).toBe(false);

    // Script definitions & hook config: persisted across restart, read back
    // through core.script.definition.list, and deleted through
    // core.script.definition.delete and core.hookConfig.delete.
    const persistedScripts = await window2.evaluate(
      (req) => window.api.readWorkspaceScripts(req),
      { workspaceId: workspace.id },
    );
    expect(persistedScripts['daemon-golden-script']).toBe(
      'echo daemon-script-persisted',
    );
    const reloadedProjects = await window2.evaluate(() =>
      window.api.loadProjects(),
    );
    const reloadedWorkspace = reloadedProjects.items.find(
      (project) => project.id === workspace.id,
    );
    expect(reloadedWorkspace?.scripts?.['daemon-golden-script']).toBe(
      'echo daemon-script-persisted',
    );
    expect(reloadedWorkspace?.hooks?.['after-setup']).toEqual([
      { type: 'command', command: 'echo daemon-hook-persisted' },
    ]);

    await window2.evaluate((req) => window.api.saveWorkspaceScripts(req), {
      workspaceId: workspace.id,
      scripts: {},
    });
    const clearedScripts = await window2.evaluate(
      (req) => window.api.readWorkspaceScripts(req),
      { workspaceId: workspace.id },
    );
    expect(clearedScripts['daemon-golden-script']).toBeUndefined();

    await window2.evaluate((req) => window.api.saveWorkspaceHooks(req), {
      workspaceId: workspace.id,
      hooks: {},
    });
    const reloadedProjectsAfterClear = await window2.evaluate(() =>
      window.api.loadProjects(),
    );
    const reloadedWorkspaceAfterClear = reloadedProjectsAfterClear.items.find(
      (project) => project.id === workspace.id,
    );
    expect(reloadedWorkspaceAfterClear?.hooks?.['after-setup']).toBeUndefined();

    // Final Launch 2 daemon wire proof, background service health, and
    // zero-fallback check.
    const wire2 = await readDaemonWireSnapshot(launched.electronApp);
    expect(wire2).not.toBeNull();
    const missingLaunch2WireOps = LAUNCH2_DAEMON_WIRE_OPERATIONS.filter(
      (op) => (wire2?.succeeded?.[op] ?? 0) < 1,
    );
    expect(missingLaunch2WireOps).toEqual([]);
    await uninstallDaemonWireObserver(launched.electronApp);

    const launch2Descriptor = readDaemonDescriptor(userDataDir);
    expect(launch2Descriptor).not.toBeNull();
    expect(isProcessAlive(Number(launch2Descriptor.pid))).toBe(true);
    const launch2BgStatus = await window2.evaluate(() =>
      window.api.backgroundService.getStatus(),
    );
    expect(launch2BgStatus.state).toBe('ok');
    expect(launch2BgStatus.reason).toBeUndefined();

    const filesEvidence2 = await readFilesEvidenceSnapshot(
      launched.electronApp,
    );
    expect(filesEvidence2?.source).toBe('desktop-main-files-singleton-v1');
    expect(daemonFallbackCounters(filesEvidence2)).toEqual({});
    const workCounters2 = await readWorkCountersSnapshot(launched.electronApp);
    expect(workCounters2).not.toBeNull();
    expect(daemonFallbackCounters(workCounters2)).toEqual({});
    expect(
      workCounters2?.route?.['files.file.daemon.served'] ?? 0,
    ).toBeGreaterThan(0);
    expect(workCounters2?.route?.['files.file.direct'] ?? 0).toBe(0);
    expect(
      workCounters2?.route?.['scriptDefinitions.list.daemon.served'] ?? 0,
    ).toBeGreaterThan(0);
    expect(workCounters2?.route?.['scriptDefinitions.list.direct'] ?? 0).toBe(
      0,
    );
    expect(
      workCounters2?.route?.['scriptDefinitions.delete.daemon.served'] ?? 0,
    ).toBeGreaterThan(0);
    expect(workCounters2?.route?.['scriptDefinitions.delete.direct'] ?? 0).toBe(
      0,
    );
  });
});
