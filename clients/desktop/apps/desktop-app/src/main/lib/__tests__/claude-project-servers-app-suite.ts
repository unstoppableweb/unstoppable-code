import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as claudeRuntimePort from '@canopy/core-runtime/node/agent/providers/claude';
import {
  resolveClaudeModAdmissionContext,
  resolveClaudeModAdmissionLaunch,
} from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import {
  claudeProjectServersIn,
  claudeSetupNeedsApp,
} from '@canopy/execution-engine/node/agent-host/daemon-host/claude-project-settings';
import { resolveAmbientClaudePluginIds } from '@canopy/execution-engine/node/claude/claude-settings';
import { readClaudeEnabledPlugins } from '@canopy/execution-engine/node/claude/claude-enabled-plugins';
import { resolvePlugins as resolveStepPlugins } from '@canopy/execution-engine/node/plugins/plugin-resolver';
import type {
  ClaudeProjectServerAdmission,
  ClaudeProjectServerRefusal,
} from '@canopy/protocol/claude-mods/admission';
import { DEFAULT_PREFERENCES } from '../preferences-store';
import { resolvePlugins } from '../../plugins/plugin-resolver';

const TIDY = 'tidy@market';
const BROKEN = 'broken@market';

export function registerClaudeProjectServersAppSuite(): void {
  describe('CAN-9909: a no to project servers in a chat the app runs itself', () => {
    let base = '';
    let home = '';
    let cwd = '';
    let refusals: ClaudeProjectServerRefusal[];
    let admissions: ClaudeProjectServerAdmission[];
    let authority: 'ok' | 'unreadable';
    let modsChecked: boolean;

    const put = async (file: string, content: unknown): Promise<void> => {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(
        file,
        typeof content === 'string' ? content : JSON.stringify(content),
      );
    };
    const pluginFile = (name: string, file: string): string =>
      join(home, '.claude', 'plugins', 'cache', name, file);

    beforeEach(async () => {
      base = await realpath(await mkdtemp(join(tmpdir(), 'servers-in-app-')));
      home = join(base, 'home');
      cwd = join(base, 'work');
      refusals = [];
      admissions = [];
      authority = 'ok';
      modsChecked = true;
      const plugins = join(home, '.claude', 'plugins');
      const source = { source: 'github', repo: 'a/b' };
      for (const name of ['tidy', 'broken'])
        await put(pluginFile(name, '.claude-plugin/plugin.json'), { name });
      await put(pluginFile('tidy', '.mcp.json'), {
        mcpServers: { docs: { command: 'run-docs' } },
      });
      await put(pluginFile('broken', '.mcp.json'), '{');
      await put(join(plugins, 'installed_plugins.json'), {
        version: 2,
        plugins: Object.fromEntries(
          ['tidy', 'broken'].map((name) => [
            `${name}@market`,
            [{ scope: 'user', installPath: join(plugins, 'cache', name) }],
          ]),
        ),
      });
      await put(join(plugins, 'known_marketplaces.json'), {
        market: { source, installLocation: join(plugins, 'market') },
      });
      await put(join(plugins, 'market', '.claude-plugin', 'marketplace.json'), {
        name: 'market',
        plugins: ['tidy', 'broken'].map((name) => ({
          name,
          source: `./${name}`,
        })),
      });
      await put(join(home, '.claude', 'settings.json'), {
        extraKnownMarketplaces: { market: { source } },
      });
      await put(join(cwd, '.claude', 'settings.json'), {
        enabledPlugins: { [TIDY]: true, [BROKEN]: true },
      });
      jest.spyOn(claudeRuntimePort, 'claudeRuntimeHostPort').mockReturnValue({
        isFeatureFlagEnabled: () => modsChecked,
        logWarn: () => undefined,
        getDataDir: () => base,
        readPreferencesFileDetailed: () =>
          Promise.resolve({
            authority,
            preferences: {
              ...DEFAULT_PREFERENCES,
              ...(authority === 'ok' && {
                claudeProjectServerAdmissions: admissions,
                claudeProjectServerRefusals: refusals,
              }),
            },
          }),
        resolveAmbientClaudePluginIds,
        readClaudeEnabledPlugins,
      } as never);
    });
    afterEach(async () => {
      jest.restoreAllMocks();
      await rm(base, { recursive: true, force: true });
    });

    const launch = (
      folder = cwd,
    ): Parameters<typeof resolveClaudeModAdmissionContext>[0] => ({
      cwd: folder,
      environment: false,
      home,
      claudeConfigDir: join(home, '.claude'),
    });
    const offIn = async (folder = cwd): Promise<string[]> => {
      const settings = (await resolveClaudeModAdmissionLaunch(launch(folder)))
        ?.settings;
      return Object.keys(settings?.enabledPlugins ?? {}).sort();
    };
    const rules = {
      admissions: [],
      modsDisabled: false,
    };
    const no = (folder = cwd): ClaudeProjectServerRefusal => {
      const [shown] = claudeProjectServersIn(cwd, { HOME: home }, rules);
      if (shown?.pluginId !== TIDY) throw new Error('Expected the question');
      return {
        pluginId: TIDY,
        folder,
        contentDigest: shown.contentDigest,
        refusedAt: '2026-12-28T00:00:00.000Z',
      };
    };

    it('holds beside a plugin that sends the chat to the app, and nothing changes for a plugin nobody answered about', async () => {
      await expect(
        claudeSetupNeedsApp(
          cwd,
          { HOME: home },
          rules,
          {
            startsServers: true,
            fullAccess: true,
            appKeepsMissingPluginsOff: true,
            personIsAsked: true,
            picked: [],
          },
          new AbortController().signal,
        ),
      ).resolves.toBe(true);
      await expect(offIn()).resolves.toEqual([]);
      refusals = [no()];
      await expect(offIn()).resolves.toEqual([TIDY]);
    });

    it('still holds after the files of the plugin changed, and ends with a yes', async () => {
      refusals = [no()];
      await put(pluginFile('tidy', 'run.js'), 'new');
      await expect(offIn()).resolves.toEqual([TIDY]);
      await put(pluginFile('tidy', '.mcp.json'), '{');
      await expect(offIn()).resolves.toEqual([TIDY]);
      const { refusedAt, ...answer } = refusals[0] ?? no();
      admissions = [{ ...answer, admittedAt: refusedAt }];
      refusals = [];
      await expect(offIn()).resolves.toEqual([]);
    });

    it('holds for its own project only, from any folder of it, and not for a plugin the person turned on', async () => {
      refusals = [no(join(base, 'another'))];
      await expect(offIn()).resolves.toEqual([]);
      refusals = [no()];
      execFileSync('git', ['init', '-q', cwd]);
      await mkdir(join(cwd, 'inner'));
      await expect(offIn(join(cwd, 'inner'))).resolves.toEqual([TIDY]);
      await put(join(home, '.claude', 'settings.json'), {
        enabledPlugins: { [TIDY]: true },
      });
      await expect(offIn()).resolves.toEqual([]);
    });

    it('holds while the feature that asks is off or unavailable', async () => {
      modsChecked = false;
      await expect(resolveClaudeModAdmissionContext(launch())).resolves.toBe(
        undefined,
      );
      refusals = [no()];
      await expect(offIn()).resolves.toEqual([TIDY]);
      const resolved = await resolvePlugins(
        { collectionIds: [], skillRefs: [], pluginRefs: [], mcpServerRefs: [] },
        'ws',
        'ws',
        'chat',
        {
          purpose: 'claude-session',
          cwd,
          preferences: DEFAULT_PREFERENCES,
          claudeModAdmissionContext:
            await resolveClaudeModAdmissionContext(launch()),
        },
      );
      expect(resolved.claudeModAdmission).toEqual({
        settings: { enabledPlugins: { [TIDY]: false } },
        skippedMods: [],
      });
    });

    it('holds for a workflow step while the feature that asks is off, in the config folder that was read', async () => {
      modsChecked = false;
      const inStep = async (): Promise<unknown> =>
        resolveStepPlugins(
          { collectionIds: [], skillRefs: [], pluginRefs: [] },
          'ws',
          'ws',
          'step',
          {
            purpose: 'claude-session',
            runtimeDirs: {
              rootDir: join(base, 'step'),
              claudePluginDir: join(base, 'step', 'plugins'),
            },
            claudeModAdmissionContext:
              await resolveClaudeModAdmissionContext(launch()),
            claudeModAdmissionCwd: cwd,
          },
        ).claudeModAdmission;
      await expect(inStep()).resolves.toBeUndefined();
      refusals = [no()];
      await expect(inStep()).resolves.toMatchObject({
        cwd,
        claudeConfigDir: join(home, '.claude'),
        settings: { enabledPlugins: { [TIDY]: false } },
        plugins: [],
        skippedMods: [],
      });
    });

    it('keeps every plugin that only the project turns on off when the answers cannot be read', async () => {
      authority = 'unreadable';
      await put(join(home, '.claude', 'settings.json'), {
        enabledPlugins: { [BROKEN]: true },
      });
      await expect(offIn()).resolves.toEqual([TIDY]);
    });
  });
}
