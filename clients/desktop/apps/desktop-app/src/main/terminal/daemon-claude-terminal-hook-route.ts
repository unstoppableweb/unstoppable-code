import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  canopyUnavailableError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type { ClaudeTerminalHookCallbackBody } from '@canopy/desktop-shared/lib/desktop-integration-transport';
import { terminalPresentationTurnId } from '@canopy/desktop-shared/lib/terminal-presentation';
import {
  canopyJsonValueSchemaWithin,
  CORE_CLAUDE_TERMINAL_GRANT,
  CORE_TERMINAL_CLAUDE_BOT_MEMORY_MAX_CHARS,
  CORE_TERMINAL_CLAUDE_HOOK_PAYLOAD_MAX_BYTES,
  isClaudeTerminalDaemonHookScope,
  type CanopyJsonValue,
  type CoreTerminalClaudeHookScope,
  type CoreTerminalClaudePromptOrigin,
  type CoreTerminalClaudeSessionOpenParams,
  type CoreTerminalClaudeSessionUpdateParams,
} from '@canopy/protocol/canopy-core';
import {
  holdTerminalPromptRemote,
  nextTerminalPromptOrder,
  takeTerminalPromptOrigin,
  withoutTerminalPromptSubmission,
  withTerminalPromptSubmission,
} from '../remote-control/host/terminal-input-origin';
import {
  noteTerminalCompacted,
  noteTerminalPrompt,
  noteTerminalTurnEnded,
  noteTerminalTurnKnown,
} from '../remote-control/host/terminal-typing';
import { recordTerminalPickupLater } from './daemon-claude-terminal-chat-route';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

export const DAEMON_CLAUDE_TERMINAL_HOOK_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({ darwin: true, linux: true, win32: true });

export function usesDaemonClaudeTerminalHooks(
  scope: { readonly projectId: string; readonly worktreeId: string },
  launchRoute: AgentHostRoute,
  platform: PlatformOperatingSystem = hostPlatformOperatingSystem(),
): boolean {
  return (
    launchRoute === 'daemon' &&
    DAEMON_CLAUDE_TERMINAL_HOOK_PLATFORMS[platform] &&
    isClaudeTerminalDaemonHookScope(scope)
  );
}

type HookClient = Pick<ElectronDaemonClient, 'instruction'>;

const owner = new AbortController();
async function defaultSession(): Promise<HookClient> {
  if (!DAEMON_CLAUDE_TERMINAL_HOOK_PLATFORMS[hostPlatformOperatingSystem()])
    throw canopyUnavailableError();
  const { getElectronDaemonConnections, getElectronDaemonFilesContext } =
    await import('../canopy-runtime/electron-daemon-access');
  const { authorityId } = await getElectronDaemonFilesContext();
  const { client } = await getElectronDaemonConnections().get(
    {
      authorityId,
      principalId: 'local-desktop-user',
      interfaceKind: 'desktop',
      clientInstanceId: 'electron-main:claude-terminal',
      grants: [CORE_CLAUDE_TERMINAL_GRANT],
    },
    owner.signal,
  );
  return client;
}

export interface ClaudeTerminalHookRouteOptions {
  readonly session?: () => Promise<HookClient>;
}

interface HookForwarderOptions extends ClaudeTerminalHookRouteOptions {
  readonly ownsTerminal: () => boolean;
  readonly admitBotPrompt?: (
    hookPayload: unknown,
  ) => Promise<string | undefined>;
  readonly endBotTurn?: () => void;
  readonly promptNoted?: () => void;
  readonly refreshApprovalDefault?: (prompt: boolean) => Promise<void>;
  readonly takePromptOrigin?: (
    scope: CoreTerminalClaudeHookScope,
    consume: boolean,
  ) => CoreTerminalClaudePromptOrigin;
}

const hookPayloadSchema = canopyJsonValueSchemaWithin(
  CORE_TERMINAL_CLAUDE_HOOK_PAYLOAD_MAX_BYTES,
);

function denied(reason: string): Record<string, unknown> {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

function submittedPayload(
  scope: CoreTerminalClaudeHookScope,
  order: number,
  payload: CanopyJsonValue,
): CanopyJsonValue {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload))
    return payload;
  const named = hookPayloadSchema.safeParse(
    withTerminalPromptSubmission(scope, order, payload),
  );
  return named.success ? named.data : payload;
}

function promptOf(payload: CanopyJsonValue): string | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload))
    return undefined;
  const prompt = payload.prompt;
  return typeof prompt === 'string' ? prompt : undefined;
}

const TURN_END_HOOKS: ReadonlySet<string> = new Set([
  'Stop',
  'StopFailure',
  'SessionEnd',
]);

export function createClaudeTerminalHookForwarder(
  scope: CoreTerminalClaudeHookScope,
  sessionKey: string,
  options: HookForwarderOptions,
): (
  body: ClaudeTerminalHookCallbackBody,
  ownsRoute?: () => boolean,
) => Promise<unknown> {
  const session = options.session ?? defaultSession;
  const takeOrigin = options.takePromptOrigin ?? takeTerminalPromptOrigin;
  return async (body, ownsRoute) => {
    const current = (): boolean =>
      options.ownsTerminal() && (ownsRoute?.() ?? true);
    const unavailable = (): unknown =>
      body.hookEventName === 'PreToolUse'
        ? denied('Approval session is unavailable.')
        : undefined;
    if (!current()) return unavailable();
    if (TURN_END_HOOKS.has(body.hookEventName)) options.endBotTurn?.();
    const submits = body.hookEventName === 'UserPromptSubmit';
    const order = submits ? nextTerminalPromptOrder() : undefined;
    const admission = submits
      ? options.admitBotPrompt?.(body.hookPayload)
      : undefined;
    const parsed = hookPayloadSchema.safeParse(
      withoutTerminalPromptSubmission(body.hookPayload ?? null),
    );
    if (!parsed.success) {
      if (submits) {
        noteTerminalPrompt(scope, undefined, false, sessionKey);
        options.promptNoted?.();
        holdTerminalPromptRemote(scope, order);
        await admission;
      }
      return body.hookEventName === 'PreToolUse'
        ? denied('Malformed approval hook payload.')
        : undefined;
    }
    const prompt = submits ? promptOf(parsed.data) : undefined;
    const submittedId = terminalPresentationTurnId(prompt);
    const typed = submittedId === undefined;
    const origin = submits ? takeOrigin(scope, typed) : undefined;
    if (submits) {
      noteTerminalPrompt(scope, prompt, false, sessionKey);
      options.promptNoted?.();
      if (typed && (origin === 'remote' || origin === 'none'))
        holdTerminalPromptRemote(scope, order);
    } else if (TURN_END_HOOKS.has(body.hookEventName)) {
      noteTerminalTurnKnown(scope);
      noteTerminalTurnEnded(scope);
    } else if (body.hookEventName === 'PostCompact') {
      noteTerminalCompacted(scope);
    }
    const hookPayload =
      order === undefined
        ? parsed.data
        : submittedPayload(scope, order, parsed.data);
    try {
      const botMemory = await admission;
      if (!current()) return unavailable();
      if (submits || body.hookEventName === 'PreToolUse') {
        await options.refreshApprovalDefault?.(submits);
        if (!current()) return unavailable();
      }
      const client = await session();
      if (!current()) return unavailable();
      const { output } = await client.instruction('core.terminal.claude.hook', {
        scope,
        sessionKey,
        hookEventName: body.hookEventName,
        hookPayload,
        ...(origin !== undefined && { origin }),
        ...(botMemory &&
          botMemory.length <= CORE_TERMINAL_CLAUDE_BOT_MEMORY_MAX_CHARS && {
            botMemoryContext: botMemory,
          }),
      });
      if ((submits || body.hookEventName === 'PreToolUse') && current())
        noteTerminalTurnKnown(scope);
      return output ?? undefined;
    } catch {
      if (submits && !typed && origin !== 'main' && current())
        holdTerminalPromptRemote(scope, order);
      return unavailable();
    } finally {
      if (submittedId !== undefined)
        recordTerminalPickupLater(scope, submittedId);
    }
  };
}

export async function openDaemonClaudeTerminalSession(
  params: Omit<CoreTerminalClaudeSessionOpenParams, '_meta'>,
  options: ClaudeTerminalHookRouteOptions = {},
): Promise<void> {
  await (
    await (options.session ?? defaultSession)()
  ).instruction('core.terminal.claude.session.open', params);
}

export async function updateDaemonClaudeTerminalSession(
  params: Omit<CoreTerminalClaudeSessionUpdateParams, '_meta'>,
  options: ClaudeTerminalHookRouteOptions = {},
): Promise<void> {
  const { applied } = await (
    await (options.session ?? defaultSession)()
  ).instruction('core.terminal.claude.session.update', params);
  if (params.approvalMode !== undefined && !applied)
    throw canopyUnavailableError();
}

export async function closeDaemonClaudeTerminalSession(
  scope: CoreTerminalClaudeHookScope,
  sessionKey: string,
  options: ClaudeTerminalHookRouteOptions = {},
): Promise<void> {
  await (
    await (options.session ?? defaultSession)()
  ).instruction('core.terminal.claude.session.close', { scope, sessionKey });
}

const VOUCHER_TTL_MS = 60_000;
const VOUCHERS_MAX = 256;

interface Voucher {
  readonly sessionKey: string;
  readonly scope: CoreTerminalClaudeHookScope;
  readonly token: string;
  readonly expiresAt: number;
}

const vouchers = new Map<string, Voucher>();

export function vouchClaudeTerminalLaunch(
  launchId: string,
  voucher: Omit<Voucher, 'expiresAt'>,
  now: number = Date.now(),
): void {
  for (const [id, held] of vouchers)
    if (held.expiresAt <= now) vouchers.delete(id);
  if (vouchers.size >= VOUCHERS_MAX) {
    const oldest = vouchers.keys().next().value;
    if (oldest !== undefined) vouchers.delete(oldest);
  }
  vouchers.set(launchId, { ...voucher, expiresAt: now + VOUCHER_TTL_MS });
}

export function withdrawClaudeTerminalLaunch(launchId: string): void {
  vouchers.delete(launchId);
}

export function redeemClaudeTerminalLaunch(
  request: CoreTerminalClaudeHookScope & {
    readonly launchId: string;
    readonly sessionKey: string;
  },
  now: number = Date.now(),
): string | null {
  const voucher = vouchers.get(request.launchId);
  vouchers.delete(request.launchId);
  if (
    !voucher ||
    voucher.expiresAt <= now ||
    voucher.sessionKey !== request.sessionKey ||
    voucher.scope.projectId !== request.projectId ||
    voucher.scope.worktreeId !== request.worktreeId ||
    voucher.scope.chatId !== request.chatId
  )
    return null;
  return voucher.token;
}

export function resetClaudeTerminalLaunchVouchersForTests(): void {
  vouchers.clear();
}
