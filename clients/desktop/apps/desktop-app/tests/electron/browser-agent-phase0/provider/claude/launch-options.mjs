import { PROBE_PROMPT_VERSION, PROBE_SYSTEM_PROMPT } from './scripts.mjs';

export const ISOLATED_MAX_TURNS = 14;

export function isolatedOptions({ gateway, denials, extra = {} }) {
  const allowed = new Set(gateway.allowedTools);
  return {
    settingSources: [],
    systemPrompt: PROBE_SYSTEM_PROMPT,
    tools: [],
    skills: [],
    plugins: [],
    agents: {},
    strictMcpConfig: true,
    mcpServers: { browser: gateway.server },
    allowedTools: gateway.allowedTools,
    canUseTool: async (toolName, input) => {
      if (allowed.has(toolName))
        return { behavior: 'allow', updatedInput: input };
      denials.push({ toolName, inputKeys: Object.keys(input ?? {}) });
      return { behavior: 'deny', message: 'Not an admitted browser tool.' };
    },
    persistSession: false,
    maxTurns: ISOLATED_MAX_TURNS,
    ...extra,
  };
}

export const ISOLATED_OPTIONS_SUMMARY = Object.freeze({
  settingSources: [],
  systemPrompt: `custom string (${PROBE_PROMPT_VERSION})`,
  tools: [],
  skills: [],
  plugins: [],
  agents: '{} (empty map)',
  hooks: 'not passed',
  strictMcpConfig: true,
  mcpServers: 'browser (in-process, alwaysLoad) only',
  allowedTools: '22 mcp__browser__*',
  canUseTool: 'allow only those 22, deny and record anything else',
  persistSession: false,
  resume: 'never',
  continue: 'never',
  cwd: 'fresh empty epoch dir',
  maxTurns: ISOLATED_MAX_TURNS,
  fallbackModel: 'never set',
});

export function controlOptions({ denials }) {
  return {
    settingSources: ['user', 'project', 'local'],
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    canUseTool: async (toolName, input) => {
      denials.push({ toolName, inputKeys: Object.keys(input ?? {}) });
      return { behavior: 'deny', message: 'Denied by the probe control.' };
    },
    persistSession: false,
    maxTurns: 6,
  };
}

export function productionEquivalentOptions({ gateway, denials }) {
  return isolatedOptions({ gateway, denials });
}

export function targetedControlOptions({ gateway, denials }) {
  return isolatedOptions({
    gateway,
    denials,
    extra: {
      settings: { disableAllHooks: true },
      extraArgs: { 'disable-slash-commands': null },
    },
  });
}

export function safeModeOptions({ gateway, denials }) {
  return isolatedOptions({
    gateway,
    denials,
    extra: { extraArgs: { 'safe-mode': null } },
  });
}

export function assertNoBareMode(options, env = {}) {
  const extra = options.extraArgs ?? {};
  if ('bare' in extra || '--bare' in extra)
    throw new Error('bare mode skips OAuth/keychain credentials');
  if (env.CLAUDE_CODE_SIMPLE !== undefined)
    throw new Error('CLAUDE_CODE_SIMPLE skips OAuth/keychain credentials');
  return true;
}
