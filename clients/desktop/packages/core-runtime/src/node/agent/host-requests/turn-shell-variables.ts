import {
  CANOPY_HOST_EXECUTION_LIMITS,
  CORE_HOOK_QUEUE_LEFT_OUT_LIMITS,
  WORKER_AGENT_TURN_SHELL_EXTRA_NAMES_MAX,
  WORKER_AGENT_TURN_SHELL_NAME,
  WORKER_AGENT_TURN_SHELL_VALUE_MAX,
} from '@canopy/protocol/canopy-core';

export const OWNER_SHELL_VARIABLES_OUTDATED =
  "This version of the desktop app can't pass on shell variables. Update the app.";

const PROXY_VARIABLES = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
] as const;

export const TURN_SHELL_VARIABLES: readonly string[] = [
  'SSH_AUTH_SOCK',
  ...PROXY_VARIABLES,
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_PROFILE',
  'AWS_DEFAULT_PROFILE',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CA_BUNDLE',
  'AWS_ROLE_ARN',
  'AWS_ROLE_SESSION_NAME',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
];

const GITHUB_TOKEN_VARIABLES: readonly string[] = ['GITHUB_TOKEN', 'GH_TOKEN'];

export const HOOK_SHELL_VARIABLES: readonly string[] = [
  ...TURN_SHELL_VARIABLES.filter(
    (name) => !GITHUB_TOKEN_VARIABLES.includes(name),
  ),
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
];

export interface HookShellVariables {
  readonly variables: Readonly<Record<string, string>>;
  readonly leftOut: readonly string[];
}

export function isCoreDaemonHookVariable(
  name: string,
  brandEnvPrefixes: readonly string[],
  windows: boolean,
): boolean {
  const upper = name.toUpperCase();
  const key = windows ? upper : name;
  return (
    key === 'PATH' ||
    GITHUB_TOKEN_VARIABLES.includes(upper) ||
    brandEnvPrefixes.some((prefix) => key.startsWith(`${prefix}_`))
  );
}

export function hookShellVariables(
  source: Readonly<Record<string, string | undefined>>,
  brandEnvPrefixes: readonly string[],
  windows: boolean,
): HookShellVariables {
  const found = Object.entries(source)
    .flatMap(([name, value]) =>
      value === undefined ||
      value.includes('\0') ||
      name === '' ||
      name.includes('=') ||
      name.includes('\0') ||
      isCoreDaemonHookVariable(name, brandEnvPrefixes, windows)
        ? []
        : [
            {
              name,
              value,
              bytes: Buffer.byteLength(name) + Buffer.byteLength(value) + 2,
            },
          ],
    )
    .sort((left, right) => left.bytes - right.bytes);
  const variables: Record<string, string> = {};
  const leftOut: string[] = [];
  let count = 0;
  let total = 0;
  for (const { name, value, bytes } of found) {
    count += 1;
    total += bytes;
    if (
      count <= CANOPY_HOST_EXECUTION_LIMITS.entries &&
      total <= CANOPY_HOST_EXECUTION_LIMITS.bytes
    )
      variables[name] = value;
    else
      leftOut.push(name.slice(0, CORE_HOOK_QUEUE_LEFT_OUT_LIMITS.nameLength));
  }
  return {
    variables,
    leftOut: leftOut.slice(0, CORE_HOOK_QUEUE_LEFT_OUT_LIMITS.names),
  };
}

const REFUSED_PREFIXES: readonly string[] = [
  'ANTHROPIC_',
  'BEDROCK_',
  'BUN_',
  'CANOPY_',
  'CHATGPT_',
  'CLAUDE',
  'CLOUD_ML_',
  'CODEX_',
  'DYLD_',
  'ELECTRON_',
  'GIT_CONFIG',
  'LD_',
  'NPM_CONFIG_',
  'OPENAI_',
  'VERTEX_',
];

const REFUSED_NAMES: ReadonlySet<string> = new Set([
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_ENDPOINT_URL',
  'AWS_ENDPOINT_URL_BEDROCK',
  'AWS_ENDPOINT_URL_BEDROCK_RUNTIME',
  'AWS_PAGER',
  'BASH_ENV',
  'BASHOPTS',
  'ENV',
  'GIT_ASKPASS',
  'GIT_EXEC_PATH',
  'GIT_EXTERNAL_DIFF',
  'GIT_PROXY_COMMAND',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_TEMPLATE_DIR',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOMESHARE',
  'JAVA_TOOL_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_REPL_EXTERNAL_MODULE',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'PATH',
  'PERL5DB',
  'PERL5LIB',
  'PERL5OPT',
  'PROMPT_COMMAND',
  'PS4',
  'PYTHONHOME',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'RUBYLIB',
  'RUBYOPT',
  'SHELLOPTS',
  'SSH_ASKPASS',
  'USERPROFILE',
  'ZDOTDIR',
  '_JAVA_OPTIONS',
]);

export function mayPassShellVariable(
  name: string,
  refusedPrefixes: readonly string[],
  brandEnvPrefixes: readonly string[],
): boolean {
  const upper = name.toUpperCase();
  return (
    WORKER_AGENT_TURN_SHELL_NAME.test(name) &&
    !REFUSED_NAMES.has(upper) &&
    ![
      ...refusedPrefixes,
      ...brandEnvPrefixes.map((prefix) => `${prefix.toUpperCase()}_`),
    ].some((prefix) => upper.startsWith(prefix))
  );
}

export function askableShellVariables(
  names: readonly string[],
  brandEnvPrefixes: readonly string[],
): string[] {
  return [...new Set(names)]
    .filter((name) =>
      mayPassShellVariable(name, REFUSED_PREFIXES, brandEnvPrefixes),
    )
    .slice(0, WORKER_AGENT_TURN_SHELL_EXTRA_NAMES_MAX);
}

function isUsable(name: string, value: string): boolean {
  if (value.length > WORKER_AGENT_TURN_SHELL_VALUE_MAX) return false;
  if (!/_PROXY$/i.test(name)) return true;
  const tabs = /^NO_PROXY$/i.test(name);
  return Array.from(value).every(
    (each) => (each >= ' ' && each !== '\x7f') || (tabs && each === '\t'),
  );
}

export function pickShellVariables(
  source: Readonly<Record<string, string | undefined>>,
  names: readonly string[],
  windows: boolean,
): { readonly picked: Record<string, string>; readonly unusable: string[] } {
  const wanted = new Map<string, string>();
  for (const name of names) {
    const key = windows ? name.toUpperCase() : name;
    if (!wanted.has(key)) wanted.set(key, name);
  }
  const picked: Record<string, string> = {};
  const unusable: string[] = [];
  for (const [key, value] of Object.entries(source)) {
    const name = wanted.get(windows ? key.toUpperCase() : key);
    if (name === undefined || value === undefined || name in picked) continue;
    if (isUsable(name, value)) picked[name] = value;
    else unusable.push(name);
  }
  return { picked, unusable };
}
