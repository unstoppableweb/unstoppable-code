export interface AgentHostWakeLock {
  acquire(key: string, reason: string): void;
  release(key: string): void;
}

export interface AgentHostClaudeModSurfacePush {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly push: unknown;
}

export interface AgentHostHooks {
  readonly wakeLock: AgentHostWakeLock;
  publishClaudeModSurfacePush(payload: AgentHostClaudeModSurfacePush): void;
  publishModelGatewayCredentialChanged(
    organizationId: string,
    gatewayId?: string,
  ): void;
  tellOfLostDelegateResults(
    chat: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    },
    delegates: readonly string[],
    reason: string,
  ): Promise<void>;
}

export class AgentHostHooksNotConfiguredError extends Error {
  constructor() {
    super('No agent host has configured its host hooks.');
    this.name = 'AgentHostHooksNotConfiguredError';
  }
}

export class AgentHostHooksAlreadyConfiguredError extends Error {
  constructor() {
    super('Another agent host already configured its host hooks.');
    this.name = 'AgentHostHooksAlreadyConfiguredError';
  }
}

let configured: AgentHostHooks | undefined;

export function configureAgentHostHooks(hooks: AgentHostHooks): void {
  if (configured && configured !== hooks)
    throw new AgentHostHooksAlreadyConfiguredError();
  configured = hooks;
}

export function agentHostHooks(): AgentHostHooks {
  if (!configured) throw new AgentHostHooksNotConfiguredError();
  return configured;
}

export function resetAgentHostHooksForTests(): void {
  configured = undefined;
}
