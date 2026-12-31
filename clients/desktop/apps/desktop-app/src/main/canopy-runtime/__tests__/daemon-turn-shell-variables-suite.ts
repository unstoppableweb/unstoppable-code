import type * as HostRequests from '@canopy/core-runtime/node/agent/host-requests';
import { CanopyChildEnvironmentSchema } from '@canopy/protocol/canopy-core';
import type * as ConfigPathsModule from '@canopy/execution-engine/pipelines/config-paths';
import type * as DaemonOpenCodeSignInModule from '../daemon-opencode-sign-in';
import type * as DaemonTurnShellVariablesModule from '../daemon-turn-shell-variables';

const LOGGING = '../../lib/main-process-logging';
const CONFIG_PATHS = '@canopy/execution-engine/pipelines/config-paths';

export function registerDaemonTurnShellVariablesSuite(): void {
  describe('CAN-9909: the shell variables the app gives a turn core-daemon runs', () => {
    const KEY = 'app-shell-secret-canary';
    let shell: Record<string, string | undefined>;
    const enhanced = jest.fn(() => shell);
    const warned = jest.fn();
    let module: typeof DaemonTurnShellVariablesModule;

    beforeEach(() => {
      enhanced.mockClear();
      warned.mockClear();
      jest.doMock(LOGGING, () => ({ logMainProcessWarn: warned }));
      jest.doMock(CONFIG_PATHS, () => ({ getEnhancedEnv: enhanced }));
      jest.isolateModules(() => {
        module = jest.requireActual('../daemon-turn-shell-variables');
      });
    });
    afterEach(() => {
      jest.dontMock(CONFIG_PATHS);
      jest.dontMock(LOGGING);
    });

    it('gives an older core-daemon the SSH agent, the cloud account and the language for a hook, but no GitHub token and nothing unlisted', () => {
      shell = {
        SSH_AUTH_SOCK: '/run/agent',
        AWS_PROFILE: 'work',
        LANG: 'de_DE.UTF-8',
        LC_ALL: 'C',
        HTTPS_PROXY: `http://${KEY}\n.test`,
        GITHUB_TOKEN: KEY,
        GH_TOKEN: KEY,
        PATH: '/elsewhere',
        NODE_OPTIONS: '--require /elsewhere.js',
        OTHER: KEY,
      };
      expect(module.shellVariablesForDaemonHook(false)).toEqual({
        variables: {
          SSH_AUTH_SOCK: '/run/agent',
          AWS_PROFILE: 'work',
          LANG: 'de_DE.UTF-8',
          LC_ALL: 'C',
        },
        leftOut: [],
      });
      expect(enhanced).toHaveBeenCalledWith({
        includeCanopySecrets: false,
        environment: false,
      });
      const logged = JSON.stringify(warned.mock.calls);
      expect(logged).toContain('HTTPS_PROXY');
      expect(logged).not.toContain(KEY);
    });

    it('gives a hook its whole environment without PATH, GitHub tokens and internal names, and names what is over the limit', () => {
      const given = {
        FOO: 'custom',
        EMPTY: '',
        NODE_OPTIONS: '--no-warnings',
        'ProgramFiles(x86)': 'C:\\Programs',
        LONG: 'x'.repeat(200 * 1024),
      };
      const own = {
        PATH: '/elsewhere',
        GITHUB_TOKEN: KEY,
        GH_TOKEN: KEY,
        CANOPY_DATA_DIR: '/elsewhere',
      };
      shell = {
        ...given,
        ...own,
        UNSET: undefined,
        BIG_FOO: KEY.repeat(9_000),
      };
      const answer = module.shellVariablesForDaemonHook(true);
      expect(answer).toEqual({ variables: given, leftOut: ['BIG_FOO'] });
      expect(CanopyChildEnvironmentSchema.parse(answer.variables)).toEqual(
        given,
      );
      expect(enhanced).toHaveBeenCalledWith({
        includeCanopySecrets: false,
        environment: false,
      });
      expect(JSON.stringify([answer, warned.mock.calls])).not.toContain(KEY);

      shell = Object.fromEntries(
        Array.from({ length: 1_025 }, (_, index) => [
          `FOO_${index}`,
          index === 7 ? 'longest' : '',
        ]),
      );
      const many = module.shellVariablesForDaemonHook(true);
      expect(Object.keys(many.variables)).toHaveLength(1_024);
      expect(many.leftOut).toEqual(['FOO_7']);
    });

    it('leaves out the names core-daemon sets itself without case on Windows', () => {
      const { hookShellVariables } = jest.requireActual<typeof HostRequests>(
        '@canopy/core-runtime/node/agent/host-requests',
      );
      const names = { Path: KEY, Gh_Token: KEY, Canopy_Data_Dir: KEY };
      const kept = { foo: 'custom', 'ProgramFiles(x86)': 'C:\\Programs' };
      expect(
        hookShellVariables({ ...names, ...kept }, ['CANOPY'], true),
      ).toEqual({ variables: kept, leftOut: [] });
    });

    it('sends the listed names and nothing else, without the Settings values and the saved token', () => {
      shell = {
        AWS_PROFILE: 'work',
        GITHUB_TOKEN: KEY,
        SSL_CERT_DIR: '',
        ANTHROPIC_API_KEY: KEY,
        AWS_BEARER_TOKEN_BEDROCK: KEY,
        NODE_OPTIONS: '--require /elsewhere.js',
        OTHER: KEY,
      };
      expect(module.shellVariablesForDaemonTurn({})).toEqual({
        variables: { AWS_PROFILE: 'work', GITHUB_TOKEN: KEY, SSL_CERT_DIR: '' },
        forMcpServers: {},
        unusable: [],
      });
      expect(enhanced).toHaveBeenCalledWith({
        includeCanopySecrets: false,
        environment: false,
      });
    });

    it('sends the names of an MCP server apart from the others, and refuses the dangerous ones by itself', () => {
      const refused = [
        'ANTHROPIC_API_KEY',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'CANOPY_DATA_DIR',
        'LD_PRELOAD',
        'DYLD_INSERT_LIBRARIES',
        'NODE_OPTIONS',
        'node_options',
        'AWS_BEARER_TOKEN_BEDROCK',
      ];
      shell = {
        TRACKER_KEY: KEY,
        ...Object.fromEntries(refused.map((name) => [name, KEY])),
      };
      expect(
        module.shellVariablesForDaemonTurn({
          mcpServerNames: ['TRACKER_KEY', 'NOT_SET', ...refused],
        }),
      ).toEqual({
        variables: {},
        forMcpServers: { TRACKER_KEY: KEY },
        unusable: [],
      });
    });

    it('CAN-9912 sends only requested wide OpenCode keys with Windows case folding', () => {
      const { pickOpenCodeSignInVariables } = jest.requireActual<
        typeof HostRequests
      >('@canopy/core-runtime/node/agent/host-requests');
      const vars = {
        cf_aig_token: KEY,
        Snowflake_Cortex_Token: KEY,
        HF_TOKEN: KEY,
        gh_token: KEY,
        GITHUB_TOKEN: KEY,
      };
      const names = [
        'CF_AIG_TOKEN',
        'SNOWFLAKE_CORTEX_TOKEN',
        'GH_TOKEN',
        'GITHUB_TOKEN',
      ];
      expect(pickOpenCodeSignInVariables(vars, names, [], true)).toEqual({
        CF_AIG_TOKEN: KEY,
        SNOWFLAKE_CORTEX_TOKEN: KEY,
      });
      expect(pickOpenCodeSignInVariables(vars, names, [], false)).toEqual({});
    });

    it('gives OpenCode the keys it signs in with, and never the cloud and Git accounts or dangerous names', () => {
      const refused = [
        'AWS_ACCESS_KEY_ID',
        'AWS_SECRET_ACCESS_KEY',
        'CANOPY_DATA_DIR',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'GITHUB_TOKEN',
        'LD_PRELOAD',
        'NODE_OPTIONS',
        'OPENCODE_CONFIG',
        'PATH',
      ];
      const given = {
        ANTHROPIC_API_KEY: KEY,
        ANTHROPIC_BASE_URL: 'https://models.test',
        AWS_BEARER_TOKEN_BEDROCK: KEY,
        GROQ_API_KEY: KEY,
        HF_TOKEN: KEY,
        MY_OWN_LOGIN: KEY,
        OPENROUTER_API_KEY: KEY,
      };
      shell = {
        ...given,
        NOT_ASKED: KEY,
        ...Object.fromEntries(refused.map((name) => [name, KEY])),
      };
      let signIn: typeof DaemonOpenCodeSignInModule | undefined;
      jest.isolateModules(() => {
        signIn = jest.requireActual('../daemon-opencode-sign-in');
      });
      const dangerous = refused.filter((name) => !name.startsWith('AWS_'));
      expect(
        signIn?.openCodeSignInForDaemon([
          'MY_OWN_LOGIN',
          'HF_TOKEN',
          ...dangerous,
        ]),
      ).toEqual(given);
      expect(enhanced).toHaveBeenCalledWith({
        includeCanopySecrets: false,
        environment: false,
      });
    });

    it('names a listed variable it cannot pass on, and never shows its value', () => {
      shell = {
        AWS_PROFILE: 'work',
        AWS_SESSION_TOKEN: KEY.repeat(2_000),
        HTTPS_PROXY: `http://${KEY}\n.test`,
      };
      const answer = module.shellVariablesForDaemonTurn({});
      expect(answer).toEqual({
        variables: { AWS_PROFILE: 'work' },
        forMcpServers: {},
        unusable: ['AWS_SESSION_TOKEN', 'HTTPS_PROXY'],
      });
      expect(JSON.stringify(answer)).not.toContain(KEY);
    });

    it('in the app a saved GitHub token wins over Settings, and Settings over the shell, each name on its own', () => {
      const names = ['GITHUB_TOKEN', 'GH_TOKEN', 'AWS_PROFILE'] as const;
      const before = names.map((name) => [name, process.env[name]] as const);
      for (const name of names) process.env[name] = 'shell';
      try {
        jest.isolateModules(() => {
          const paths =
            jest.requireActual<typeof ConfigPathsModule>(CONFIG_PATHS);
          const given = (): unknown => {
            const env = paths.getEnhancedEnv({
              environment: { runtime: 'agent' },
            });
            return names.map((name) => env[name]);
          };
          paths.registerSecretsEnvInjector(() => ({}));
          paths.registerUserEnvironmentInjector(() => ({}));
          expect(given()).toEqual(['shell', 'shell', 'shell']);
          paths.registerSecretsEnvInjector(() => ({ GH_TOKEN: 'saved' }));
          expect(given()).toEqual(['shell', 'saved', 'shell']);
          paths.registerUserEnvironmentInjector(() => ({
            GITHUB_TOKEN: 'settings',
            GH_TOKEN: 'settings',
            AWS_PROFILE: 'settings',
          }));
          expect(given()).toEqual(['settings', 'saved', 'settings']);
          paths.registerSecretsEnvInjector(() => ({}));
          expect(given()).toEqual(['settings', 'settings', 'settings']);
        });
      } finally {
        for (const [name, value] of before)
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
      }
    });
  });
}
