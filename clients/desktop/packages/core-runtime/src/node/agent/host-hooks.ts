/*
 * What agent sessions ask of the process that hosts them (CAN-9909, Lane 3
 * PR 1). Electron main answers through its in-process adapter; a daemon agent
 * host answers from its own services or raises a host request to the app
 * that owns it. Session code reaches the host only through these hooks, so it
 * never imports Electron, a window or a power service.
 */

/** Keep-awake holders for running chats and delegates (CAN-5066 policy). */
export interface AgentHostWakeLock {
  acquire(key: string, reason: string): void;
  release(key: string): void;
}

/*
 * Renderer pushes every interface receives. One typed member per event, as
 * `AgentInterfacePort` does, so each push keeps its own channel at the
 * host's send site. Electron main sends each to every window.
 */
/**
 * A Claude mod surface push for a chat: the chat's address plus the push.
 * Structural, so core-runtime takes no desktop or protocol types; each
 * host narrows `push` to its own surface update type.
 */
export interface AgentHostClaudeModSurfacePush {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly push: unknown;
}

export interface AgentHostHooks {
  readonly wakeLock: AgentHostWakeLock;
  publishClaudeModSurfacePush(payload: AgentHostClaudeModSurfacePush): void;
  /**
   * An organization's model gateway credential changed (was rejected);
   * `gatewayId` names which of its gateways.
   */
  publishModelGatewayCredentialChanged(
    organizationId: string,
    gatewayId?: string,
  ): void;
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

/**
 * Called by the composing host before any agent session runs. Configuring
 * the same hooks again is a no-op; a second host's hooks throw, so one
 * process never answers sessions from two hosts.
 */
export function configureAgentHostHooks(hooks: AgentHostHooks): void {
  if (configured && configured !== hooks)
    throw new AgentHostHooksAlreadyConfiguredError();
  configured = hooks;
}

/** The composing host's hooks; throws when no host configured them. */
export function agentHostHooks(): AgentHostHooks {
  if (!configured) throw new AgentHostHooksNotConfiguredError();
  return configured;
}

/** Test seam: forget the configured hooks. */
export function resetAgentHostHooksForTests(): void {
  configured = undefined;
}
