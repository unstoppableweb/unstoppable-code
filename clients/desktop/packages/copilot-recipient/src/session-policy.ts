import type {
  GitHubTokenProvider,
  PermissionHandler,
  SessionConfig,
} from '@github/copilot-sdk';

export type CopilotPreToolInput = Parameters<
  NonNullable<NonNullable<SessionConfig['hooks']>['onPreToolUse']>
>[0];

export const COPILOT_NATIVE_TOOLS = [
  'view',
  'create',
  'edit',
  'glob',
  'grep',
  'bash',
  'read_bash',
  'stop_bash',
  'list_bash',
  'powershell',
  'read_powershell',
  'stop_powershell',
  'list_powershell',
  'web_fetch',
  'web_search',
  'ask_user',
] as const;

export const COPILOT_BUILTIN_MCP_SERVERS = ['github-mcp-server'] as const;

export interface CopilotToolDecision {
  decision: 'allow' | 'deny';
  message?: string;
  modifiedArgs?: unknown;
}

export interface CopilotSessionPolicy {
  workingDirectory: string;
  configDirectory: string;
  model: string;
  reasoningEffort?: SessionConfig['reasoningEffort'];
  signal: AbortSignal;
  authorize(input: CopilotPreToolInput): Promise<CopilotToolDecision>;
  requestManagedPermission?: PermissionHandler;
  systemPrompt?: string;
  tools?: SessionConfig['tools'];
  mcpServers?: SessionConfig['mcpServers'];
  skillDirectories?: string[];
  onUserInputRequest?: SessionConfig['onUserInputRequest'];
  onEvent?: SessionConfig['onEvent'];
  gitHubTokenProvider?: GitHubTokenProvider;
}

async function untilCancelled<T>(
  signal: AbortSignal,
  operation: () => Promise<T>,
): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  let cancel!: () => void;
  const cancelled = new Promise<undefined>((resolve) => {
    cancel = (): void => resolve(undefined);
  });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([operation(), cancelled]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export function createCopilotSessionConfig(
  policy: CopilotSessionPolicy,
): SessionConfig {
  const skills = [...(policy.skillDirectories ?? [])];
  const mcpServers = policy.mcpServers ?? {};
  return {
    model: policy.model,
    reasoningEffort: policy.reasoningEffort,
    workingDirectory: policy.workingDirectory,
    configDirectory: policy.configDirectory,
    streaming: true,
    enableConfigDiscovery: false,
    skipCustomInstructions: true,
    enableOnDemandInstructionDiscovery: false,
    enableFileHooks: false,
    enableHostGitOperations: false,
    enableSessionStore: false,
    enableSessionTelemetry: false,
    enableExperimentalMode: false,
    askUserVariant: 'legacy',
    enableSkills: skills.length > 0,
    includedBuiltinSkills: [],
    skillDirectories: skills,
    pluginDirectories: [],
    customAgents: [],
    customAgentsLocalOnly: true,
    requestExtensions: false,
    requestCanvasRenderer: false,
    coauthorEnabled: false,
    remoteSession: 'off',
    memory: { enabled: false },
    gitHubTokenProvider: policy.gitHubTokenProvider,
    skipEmbeddingRetrieval: true,
    embeddingCacheStorage: 'in-memory',
    mcpOAuthTokenStorage: 'in-memory',
    availableTools: [
      ...COPILOT_NATIVE_TOOLS.map((name) => `builtin:${name}`),
      ...(policy.tools ?? []).map((tool) => `custom:${tool.name}`),
      ...(Object.keys(mcpServers).length > 0 ? ['mcp:*'] : []),
    ],
    tools: policy.tools ?? [],
    mcpServers,
    disabledMcpServers: [...COPILOT_BUILTIN_MCP_SERVERS],
    systemMessage: policy.systemPrompt
      ? { mode: 'append', content: policy.systemPrompt }
      : undefined,
    onEvent: policy.onEvent,
    onUserInputRequest: policy.onUserInputRequest,
    onAutoModeSwitchRequest: (): Promise<'no'> => Promise.resolve('no'),
    onPermissionRequest: async (
      request,
      invocation,
    ): Promise<Awaited<ReturnType<PermissionHandler>>> => {
      if (
        policy.signal.aborted ||
        !request.managedApprovalRequired ||
        !policy.requestManagedPermission
      )
        return { kind: 'reject' };
      try {
        const handler = policy.requestManagedPermission;
        const result = await untilCancelled(policy.signal, async () =>
          handler(request, invocation),
        );
        return policy.signal.aborted || !result ? { kind: 'reject' } : result;
      } catch {
        return { kind: 'reject' };
      }
    },
    hooks: {
      onPreToolUse: async (
        input,
      ): Promise<
        Awaited<
          ReturnType<
            NonNullable<NonNullable<SessionConfig['hooks']>['onPreToolUse']>
          >
        >
      > => {
        const denied = {
          permissionDecision: 'deny' as const,
          permissionDecisionReason:
            'Tool approval is unavailable or was cancelled.',
        };
        if (policy.signal.aborted) return denied;
        try {
          const decision = await untilCancelled(policy.signal, () =>
            policy.authorize(input),
          );
          if (policy.signal.aborted || !decision) return denied;
          return {
            permissionDecision: decision.decision,
            permissionDecisionReason: decision.message,
            ...(decision.decision === 'allow' &&
            decision.modifiedArgs !== undefined
              ? { modifiedArgs: decision.modifiedArgs }
              : {}),
          };
        } catch {
          return denied;
        }
      },
    },
  };
}
