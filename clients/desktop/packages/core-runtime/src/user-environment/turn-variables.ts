export const CLAUDE_PROVIDER_ENV: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_UNIX_SOCKET',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_VERTEX',
]);

const LENT_CLAUDE_VARIABLES: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
]);

export const isLentClaudeVariable = (name: string): boolean =>
  LENT_CLAUDE_VARIABLES.has(name);

const CLAUDE_PLACE_VARIABLES: ReadonlySet<string> = new Set([
  'CLAUDE_CONFIG_DIR',
  'HOME',
  'USERPROFILE',
]);

export const isClaudeFolderVariable = (name: string): boolean =>
  CLAUDE_PLACE_VARIABLES.has(name.toUpperCase());

export const TURN_PLACE_VARIABLES: readonly string[] = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOMESHARE',
];

export const isClaudePluginFolders = (name: string): boolean =>
  name.toUpperCase() === 'CLAUDE_CODE_PLUGIN_DIRS';

const CODEX_HOME_VARIABLES: ReadonlySet<string> = new Set([
  'CODEX_HOME',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOMESHARE',
]);

export const isCodexHomeVariable = (name: string): boolean =>
  CODEX_HOME_VARIABLES.has(name.toUpperCase());

const CODEX_SIGN_IN_VARIABLES: ReadonlySet<string> = new Set([
  'CHATGPT_ACCOUNT_ID',
  'CODEX_ACCESS_TOKEN',
  'CODEX_AGENT_IDENTITY_AUTHAPI_BASE_URL',
  'CODEX_AGENT_IDENTITY_JWKS_BASE_URL',
  'CODEX_API_KEY',
  'CODEX_APP_SERVER_CHATGPT_BASE_URL',
  'CODEX_APP_SERVER_LOGIN_CLIENT_ID',
  'CODEX_APP_SERVER_LOGIN_ISSUER',
  'CODEX_AUTHAPI_BASE_URL',
  'CODEX_REFRESH_TOKEN_URL_OVERRIDE',
  'CODEX_REVOKE_TOKEN_URL_OVERRIDE',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_FEDERATION_RULE_ID',
  'OPENAI_IDENTITY_TOKEN_FILE',
  'OPENAI_IDENTITY_TOKEN_SOURCE',
  'OPENAI_ORGANIZATION',
  'OPENAI_PROJECT',
  'OPENAI_SPIFFE_AUDIENCE',
  'OPENAI_SPIFFE_ID',
  'OPENAI_WORKLOAD_IDENTITY_CONTEXT',
]);

export const isCodexSignInVariable = (name: string): boolean =>
  CODEX_SIGN_IN_VARIABLES.has(name.toUpperCase());

const WITHHELD = {
  claude: new Set([
    'PATH',
    ...CLAUDE_PLACE_VARIABLES,
    ...CLAUDE_PROVIDER_ENV,
    'CLAUDE_CODE_PLUGIN_DIRS',
  ]),
  codex: new Set([
    ...TURN_PLACE_VARIABLES,
    ...CODEX_SIGN_IN_VARIABLES,
    'CODEX_CONNECTORS_TOKEN',
    'CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN',
    'CODEX_EXEC_SERVER_NOISE_CHATGPT_ACCOUNT_ID',
    'CODEX_EXEC_SERVER_NOISE_ENVIRONMENT_ID',
    'CODEX_EXEC_SERVER_NOISE_REGISTRY_URL',
    'CODEX_EXEC_SERVER_URL',
    'CODEX_GUARDIAN_DECISIONS_API_KEY',
    'CODEX_HOME',
    'CODEX_OSS_BASE_URL',
    'CODEX_OSS_PORT',
  ]),
  cursor: new Set([
    ...TURN_PLACE_VARIABLES,
    'PROGRAMDATA',
    'BASHOPTS',
    'BASH_ENV',
    'ENV',
    'GCONV_PATH',
    'GLIBC_TUNABLES',
    'PS4',
    'SHELLOPTS',
  ]),
} as const satisfies Record<string, ReadonlySet<string>>;

const CURSOR_WITHHELD_FAMILIES = /^(?:LD|DYLD|BASH_FUNC)_/;

export type TurnVariablesAgent = keyof typeof WITHHELD;

export function turnWithholdsVariable(
  agent: TurnVariablesAgent,
  name: string,
): boolean {
  const upper = name.toUpperCase();
  return (
    WITHHELD[agent].has(upper) ||
    (agent === 'cursor' && CURSOR_WITHHELD_FAMILIES.test(upper))
  );
}

export const takesNoVariables = (agent: string | null | undefined): boolean =>
  agent === 'antigravity';

export function turnGetsVariables(
  agent: string | null | undefined,
  names: readonly string[],
): boolean {
  return (
    names.length === 0 ||
    takesNoVariables(agent) ||
    ((agent === 'claude' || agent === 'codex' || agent === 'cursor') &&
      !names.some((name) => turnWithholdsVariable(agent, name)))
  );
}

export const TURN_VARIABLES_UNREADABLE =
  "This message wasn't sent, because the environment variables from your Settings couldn't be read. Send it again in a moment. If it keeps happening, restart the app.";

export const TURN_VARIABLES_WITHHELD =
  "This message wasn't sent, because your Settings give agents an environment variable that the Workflow Assistant can't use, such as a sign-in, an endpoint or a home folder. Remove it from the variables for agents, then send again.";

export const CODEX_HOME_REFUSAL =
  "This message wasn't sent, because your Settings give agents a home folder, such as HOME or CODEX_HOME, and Codex can't start with one. Remove it from the variables for agents, then send again.";

export const CODEX_SETTINGS_UNREAD =
  "This message wasn't sent, because your Codex settings couldn't be read. Send it again in a moment. If it keeps happening, check your Codex config file.";

export const ORGANIZATION_KEY_REFUSAL =
  "This message wasn't sent, because your own API key can't pay for an organization's chat. Choose another model or provider for this chat, then send again.";
