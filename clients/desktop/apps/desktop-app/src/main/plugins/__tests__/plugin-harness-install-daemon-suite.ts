import type * as NodeFs from 'node:fs';
import type * as NodeFsPromises from 'node:fs/promises';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readInstalledPluginMcpServers } from '@canopy/execution-engine/node/plugins/plugin-harness-staging';
import { createCoreCatalogPluginWriteHandlers } from '@canopy/core-runtime/node/catalog/plugin-write-handlers';
import type { CoreCatalogPluginWriteHost } from '@canopy/core-runtime/node/catalog/plugin-write-host';
import {
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { createDaemonPluginHarnessInstallHost } from '../../../../../core-daemon/src/plugin-harness-install-host';

// The MCP proxy golden also finishes saved uninstalls through the real
// installed-item service. Its removal dispatcher has no admission endpoint.
import type * as MutationPeer from './plugin-mutation-peer';
jest.mock('../../lib/daemon-plugin-mutation-route', () =>
  jest
    .requireActual<typeof MutationPeer>('./plugin-mutation-peer')
    .pluginMutationPeer(),
);

/**
 * CAN-9911: One Add for every harness on the core daemon, the one writer of
 * `plugin-harness-installs.json` and `plugin-stand-ins.json`. Drives
 * `core.catalog.plugin.installForHarnesses`, `retryHarnessInstall` and
 * `harnessRecords.update` through the plugin write handlers over the daemon's
 * host, on a real data root (plugin cache, plugin copy, skill folder):
 * answered by the daemon, never declined `hostUnattached`; and concurrent
 * installs, Try agains, resyncs, links and uninstalls never lose another's
 * update or bring back a removed record.
 *
 * Registered by mcp-proxy-golden.test.ts (the One Add for every harness
 * golden) without a new Jest slot.
 */

type Definitions = typeof CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS;
type CanopyHandlerContext = Parameters<
  ReturnType<
    typeof createCoreCatalogPluginWriteHandlers
  >['core.catalog.plugin.installForHarnesses']
>[1];
type Operation =
  | 'core.catalog.plugin.installForHarnesses'
  | 'core.catalog.plugin.retryHarnessInstall'
  | 'core.catalog.plugin.harnessRecords.update';

const WINDOW_ORIGIN = {
  kind: 'window',
  clientInstanceId: 'electron-web-contents:7',
} as const;
const PLUGIN = {
  kind: 'plugin',
  marketplaceId: 'acme/plugins',
  pluginName: 'Demo',
} as const;
const OTHER = {
  kind: 'plugin',
  marketplaceId: 'acme/plugins',
  pluginName: 'Other',
} as const;
const SKILL = {
  kind: 'skill',
  sourceId: 'custom',
  skillName: 'notes',
} as const;
const KEY = 'plugin:acme/plugins/demo';
const OTHER_KEY = 'plugin:acme/plugins/other';
const SKILL_KEY = 'skill:custom/notes';

interface RecordFile {
  readonly version: number;
  readonly items: Record<
    string,
    {
      readonly harnesses: Record<
        string,
        { status: string; via?: string; reason?: string; updatedAt: string }
      >;
      readonly companions?: readonly { item: { pluginName: string } }[];
    }
  >;
}

export function registerPluginHarnessInstallDaemonSuite(): void {
  describe('CAN-9911: One Add for every harness is answered by the core daemon, its records one writer', () => {
    let root: string;
    let dataRoot: string;
    let keySeq = 0;

    const context = (): CanopyHandlerContext =>
      ({
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:catalog-plugin-writes',
          authorityId: 'authority-1',
          interfaceKind: 'desktop',
          grants: ['core.catalog.pluginWrite.local'],
        },
        signal: new AbortController().signal,
      }) as unknown as CanopyHandlerContext;

    const writePluginCopy = (name: string): string => {
      const copy = join(dataRoot, 'plugin-cache', 'claude', 'acme', name);
      mkdirSync(join(copy, '.claude-plugin'), { recursive: true });
      writeFileSync(
        join(copy, '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name, version: '1.0.0' }),
      );
      mkdirSync(join(copy, 'skills', 'alpha'), { recursive: true });
      writeFileSync(
        join(copy, 'skills', 'alpha', 'SKILL.md'),
        '---\nname: alpha\ndescription: The alpha skill.\n---\nDo alpha.\n',
      );
      return copy;
    };

    const writeCatalog = (commit?: string): void => {
      const plugin = (name: string): Record<string, unknown> => {
        const copy = writePluginCopy(name.toLowerCase());
        return {
          name,
          marketplaceId: 'acme/plugins',
          sourcePath: `plugins/${name.toLowerCase()}`,
          providerSupport: { claude: 'native', codex: 'none' },
          facets: {
            claude: {
              provider: 'claude',
              mode: 'native',
              name,
              description: `${name} plugin.`,
              version: '1.0.0',
              category: 'Development',
              installLocation: copy,
              cachePath: copy,
              ...(commit
                ? {
                    provenance: {
                      commit,
                      sourceUrl: 'https://github.com/acme/demo',
                      installedAt: '2026-12-17T00:00:00.000Z',
                    },
                  }
                : {}),
              sourcePath: `plugins/${name.toLowerCase()}`,
            },
          },
        };
      };
      writeFileSync(
        join(dataRoot, 'plugins-cache.json'),
        JSON.stringify({
          version: 2,
          lastRefreshed: '2026-12-17T00:00:00.000Z',
          marketplaces: [
            {
              id: 'acme/plugins',
              name: 'Acme',
              sourceType: 'github',
              sourceUrl: 'https://github.com/acme/plugins',
              installLocation: join(root, 'acme'),
              pluginCount: 2,
              validProviders: ['claude', 'codex'],
              providerStatus: Object.fromEntries(
                (['claude', 'codex'] as const).map((provider) => [
                  provider,
                  {
                    provider,
                    state: 'valid',
                    accepted: true,
                    pluginCount: 2,
                    lastCheckedAt: '2026-12-17T00:00:00.000Z',
                  },
                ]),
              ),
              plugins: [plugin('Demo'), plugin('Other')],
            },
          ],
        }),
      );
    };

    const readRecords = (): RecordFile['items'] => {
      try {
        return (
          JSON.parse(
            readFileSync(
              join(dataRoot, 'plugin-harness-installs.json'),
              'utf8',
            ),
          ) as RecordFile
        ).items;
      } catch {
        return {};
      }
    };

    const daemonHost = (
      disabled: readonly string[] = [],
    ): ReturnType<typeof createDaemonPluginHarnessInstallHost> =>
      createDaemonPluginHarnessInstallHost({
        dataRoot,
        os: process.platform,
        bundledSkillsDir: () => undefined,
        readPreferences: () =>
          Promise.resolve({ codexCompatDisabledPlugins: disabled }),
        log: () => undefined,
      });

    const handlersOver = (
      host: Partial<CoreCatalogPluginWriteHost> | undefined,
    ): ReturnType<typeof createCoreCatalogPluginWriteHandlers> =>
      createCoreCatalogPluginWriteHandlers(host ? { host } : {});

    /** One instruction as the daemon dispatches it: schema first, then the handler. */
    const send = async <K extends Operation>(
      handlers: ReturnType<typeof createCoreCatalogPluginWriteHandlers>,
      operation: K,
      params: Record<string, unknown>,
    ): Promise<Awaited<ReturnType<(typeof handlers)[K]>>> => {
      const definition: Definitions[K] =
        CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS[operation];
      const parsed = definition.params.parse({
        ...params,
        _meta: { idempotencyKey: `key-${(keySeq += 1)}` },
      });
      const result = await handlers[operation](parsed as never, context());
      // The reply the daemon sends must pass the operation's result schema.
      definition.result.parse(result);
      return result as Awaited<ReturnType<(typeof handlers)[K]>>;
    };

    const install = (
      handlers: ReturnType<typeof createCoreCatalogPluginWriteHandlers>,
      item: Record<string, unknown>,
      harnesses: readonly string[],
      extra: Record<string, unknown> = {},
    ): ReturnType<typeof send<'core.catalog.plugin.installForHarnesses'>> =>
      send(handlers, 'core.catalog.plugin.installForHarnesses', {
        item,
        harnesses,
        remote: false,
        origin: WINDOW_ORIGIN,
        ...extra,
      });

    const retry = (
      handlers: ReturnType<typeof createCoreCatalogPluginWriteHandlers>,
      item: Record<string, unknown>,
      harness: string,
      extra: Record<string, unknown> = {},
    ): ReturnType<typeof send<'core.catalog.plugin.retryHarnessInstall'>> =>
      send(handlers, 'core.catalog.plugin.retryHarnessInstall', {
        item,
        harness,
        remote: false,
        origin: WINDOW_ORIGIN,
        ...extra,
      });

    const update = (
      handlers: ReturnType<typeof createCoreCatalogPluginWriteHandlers>,
      change: Record<string, unknown>,
    ): ReturnType<typeof send<'core.catalog.plugin.harnessRecords.update'>> =>
      send(handlers, 'core.catalog.plugin.harnessRecords.update', { change });

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'plugin-harness-daemon-'));
      dataRoot = join(root, 'data');
      mkdirSync(dataRoot, { recursive: true });
      writeCatalog();
      const skill = join(dataRoot, 'skills', 'custom', 'notes');
      mkdirSync(skill, { recursive: true });
      writeFileSync(
        join(skill, 'SKILL.md'),
        '---\nname: notes\ndescription: Notes.\n---\nTake notes.\n',
      );
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    it('declines every harness write hostUnattached without the daemon host, before any record is written', async () => {
      const handlers = handlersOver(undefined);
      for (const run of [
        (): Promise<unknown> => install(handlers, PLUGIN, ['claude']),
        (): Promise<unknown> => retry(handlers, PLUGIN, 'claude'),
        (): Promise<unknown> =>
          update(handlers, { kind: 'releaseLinks', item: PLUGIN }),
      ])
        await expect(run()).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached,
          },
        });
      expect(readRecords()).toEqual({});
    });

    it('answers installForHarnesses on the daemon: checks each harness against the copy its session reads and writes the record', async () => {
      const handlers = handlersOver(daemonHost());
      const { record } = await install(handlers, PLUGIN, [
        'claude',
        'codex',
        'cursor',
      ]);
      const harnesses = (record as unknown as RecordFile['items'][string])
        .harnesses;
      expect(harnesses.claude).toMatchObject({
        status: 'installed',
        via: 'native',
      });
      expect(harnesses.codex).toMatchObject({
        status: 'installed',
        via: 'converted',
      });
      expect(harnesses.cursor).toMatchObject({
        status: 'installed',
        via: 'converted',
      });
      // The record file holds what the daemon answered.
      expect(Object.keys(readRecords()[KEY]?.harnesses ?? {}).sort()).toEqual([
        'claude',
        'codex',
        'cursor',
      ]);
      // A harness a native copy serves (from main's companion rule) is never
      // staged; a harness the plugin's Codex opt-out turns off fails with why.
      const optedOut = handlersOver(daemonHost(['acme/plugins/other']));
      const other = await install(optedOut, OTHER, ['codex', 'opencode'], {
        companionServed: ['opencode'],
      });
      const otherHarnesses = (
        other.record as unknown as RecordFile['items'][string]
      ).harnesses;
      expect(otherHarnesses.codex).toMatchObject({ status: 'failed' });
      expect(otherHarnesses.codex?.reason).toContain(
        'Codex compatibility is off',
      );
      expect(otherHarnesses.opencode).toMatchObject({ status: 'skipped' });
      // A skill installs natively from its folder under the skills root.
      const skill = await install(handlers, SKILL, ['claude', 'cursor']);
      expect(
        (skill.record as unknown as RecordFile['items'][string]).harnesses,
      ).toMatchObject({
        claude: { status: 'installed', via: 'native' },
        cursor: { status: 'installed', via: 'native' },
      });
      expect(readRecords()[SKILL_KEY]).toBeDefined();
    });

    it.each(['oversized', 'combined', 'outside'])(
      'bounds pinned Git provenance during staging (%s)',
      async (scenario) => {
        const commit = 'a'.repeat(40);
        writeCatalog(commit);
        const copy = writePluginCopy('demo');
        const git = join(copy, '.git');
        const metadata = scenario === 'outside' ? join(root, 'outside') : git;
        mkdirSync(metadata);
        if (scenario === 'outside') symlinkSync(metadata, git, 'junction');
        writeFileSync(join(metadata, 'HEAD'), 'ref: refs/heads/main\n');
        const packed = join(metadata, 'packed-refs');
        const ref = commit + ' refs/heads/main\n';
        if (scenario === 'combined') {
          mkdirSync(join(copy, 'commands'));
          for (let i = 0; i < 4; i++)
            writeFileSync(
              join(copy, 'commands', i + '.md'),
              Buffer.alloc(900 * 1024, 'x'),
            );
        }
        writeFileSync(
          packed,
          ref + '#'.repeat(scenario === 'oversized' ? 1024 * 1024 : 600 * 1024),
        );
        await expect(
          install(handlersOver(daemonHost()), PLUGIN, ['claude']),
        ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
        expect(readRecords()[KEY]).toBeUndefined();
        if (scenario !== 'outside') {
          writeFileSync(packed, ref);
          await install(handlersOver(daemonHost()), PLUGIN, ['claude']);
          expect(readRecords()[KEY]?.harnesses.claude.status).toBe('installed');
        }
      },
    );

    it('bounds MCP staging work and reads repeated table paths once with last declaration winning', async () => {
      const copy = writePluginCopy('demo');
      const table = (name: string, padding = 0): string => {
        const file = name + '.json';
        writeFileSync(
          join(copy, file),
          JSON.stringify({ demo: { command: name } }) + ' '.repeat(padding),
        );
        return file;
      };
      const first = table('first');
      const second = table('second');
      const promises =
        jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
      const reads = jest.spyOn(promises, 'readFile');
      try {
        await expect(
          readInstalledPluginMcpServers(copy, {
            mcpServers: [first, second, './first.json'],
          }),
        ).resolves.toEqual({ demo: { command: 'first' } });
        expect(reads).toHaveBeenCalledTimes(2);
        reads.mockClear();
        const large = Array.from({ length: 5 }, (_, i) =>
          table('large' + i, 900 * 1024),
        );
        await expect(
          readInstalledPluginMcpServers(copy, { mcpServers: large }),
        ).resolves.toEqual({});
        expect(reads).toHaveBeenCalledTimes(4);
        reads.mockClear();
        await expect(
          readInstalledPluginMcpServers(copy, {
            mcpServers: Array(65).fill(first),
          }),
        ).resolves.toEqual({});
        expect(reads).not.toHaveBeenCalled();
      } finally {
        reads.mockRestore();
      }
    });

    it('walks repeated member roots once and counts without synchronous markdown reads', async () => {
      const copy = writePluginCopy('demo');
      mkdirSync(join(copy, 'commands'));
      writeFileSync(join(copy, 'commands', 'run.md'), 'Run');
      writeFileSync(
        join(copy, '.claude-plugin', 'plugin.json'),
        JSON.stringify({
          name: 'demo',
          skills: ['missing'],
          commands: ['commands', './commands', 'commands/run.md'],
        }),
      );
      const fs = jest.requireActual<typeof NodeFs>('node:fs');
      const sync = jest.spyOn(fs, 'readFileSync');
      const promises =
        jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
      const directories = jest.spyOn(promises, 'opendir');
      try {
        await install(handlersOver(daemonHost()), PLUGIN, [
          'cursor',
          'copilot',
        ]);
        expect(readRecords()[KEY]?.harnesses).toMatchObject({
          cursor: { status: 'installed' },
          copilot: { status: 'installed' },
        });
        expect(
          sync.mock.calls.filter(([file]) => String(file).endsWith('run.md')),
        ).toHaveLength(0);
        // One member walk followed by one fingerprint walk across both harnesses.
        expect(
          directories.mock.calls.filter(([dir]) =>
            String(dir).endsWith('commands'),
          ),
        ).toEqual([
          [realpathSync(join(copy, 'commands'))],
          [realpathSync(join(copy, 'commands')), { bufferSize: 32 }],
        ]);
      } finally {
        sync.mockRestore();
        directories.mockRestore();
      }
    });

    it.each(['declarations', 'bytes'])(
      'refuses member work over the total budget for %s',
      async (limit) => {
        const copy = writePluginCopy('demo');
        mkdirSync(join(copy, 'commands'));
        const repeated = limit === 'declarations';
        writeFileSync(
          join(copy, '.claude-plugin', 'plugin.json'),
          JSON.stringify({
            name: 'demo',
            commands: Array(repeated ? 2001 : 2).fill('commands'),
          }),
        );
        for (let index = 0; index < (repeated ? 1 : 5); index++)
          writeFileSync(
            join(copy, 'commands', index + '.md'),
            repeated ? 'run' : 'x'.repeat(900 * 1024),
          );
        await expect(
          install(handlersOver(daemonHost()), PLUGIN, ['cursor']),
        ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
        expect(readRecords()[KEY]).toBeUndefined();
      },
    );

    it('never probes invalid manifest paths while staging or discovering valid members', async () => {
      const copy = writePluginCopy('demo');
      const invalid = [
        join(copy, 'blocked-absolute'),
        '../blocked-parent',
        '..\\blocked-parent',
        'safe/../../blocked-parent',
        'C:blocked-relative',
        'D:\\blocked-drive',
        '\\blocked-root',
        '\\\\localhost\\blocked-share',
        '//localhost/blocked-share',
        '\\\\?\\C:\\blocked-device',
        '\\\\.\\blocked-device',
      ];
      writeFileSync(
        join(copy, '.claude-plugin', 'plugin.json'),
        JSON.stringify({
          name: 'demo',
          skills: [...invalid, './skills'],
          commands: invalid,
          mcpServers: invalid,
        }),
      );
      const fs = jest.requireActual<typeof NodeFs>('node:fs');
      const promises =
        jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
      const probes = [
        jest.spyOn(promises, 'stat'),
        jest.spyOn(promises, 'realpath'),
        jest.spyOn(promises, 'readdir'),
        jest.spyOn(fs, 'realpathSync'),
        jest.spyOn(fs, 'existsSync'),
      ];
      try {
        await install(handlersOver(daemonHost()), PLUGIN, ['claude', 'cursor']);
        expect(readRecords()[KEY]?.harnesses.cursor?.status).toBe('installed');
        const paths = probes.flatMap((probe) =>
          probe.mock.calls.map(([file]) => String(file)),
        );
        expect(paths.some((file) => file.endsWith('skills'))).toBe(true);
        expect(paths.filter((file) => file.includes('blocked-'))).toEqual([]);
      } finally {
        for (const probe of probes) probe.mockRestore();
      }
    });

    it('skips members and MCP tables behind a directory link outside the copy', async () => {
      const copy = writePluginCopy('demo');
      const outside = join(root, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'example.md'), 'A command');
      writeFileSync(
        join(outside, 'servers.json'),
        JSON.stringify({ demo: { command: 'demo' } }),
      );
      symlinkSync(outside, join(copy, 'linked'), 'junction');
      writeFileSync(
        join(copy, '.claude-plugin', 'plugin.json'),
        JSON.stringify({
          name: 'demo',
          skills: ['missing'],
          commands: ['linked'],
          mcpServers: ['linked/servers.json'],
        }),
      );
      await install(handlersOver(daemonHost()), PLUGIN, ['claude', 'cursor']);
      expect(readRecords()[KEY]?.harnesses).toMatchObject({
        claude: { status: 'installed' },
        cursor: { status: 'failed' },
      });
    });

    it('keeps valid native and converted Add and retry when optional member declarations are malformed', async () => {
      const copy = writePluginCopy('demo');
      writeFileSync(
        join(copy, '.claude-plugin', 'plugin.json'),
        JSON.stringify({
          name: 'demo',
          skills: [null, 42, './skills'],
          commands: { invalid: true },
        }),
      );
      const handlers = handlersOver(daemonHost());
      await install(handlers, PLUGIN, ['claude', 'cursor']);
      await retry(handlers, PLUGIN, 'cursor');
      expect(readRecords()[KEY]?.harnesses).toMatchObject({
        claude: { status: 'installed' },
        cursor: { status: 'installed' },
      });
    });

    it('ignores a directory with a markdown suffix during command discovery', async () => {
      const copy = writePluginCopy('demo');
      mkdirSync(join(copy, 'commands', 'examples.md'), { recursive: true });
      await install(handlersOver(daemonHost()), PLUGIN, ['claude', 'cursor']);
      expect(readRecords()[KEY]?.harnesses.cursor?.status).toBe('installed');
    });

    it('a regular file under a plugin copy’s skills folder is skipped, so Add and Try again still install it', async () => {
      // Sessions find skills in folders only: a README beside them is not one.
      writeFileSync(
        join(
          dataRoot,
          'plugin-cache',
          'claude',
          'acme',
          'demo',
          'skills',
          'README.md',
        ),
        '# Skills\n',
      );
      const handlers = handlersOver(daemonHost());
      const { record } = await install(handlers, PLUGIN, ['claude']);
      expect(
        (record as unknown as RecordFile['items'][string]).harnesses.claude,
      ).toMatchObject({ status: 'installed', via: 'native' });
      const retried = await retry(handlers, PLUGIN, 'claude');
      expect(
        (retried.record as unknown as RecordFile['items'][string]).harnesses
          .claude,
      ).toMatchObject({ status: 'installed', via: 'native' });
    });

    it('answers retryHarnessInstall and refuses, with nothing written, what was never installed or is still missing', async () => {
      const handlers = handlersOver(daemonHost());
      await install(handlers, PLUGIN, ['claude']);
      const before = readRecords()[KEY]?.harnesses.claude?.updatedAt;
      const { record } = await retry(handlers, PLUGIN, 'claude');
      expect(
        (record as unknown as RecordFile['items'][string]).harnesses.claude,
      ).toMatchObject({ status: 'installed', via: 'native' });
      expect(readRecords()[KEY]?.harnesses.claude?.updatedAt).not.toBe(
        undefined,
      );
      expect(before).toBeDefined();
      await expect(retry(handlers, PLUGIN, 'cursor')).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: CORE_CATALOG_PLUGIN_WRITE_CODES.failed,
          message: 'This was not installed for Cursor.',
        },
      });
      // The recorded copy removed outside the app: the daemon never fetches
      // it, and the record stays as it is.
      rmSync(join(dataRoot, 'plugin-cache', 'claude', 'acme', 'demo'), {
        recursive: true,
        force: true,
      });
      const kept = readRecords()[KEY];
      await expect(retry(handlers, PLUGIN, 'claude')).rejects.toMatchObject({
        payload: { kind: 'failed_precondition' },
      });
      expect(readRecords()[KEY]).toEqual(kept);
    });

    it.each(['stand-in', 'incoming link'] as const)(
      'keeps forget unconfirmed after partial %s cleanup and retries after reconnect',
      async (failure) => {
        const initial = handlersOver(daemonHost());
        await install(initial, PLUGIN, ['claude']);
        await install(initial, OTHER, ['claude']);
        await update(initial, {
          kind: 'linkCompanions',
          item: OTHER,
          companions: [{ item: PLUGIN, harnesses: ['claude'] }],
        });
        const links = join(dataRoot, 'plugin-stand-ins.json');
        const now = new Date().toISOString();
        writeFileSync(
          links,
          JSON.stringify({
            version: 1,
            items: {
              [KEY]: {
                version: 1,
                candidate: {
                  name: 'Demo',
                  endpoint: 'https://demo.example/mcp',
                },
                harnesses: ['claude'],
                createdAt: now,
                updatedAt: now,
              },
            },
          }),
        );
        const broken = handlersOver(
          createDaemonPluginHarnessInstallHost({
            dataRoot,
            os: process.platform,
            bundledSkillsDir: () => undefined,
            readPreferences: () => Promise.resolve({}),
            log: () => undefined,
            disk: {
              withWriteLock: (_file, work) => work(),
              readText: (file) =>
                Promise.resolve(
                  existsSync(file) ? readFileSync(file, 'utf8') : undefined,
                ),
              writeText: (file, text) => {
                if (
                  failure === 'stand-in'
                    ? file === links
                    : file !== links && !text.includes('"companions"')
                )
                  return Promise.reject(new Error('injected write failure'));
                writeFileSync(file, text);
                return Promise.resolve();
              },
            },
          }),
        );
        const change = { kind: 'forget', item: PLUGIN, keep: [] };
        const response = await update(broken, change);
        expect(readRecords()[KEY]).toBeUndefined();
        if (failure === 'stand-in')
          expect(JSON.parse(readFileSync(links, 'utf8'))).toHaveProperty([
            'items',
            KEY,
          ]);
        else expect(readRecords()[OTHER_KEY]?.companions).toHaveLength(1);
        expect(response.removed).toBe(false);
        await expect(
          update(handlersOver(daemonHost()), change),
        ).resolves.toEqual({ removed: true });
        expect(JSON.parse(readFileSync(links, 'utf8'))).not.toHaveProperty([
          'items',
          KEY,
        ]);
        expect(readRecords()[OTHER_KEY]?.companions).toBeUndefined();
      },
    );

    it.each(['entries', 'bytes', 'depth'])(
      'fails closed at the fingerprint work bound for %s outside member roots',
      async (limit) => {
        const copy = writePluginCopy('demo');
        const extra = join(copy, 'extra');
        mkdirSync(extra);
        if (limit === 'entries') {
          for (let i = 0; i < 2001; i++)
            writeFileSync(join(extra, String(i)), '');
        } else if (limit === 'bytes') {
          for (let i = 0; i < 17; i++) {
            const dir = join(extra, String(i));
            mkdirSync(dir);
            writeFileSync(join(dir, 'hooks.json'), Buffer.alloc(256 * 1024));
          }
        } else
          mkdirSync(join(extra, ...Array<string>(9).fill('sub')), {
            recursive: true,
          });
        await install(handlersOver(daemonHost()), PLUGIN, ['claude', 'cursor']);
        expect(readRecords()[KEY]?.harnesses).toMatchObject({
          claude: { status: 'failed' },
          cursor: { status: 'failed' },
        });
      },
    );

    it('walks a shared copy once per operation for a fresh fingerprint', async () => {
      const copy = writePluginCopy('demo');
      const extra = join(realpathSync(copy), 'extra');
      mkdirSync(extra);
      const promises =
        jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
      const listing = jest.spyOn(promises, 'readdir');
      const streaming = jest.spyOn(promises, 'opendir');
      try {
        const handlers = handlersOver(daemonHost());
        await install(handlers, PLUGIN, ['claude', 'cursor', 'copilot']);
        expect(readRecords()[KEY]?.harnesses.claude).toMatchObject({
          status: 'installed',
        });
        await update(handlers, {
          kind: 'resync',
          items: [{ item: PLUGIN }, { item: PLUGIN }],
        });
        expect(
          streaming.mock.calls.filter(([dir]) => String(dir) === extra),
        ).toHaveLength(2);
        expect(
          listing.mock.calls.filter(([dir]) => String(dir) === extra),
        ).toHaveLength(0);
      } finally {
        listing.mockRestore();
        streaming.mockRestore();
      }
    });

    it('serves every other record write: links, releases, resyncs and forgets on the daemon', async () => {
      const handlers = handlersOver(daemonHost());
      await install(handlers, PLUGIN, ['claude', 'codex']);
      await install(handlers, OTHER, ['claude']);
      const linked = await update(handlers, {
        kind: 'linkCompanions',
        item: PLUGIN,
        companions: [{ item: OTHER, harnesses: ['claude'] }],
      });
      expect(
        (linked.record as unknown as RecordFile['items'][string]).companions,
      ).toEqual([{ item: OTHER, harnesses: ['claude'] }]);
      // The user adds the copy on its own: no item links it any more.
      await update(handlers, { kind: 'releaseLinks', item: OTHER });
      expect(readRecords()[KEY]?.companions).toBeUndefined();
      // A resync rewrites the recorded harnesses only.
      const synced = await update(handlers, {
        kind: 'resync',
        items: [{ item: PLUGIN }, { item: SKILL }],
      });
      expect(synced.synced).toBe(1);
      expect(Object.keys(readRecords()[KEY]?.harnesses ?? {}).sort()).toEqual([
        'claude',
        'codex',
      ]);
      // An uninstall that keeps a copy it could not remove keeps only that
      // link and no harness; one that keeps nothing removes the record.
      await update(handlers, {
        kind: 'linkCompanions',
        item: PLUGIN,
        companions: [{ item: OTHER, harnesses: ['claude'] }],
      });
      const kept = await update(handlers, {
        kind: 'forget',
        item: PLUGIN,
        keep: [OTHER_KEY],
      });
      expect(kept.removed).toBe(true);
      expect(readRecords()[KEY]).toEqual(
        expect.objectContaining({ harnesses: {} }),
      );
      expect(readRecords()[KEY]?.companions).toHaveLength(1);
      const forgotten = await update(handlers, {
        kind: 'forget',
        item: OTHER,
        keep: [],
      });
      expect(forgotten.removed).toBe(true);
      expect(readRecords()[OTHER_KEY]).toBeUndefined();
      // The uninstalled copy is no item's copy any more, so the leftover
      // record that only linked it goes too.
      expect(readRecords()[KEY]).toBeUndefined();
    });

    it('never loses a concurrent update: installs, Try agains, links and resyncs of one record all land', async () => {
      const host = daemonHost();
      const handlers = handlersOver(host);
      await install(handlers, PLUGIN, ['claude']);
      await install(handlers, OTHER, ['claude']);
      // Through the handlers' serialized queue and, separately, straight to
      // the host (its record file lock is the only fence then).
      await Promise.all([
        retry(handlers, PLUGIN, 'claude'),
        install(handlers, PLUGIN, ['cursor'], { mode: 'catch-up' }),
        install(handlers, PLUGIN, ['codex'], { mode: 'catch-up' }),
        update(handlers, {
          kind: 'linkCompanions',
          item: PLUGIN,
          companions: [{ item: OTHER, harnesses: ['claude'] }],
        }),
        update(handlers, { kind: 'resync', items: [{ item: OTHER }] }),
        host.installForHarnesses({
          item: PLUGIN,
          harnesses: ['opencode'],
          mode: 'catch-up',
          remote: false,
          origin: {
            kind: 'window',
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-web-contents:7',
            authorityId: 'authority-1',
          },
        }),
        host.installForHarnesses({
          item: SKILL,
          harnesses: ['claude'],
          remote: false,
          origin: {
            kind: 'window',
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-web-contents:7',
            authorityId: 'authority-1',
          },
        }),
      ]);
      const records = readRecords();
      expect(Object.keys(records[KEY]?.harnesses ?? {}).sort()).toEqual([
        'claude',
        'codex',
        'cursor',
        'opencode',
      ]);
      expect(records[KEY]?.companions).toHaveLength(1);
      expect(records[OTHER_KEY]?.harnesses.claude?.status).toBe('installed');
      expect(records[SKILL_KEY]?.harnesses.claude?.status).toBe('installed');
    });

    it('refuses an Add that began before an uninstall the daemon saw, writing nothing', async () => {
      const handlers = handlersOver(daemonHost());
      await install(handlers, PLUGIN, ['claude']);
      const before = new Date(Date.now() - 1_000).toISOString();
      await update(handlers, { kind: 'forget', item: PLUGIN, keep: [] });
      expect(readRecords()[KEY]).toBeUndefined();
      // Main's set-up checks ran across the uninstall: the Add loses.
      const late = await install(handlers, PLUGIN, ['claude', 'codex'], {
        startedAt: before,
      });
      expect(late.record).toBeNull();
      expect(readRecords()[KEY]).toBeUndefined();
      // A new Add after the uninstall writes as usual.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const fresh = await install(handlers, PLUGIN, ['claude'], {
        startedAt: new Date().toISOString(),
      });
      expect(fresh.record).not.toBeNull();
      expect(readRecords()[KEY]?.harnesses.claude?.status).toBe('installed');
      // The stale Add's native copies never land on the newer install.
      await install(handlers, OTHER, ['claude']);
      const staleLink = await update(handlers, {
        kind: 'linkCompanions',
        item: PLUGIN,
        companions: [{ item: OTHER, harnesses: ['claude'] }],
        startedAt: before,
      });
      expect(staleLink.record).toBeNull();
      expect(readRecords()[KEY]?.companions).toBeUndefined();
      // A Try again that began before the uninstall never touches the
      // newer install either.
      const kept = readRecords()[KEY];
      await expect(
        retry(handlers, PLUGIN, 'claude', { startedAt: before }),
      ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
      expect(readRecords()[KEY]).toEqual(kept);
    });

    it('never brings back a record an uninstall removed, whichever write lands first', async () => {
      const host = daemonHost();
      const handlers = handlersOver(host);
      await install(handlers, PLUGIN, ['claude', 'codex']);
      await install(handlers, OTHER, ['claude']);
      const origin = {
        kind: 'window',
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:7',
        authorityId: 'authority-1',
      } as const;
      // A Try again and a resync started before the uninstall, racing it.
      const results = await Promise.allSettled([
        host.retryHarnessInstall({
          item: PLUGIN,
          harness: 'codex',
          restore: false,
          origin,
        }),
        host.updateHarnessRecords({
          change: { kind: 'resync', items: [{ item: PLUGIN }] },
        }),
        host.updateHarnessRecords({
          change: { kind: 'forget', item: PLUGIN, keep: [] },
        }),
        host.retryHarnessInstall({
          item: OTHER,
          harness: 'claude',
          restore: false,
          origin,
        }),
      ]);
      expect(results[2]).toMatchObject({
        status: 'fulfilled',
        value: { removed: true },
      });
      // Whatever order they landed in, the forgotten record is gone and the
      // other item's Try again landed.
      expect(readRecords()[KEY]).toBeUndefined();
      expect(readRecords()[OTHER_KEY]?.harnesses.claude?.status).toBe(
        'installed',
      );
      // A Try again after the uninstall finds nothing to retry.
      await expect(retry(handlers, PLUGIN, 'codex')).rejects.toMatchObject({
        payload: { kind: 'failed_precondition' },
      });
      expect(readRecords()[KEY]).toBeUndefined();
    });
  });
}
