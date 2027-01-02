import { constants } from 'node:fs';
import { access, mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import {
  connectAcp,
  type AcpClient,
  type AcpClientOptions,
} from '@canopy/desktop-shared/node/acp';
import type { ProviderProcessOwner } from '@canopy/desktop-shared/node/provider-process/spawn';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import type {
  ProviderProcessCleanup,
  ProviderProcessSpawner,
} from '../provider-process/spawn';

import {
  windowsPowerShellArguments,
  windowsPowerShellExecutable,
} from './windows-powershell';
import { ANTIGRAVITY_RUNTIME_VERSION } from './runtime-metadata';
import {
  antigravityExecutableIdentityForLaunch,
  verifyAntigravityExecutable,
} from './runtime-integrity';
import {
  assertAntigravityWorkspaceConfigurationIsolated,
  writesAntigravityProfile,
} from './workspace-configuration';
import {
  antigravityNativeOperation,
  isRoutedAntigravityMcpCall,
} from './tool-approval';
import {
  antigravityEnvironment,
  resolveAntigravityExecutable,
} from './runtime-resolution';
export {
  antigravityEnvironment,
  resolveAntigravityExecutable,
} from './runtime-resolution';
export { ANTIGRAVITY_RUNTIME_VERSION } from './runtime-metadata';

export function antigravityProfileDirectory(): string {
  return join(getCanopyDataDir(), 'antigravity');
}

async function replacePrivateFile(
  file: string,
  contents: string,
): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, contents, { mode: 0o600, flag: 'wx' });
  await rename(temporary, file);
}

const MCP_SERVERS_ENV = brandEnvName('ANTIGRAVITY_MCP_SERVERS');

function antigravityToolGateHeader(bash: string): string[] {
  return [
    `#!${bash}`,
    'LC_ALL=C',
    'input=',
    "if IFS= read -r -d '' input; then",
    `  printf '%s\\n' '{"decision":"deny","reason":"This tool is unavailable in this app."}' || exit 1`,
    '  exit 0',
    'fi',
  ];
}

const ANTIGRAVITY_DARWIN_TOOL_NAME = [
  'type=$(printf \'%s\' "$input" | /usr/bin/plutil -type toolCall.name - 2>/dev/null) || type=',
  'name=',
  'if [ "$type" = string ]; then',
  '  name=$(printf \'%s\' "$input" | /usr/bin/plutil -extract toolCall.name raw -o - - 2>/dev/null && printf .) || name=',
  '  name=${name%.}',
  "  name=${name%$'\\n'}",
  'fi',
];

const ANTIGRAVITY_LINUX_TOOL_NAME_AWK = String.raw`
function fail() { bad = 1; exit }
function str(t) { return length(t) >= 2 && t ~ /^".*"$/ }
function scalar(t,  u) {
  if (str(t)) {
    if (t ~ /[\001-\037]/) return 0
    u = substr(t, 2, length(t) - 2)
    gsub(/\\(["\\\/bfnrt]|u[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f])/, "", u)
    return index(u, "\\") == 0
  }
  return t == "true" || t == "false" || t == "null" ||
    t ~ /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/
}
function closed() { d--; st = d ? "comma" : "end" }
function value(t,  role) {
  role = ""
  if (d == 1 && key[1] == "toolCall") role = "tool"
  else if (d == 2 && tool[2] && key[2] == "name") role = "name"
  if (t == "{" || t == "[") {
    if (d == 0 && t != "{") fail()
    d++
    kind[d] = t
    tool[d] = role == "tool" && t == "{"
    key[d] = ""
    st = t == "{" ? "key_or_end" : "value_or_end"
    return
  }
  if (d == 0 || !scalar(t)) fail()
  if (role == "name" && str(t) && index(t, "\\") == 0)
    name = substr(t, 2, length(t) - 2)
  st = "comma"
}
BEGIN { st = "value"; d = 0; name = "" }
/^[ \t\r]+$/ { next }
{
  t = $0
  if (st == "end") fail()
  if (st == "value") value(t)
  else if (st == "value_or_end") { if (t == "]") closed(); else value(t) }
  else if (st == "key" || st == "key_or_end") {
    if (st == "key_or_end" && t == "}") { closed(); next }
    if (!str(t) || !scalar(t)) fail()
    key[d] = substr(t, 2, length(t) - 2)
    if ((d == 1 || tool[d]) && index(key[d], "\\")) fail()
    if (d == 1 && key[d] == "toolCall" && ++calls > 1) fail()
    if (d == 2 && tool[d] && key[d] == "name" && ++names > 1) fail()
    st = "colon"
  }
  else if (st == "colon") { if (t != ":") fail(); st = "value" }
  else if (st == "comma") {
    if (t == ",") st = kind[d] == "{" ? "key" : "value"
    else if ((t == "}" && kind[d] == "{") || (t == "]" && kind[d] == "[")) closed()
    else fail()
  }
}
END { if (!bad && st == "end") printf "%s", name }
`;

function antigravityLinuxToolName(tools: AntigravityHookTools): string[] {
  return [
    `name=$(printf '%s' "$input" | exec -c ${tools.grep} -a -o -E '"([^"\\\\]|\\\\.)*"|[][{}:,]|[^][{}:,"[:space:]]+|[[:space:]]+|.' | exec -c ${tools.awk} '${ANTIGRAVITY_LINUX_TOOL_NAME_AWK}' 2>/dev/null) || name=`,
  ];
}

const ANTIGRAVITY_TOOL_GATE_DECISION = [
  'case "$name" in *[[:cntrl:]]*) name= ;; esac',
  'decision=deny',
  'case "$name" in',
  '  read_file|write_file|run_command) decision=force_ask ;;',
  '  mcp_?*)',
  '    while IFS= read -r server; do',
  '      case "$server" in \'\'|*[!A-Za-z0-9_-]*) continue ;; esac',
  '      case "$name" in "mcp_${server}_"?*) decision=force_ask ;; esac',
  `    done <<< "\${${MCP_SERVERS_ENV}-}" ;;`,
  'esac',
  'if [ "$decision" = force_ask ]; then',
  `  printf '%s\\n' '{"decision":"force_ask"}' || exit 1`,
  'else',
  `  printf '%s\\n' '{"decision":"deny","reason":"This tool is unavailable in this app."}' || exit 1`,
  'fi',
  '',
];

export interface AntigravityHookTools {
  readonly bash: string;
  readonly grep: string;
  readonly awk: string;
}

const ANTIGRAVITY_SYSTEM_HOOK_TOOLS: AntigravityHookTools = {
  bash: '/bin/bash',
  grep: '/usr/bin/grep',
  awk: '/usr/bin/awk',
};

export const ANTIGRAVITY_LINUX_HOOK_TOOL_PATHS: {
  readonly [Tool in keyof AntigravityHookTools]: readonly string[];
} = {
  bash: ['/bin/bash', '/usr/bin/bash'],
  grep: ['/usr/bin/grep', '/bin/grep'],
  awk: ['/usr/bin/awk', '/bin/awk'],
};

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveAntigravityHookTools(
  platform: string = hostPlatformOperatingSystem(),
  usable: (file: string) => Promise<boolean> = isExecutableFile,
): Promise<AntigravityHookTools> {
  if (platform !== 'linux') return ANTIGRAVITY_SYSTEM_HOOK_TOOLS;
  const pick = async (tool: keyof AntigravityHookTools): Promise<string> => {
    const candidates = ANTIGRAVITY_LINUX_HOOK_TOOL_PATHS[tool];
    for (const candidate of candidates)
      if (await usable(candidate)) return candidate;
    throw new Error(
      `Google chats need ${tool}, which wasn't found at ${candidates.join(' or ')}. Install it, then try again.`,
    );
  };
  return {
    bash: await pick('bash'),
    grep: await pick('grep'),
    awk: await pick('awk'),
  };
}

export function antigravityToolGateScript(
  platform: string = hostPlatformOperatingSystem(),
  tools: AntigravityHookTools = ANTIGRAVITY_SYSTEM_HOOK_TOOLS,
): string {
  const linux = platform === 'linux';
  return [
    ...antigravityToolGateHeader(
      linux ? tools.bash : ANTIGRAVITY_SYSTEM_HOOK_TOOLS.bash,
    ),
    ...(linux ? antigravityLinuxToolName(tools) : ANTIGRAVITY_DARWIN_TOOL_NAME),
    ...ANTIGRAVITY_TOOL_GATE_DECISION,
  ].join('\n');
}

const TOOL_GATE_DENY =
  '{"decision":"deny","reason":"This tool is unavailable in this app."}';

const ANTIGRAVITY_WINDOWS_TOOL_GATE_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  `$deny='${TOOL_GATE_DENY}'`,
  '$out=$deny',
  'try{',
  '$stdin=[Console]::OpenStandardInput()',
  '$buffer=[IO.MemoryStream]::new()',
  '$stdin.CopyTo($buffer)',
  '$text=[Text.UTF8Encoding]::new($false,$true).GetString($buffer.ToArray())',
  'if($text.Length -gt 0 -and $text[0] -ne [char]0xfeff -and $text.IndexOf([char]0) -lt 0){',
  '$root=[Windows.Data.Json.JsonObject,Windows.Data.Json,ContentType=WindowsRuntime]::Parse($text)',
  "$name=$root.GetNamedObject('toolCall').GetNamedString('name')",
  'if($name -is [string]){',
  '$clean=$true',
  'foreach($c in $name.ToCharArray()){if([int]$c -lt 32 -or [int]$c -eq 127){$clean=$false}}',
  'if($clean){',
  '$ask=$false',
  "if($name.Equals('read_file',[StringComparison]::Ordinal) -or $name.Equals('run_command',[StringComparison]::Ordinal)){$ask=$true}",
  "elseif($name.StartsWith('mcp_',[StringComparison]::Ordinal)){",
  `$routed=[Environment]::GetEnvironmentVariable('${MCP_SERVERS_ENV}')`,
  'if($routed){foreach($server in $routed.Split([char]10)){',
  "if($server -cmatch '^[A-Za-z0-9_-]+$'){",
  "$prefix='mcp_'+$server+'_'",
  'if($name.Length -gt $prefix.Length -and $name.StartsWith($prefix,[StringComparison]::Ordinal)){$ask=$true}}}}}',
  'if($ask){$out=\'{"decision":"force_ask"}\'}',
  '}}}',
  '}catch{$out=$deny}',
  'try{',
  '$bytes=[Text.Encoding]::ASCII.GetBytes($out+[char]10)',
  '$stdout=[Console]::OpenStandardOutput()',
  'if($stdout -eq [IO.Stream]::Null){exit 1}',
  '$stdout.Write($bytes,0,$bytes.Length)',
  '$stdout.Flush()',
  '}catch{exit 1}',
  'exit 0',
].join('\n');

const CMD_COMMAND_LINE_LIMIT = 8000;

export function antigravityWindowsToolGateCommand(): string {
  const command = [
    windowsPowerShellExecutable(),
    ...windowsPowerShellArguments(ANTIGRAVITY_WINDOWS_TOOL_GATE_SCRIPT),
  ].join(' ');
  if (
    command.length > CMD_COMMAND_LINE_LIMIT ||
    !/^[A-Za-z0-9 :\\_.+/=-]+$/.test(command)
  )
    throw new Error("Google chats can't start their approval check.");
  return command;
}

export const ANTIGRAVITY_AGENT_NAME = 'canopy';

function antigravityAgentDefinition(tools: string): string {
  return [
    '---',
    `name: ${ANTIGRAVITY_AGENT_NAME}`,
    'description: App session agent',
    'mainAgent: true',
    'subagent: false',
    'inheritCustomizations: false',
    'excludeDefaultComponents: true',
    `tools: [${tools}]`,
    '---',
    '# Session agent',
    '',
    'You work for the user inside the app. Work only in the workspace roots this',
    'session names, and keep every read, write and command inside them.',
    '',
    'Every file read, file write and command goes through the app for approval.',
    'If a call is denied, tell the user it was denied and why, if a reason was',
    'given. Do not retry it, and do not reach the same result another way.',
    '',
    "MCP tools this session provides are the app's own tools. Use them under",
    'the same rules.',
    '',
    'In plan mode, make no edits and run no commands. Answer with the plan.',
    '',
    'If a tool you need is unavailable, say which one and stop.',
    '',
  ].join('\n');
}

export const ANTIGRAVITY_AGENT_DEFINITION = antigravityAgentDefinition(
  'read_file, write_file, run_command',
);
const WINDOWS_AGENT_DEFINITION = antigravityAgentDefinition(
  'read_file, run_command',
);

export function antigravityAgentPath(profile: string): string {
  return join(profile, 'config', 'agents', `${ANTIGRAVITY_AGENT_NAME}.md`);
}

function antigravityMcpServerList(names: readonly string[] = []): string {
  const seen = new Set<string>();
  for (const name of names) {
    if (!/^[A-Za-z0-9_-]+$/.test(name))
      throw new Error(
        `Google chats can't use the MCP server name ${JSON.stringify(name)}.`,
      );
    if (seen.has(name))
      throw new Error("Google chats can't use the same MCP server twice.");
    seen.add(name);
  }
  return names.join('\n');
}

export function assertAntigravityMcpServersRouted(
  servers: readonly { name: string }[],
  routed: readonly string[],
): void {
  antigravityMcpServerList(routed);
  const left = servers.map((server) => server.name).sort();
  const right = [...routed].sort();
  if (
    left.length !== right.length ||
    left.some((name, index) => name !== right[index])
  )
    throw new Error(
      "Google chats couldn't start this turn because its MCP servers didn't match.",
    );
}

export async function prepareAntigravityProfile(
  profile = antigravityProfileDirectory(),
): Promise<string> {
  const platform = hostPlatformOperatingSystem();
  const tools = await resolveAntigravityHookTools(platform);
  const config = join(profile, 'config');
  await mkdir(config, { recursive: true, mode: 0o700 });
  let hook: { command: string; timeout: number };
  if (platform === 'win32') {
    hook = { command: antigravityWindowsToolGateCommand(), timeout: 30 };
  } else {
    const script = join(profile, 'approval-hook.sh');
    await replacePrivateFile(
      script,
      antigravityToolGateScript(platform, tools),
    );
    const quote = (value: string): string => {
      return `'${value.replace(/'/g, `'"'"'`)}'`;
    };
    hook = { command: `${tools.bash} -p ${quote(script)}`, timeout: 10 };
  }
  await replacePrivateFile(
    join(config, 'hooks.json'),
    JSON.stringify({
      'canopy-approval': {
        PreToolUse: [
          {
            matcher: '.*',
            hooks: [{ type: 'command', ...hook }],
          },
        ],
      },
    }),
  );
  await replacePrivateFile(
    join(config, 'mcp_config.json'),
    JSON.stringify({ mcpServers: {} }),
  );
  const agent = antigravityAgentPath(profile);
  await mkdir(dirname(agent), { recursive: true, mode: 0o700 });
  await replacePrivateFile(
    agent,
    platform === 'win32'
      ? WINDOWS_AGENT_DEFINITION
      : ANTIGRAVITY_AGENT_DEFINITION,
  );
  return profile;
}

export function antigravityArguments(profile: string): string[] {
  return [
    'acp',
    '--gemini-dir',
    profile,
    '--disable-telemetry',
    '--include-default-customizations=false',
    '--process-per-session',
    '--agent',
    ANTIGRAVITY_AGENT_NAME,
  ];
}

export interface AntigravityRuntime {
  client: AcpClient;
  executable?: string;
  executableIdentity?: string;
  close(): Promise<void>;
  descendantCleanup?(): Promise<ProviderProcessCleanup | undefined>;
}

export async function openAntigravityRuntime(input: {
  cwd: string;
  profile?: string;
  spawnProcess: ProviderProcessSpawner;
  assertEnabled?: () => void | Promise<void>;
  signal?: AbortSignal;
  environment?: Record<string, string>;
  baseEnvironment?: Readonly<Record<string, string | undefined>>;
  owner: ProviderProcessOwner;
  onUpdate: AcpClientOptions['onUpdate'];
  onPermission?: AcpClientOptions['onPermission'];
  onPromptSuggestions?: AcpClientOptions['onPromptSuggestions'];
  requestTimeoutMs?: number;
  mcpServerNames?: readonly string[];
  managedRootDir?: string;
}): Promise<AntigravityRuntime> {
  input.signal?.throwIfAborted();
  await input.assertEnabled?.();
  await assertAntigravityWorkspaceConfigurationIsolated(
    input.cwd,
    input.signal,
  );
  const mcpServers = antigravityMcpServerList(input.mcpServerNames);
  const executable = await verifyAntigravityExecutable(
    await resolveAntigravityExecutable({
      managedRootDir: input.managedRootDir,
      signal: input.signal,
    }),
    input.signal,
  );
  input.signal?.throwIfAborted();
  await input.assertEnabled?.();
  const profile = await prepareAntigravityProfile(input.profile);
  input.signal?.throwIfAborted();
  await input.assertEnabled?.();
  const executableIdentity = await antigravityExecutableIdentityForLaunch(
    executable,
    input.signal,
  );
  input.signal?.throwIfAborted();
  const child = input.spawnProcess({
    command: executable,
    args: antigravityArguments(profile),
    cwd: input.cwd,
    env: {
      ...antigravityEnvironment(input.environment, input.baseEnvironment),
      [MCP_SERVERS_ENV]: mcpServers,
    },
    owner: input.owner,
    reapDescendantGroups: true,
  });
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => (stopping ??= child.stop());
  const abort = (): void => {
    void stop().catch(() => undefined);
  };
  input.signal?.addEventListener('abort', abort, { once: true });
  if (input.signal?.aborted) abort();
  child.once('error', () => {
    child.stdout.destroy();
    child.stdin?.destroy();
  });
  child.stderr.resume();
  if (!child.stdin) {
    input.signal?.removeEventListener('abort', abort);
    await stop();
    throw new Error('Google could not start.');
  }
  try {
    const client = await connectAcp({
      transport: {
        input: Readable.toWeb(child.stdout),
        output: Writable.toWeb(child.stdin),
        close: () => {
          void stop().catch(() => undefined);
        },
      },
      clientInfo: { name: 'canopy', version: '1.0.0' },
      resourceGeneration: 1,
      onUpdate: (update, resourceGeneration) => {
        const kind = update.update.sessionUpdate;
        if (kind === 'tool_call' || kind === 'tool_call_update')
          child.recordDescendants?.();
        return input.onUpdate(update, resourceGeneration);
      },
      ...(input.onPromptSuggestions
        ? { onPromptSuggestions: input.onPromptSuggestions }
        : {}),
      onPermission: async (request) => {
        if (request.signal.aborted) return 'deny';
        if (isRoutedAntigravityMcpCall(request, input.mcpServerNames ?? []))
          return 'allow';
        const operation = antigravityNativeOperation(request);
        if (
          request.signal.aborted ||
          !operation ||
          (hostPlatformOperatingSystem() === 'win32' &&
            operation.tool === 'Write') ||
          (await writesAntigravityProfile(operation, input.cwd, profile))
        )
          return 'deny';
        if (request.signal.aborted) return 'deny';
        return (await input.onPermission?.(request)) ?? 'deny';
      },
      timeouts: {
        promptMs: null,
        permissionMs: 300_000,
        requestMs: input.requestTimeoutMs ?? 30_000,
      },
    });
    if (
      client.getInitialization().agentInfo?.version !==
      ANTIGRAVITY_RUNTIME_VERSION
    ) {
      client.close();
      throw new Error(
        `This version of Antigravity has not been verified. Use Antigravity CLI ${ANTIGRAVITY_RUNTIME_VERSION}.`,
      );
    }
    return {
      client,
      executable,
      executableIdentity,
      close: async (): Promise<void> => {
        input.signal?.removeEventListener('abort', abort);
        client.close();
        await stop();
      },
      descendantCleanup: async () => await child.stopCleanup?.(),
    };
  } catch (error) {
    input.signal?.removeEventListener('abort', abort);
    await stop();
    throw error;
  }
}
