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
  CORE_TERMINAL_CLAUDE_HOOK_PAYLOAD_MAX_BYTES,
  isClaudeTerminalDaemonHookScope,
  type CanopyJsonValue,
  type CoreTerminalClaudeHookScope,
  type CoreTerminalClaudePromptOrigin,
  type CoreTerminalClaudeSessionOpenParams,
  type CoreTerminalClaudeSessionUpdateParams,
} from '@canopy/protocol/canopy-core';
import { takeTerminalPromptOrigin } from '../remote-control/host/terminal-input-origin';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

/*
 * CAN-9905: Electron main's side of a daemon-owned interactive Claude Code
 * terminal (worktree chats under the daemon agent host route). Main keeps the
 * loopback hook listener (CAN-9911) as a thin forwarder: every hook the CLI
 * posts reaches core-daemon as one `core.terminal.claude.hook`, carrying who
 * wrote a submitted prompt (main's own input record, CAN-8335), and the
 * daemon's answer goes back to the CLI unchanged. Main's terminal session
 * service never sees the hook; the daemon hands it back for presentation
 * once it has answered (`claudeTerminal.hook.observed`).
 *
 * Main mints each launch's route token and vouches for the launch once
 * (`vouchClaudeTerminalLaunch`): the daemon redeems it with one
 * `claudeTerminal.launch.credentials` request and puts the token into that
 * CLI's environment only. Bot, App Advisor and app-scope chats keep main's own
 * hook handling.
 */

export const DAEMON_CLAUDE_TERMINAL_HOOK_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({ darwin: true, linux: true, win32: true });

/** Whether a launch's hooks and CLI start belong to core-daemon. */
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
  /** Test seam: the daemon connection. */
  readonly session?: () => Promise<HookClient>;
  /** Test seam: main's prompt-origin record. */
  readonly takePromptOrigin?: (
    chatId: string,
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

/** The prompt a UserPromptSubmit hook carries, if any. */
function promptOf(payload: CanopyJsonValue): string | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload))
    return undefined;
  const prompt = payload.prompt;
  return typeof prompt === 'string' ? prompt : undefined;
}

/**
 * The listener's hook handler for one daemon-owned session: one
 * `core.terminal.claude.hook` per hook, nothing else. A hook the daemon did
 * not answer leaves a tool call denied and every other hook unanswered.
 */
export function createClaudeTerminalHookForwarder(
  scope: CoreTerminalClaudeHookScope,
  sessionKey: string,
  options: ClaudeTerminalHookRouteOptions = {},
): (body: ClaudeTerminalHookCallbackBody) => Promise<unknown> {
  const session = options.session ?? defaultSession;
  const takeOrigin = options.takePromptOrigin ?? takeTerminalPromptOrigin;
  return async (body) => {
    const parsed = hookPayloadSchema.safeParse(body.hookPayload ?? null);
    if (!parsed.success)
      return body.hookEventName === 'PreToolUse'
        ? denied('Malformed approval hook payload.')
        : undefined;
    // Main keeps who wrote the terminal's input (CAN-8335). A typed prompt
    // (no presentation marker) consumes the record; one main submitted only
    // reads it.
    const origin =
      body.hookEventName === 'UserPromptSubmit'
        ? takeOrigin(
            scope.chatId,
            terminalPresentationTurnId(promptOf(parsed.data)) === undefined,
          )
        : undefined;
    try {
      const client = await session();
      const { output } = await client.instruction('core.terminal.claude.hook', {
        scope,
        sessionKey,
        hookEventName: body.hookEventName,
        hookPayload: parsed.data,
        ...(origin !== undefined && { origin }),
      });
      return output ?? undefined;
    } catch {
      return body.hookEventName === 'PreToolUse'
        ? denied('Approval session is unavailable.')
        : undefined;
    }
  };
}

/** Opens the daemon's session for a launch: it stages and redeems the token. */
export async function openDaemonClaudeTerminalSession(
  params: Omit<CoreTerminalClaudeSessionOpenParams, '_meta'>,
  options: ClaudeTerminalHookRouteOptions = {},
): Promise<void> {
  await (
    await (options.session ?? defaultSession)()
  ).instruction('core.terminal.claude.session.open', params);
}

/** Tells the daemon's session about a mode change or a cancelled turn. */
export async function updateDaemonClaudeTerminalSession(
  params: Omit<CoreTerminalClaudeSessionUpdateParams, '_meta'>,
  options: ClaudeTerminalHookRouteOptions = {},
): Promise<void> {
  await (
    await (options.session ?? defaultSession)()
  ).instruction('core.terminal.claude.session.update', params);
}

/** Ends the daemon's session; its token and open cards go with it. */
export async function closeDaemonClaudeTerminalSession(
  scope: CoreTerminalClaudeHookScope,
  sessionKey: string,
  options: ClaudeTerminalHookRouteOptions = {},
): Promise<void> {
  await (
    await (options.session ?? defaultSession)()
  ).instruction('core.terminal.claude.session.close', { scope, sessionKey });
}

/*
 * Launch vouchers: main answers `claudeTerminal.launch.credentials` only for
 * a launch it started and has not yet answered, within a short window.
 */

/** How long a launch's voucher waits for the daemon to redeem it. */
const VOUCHER_TTL_MS = 60_000;
const VOUCHERS_MAX = 256;

interface Voucher {
  readonly sessionKey: string;
  readonly scope: CoreTerminalClaudeHookScope;
  readonly token: string;
  readonly expiresAt: number;
}

const vouchers = new Map<string, Voucher>();

/** Main vouches for one launch: the daemon may redeem its token once. */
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

/** A launch that will not start withdraws its voucher. */
export function withdrawClaudeTerminalLaunch(launchId: string): void {
  vouchers.delete(launchId);
}

/**
 * The token for a launch main vouched for, once, when every field matches;
 * otherwise null (main does not vouch).
 */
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

/** Test seam. */
export function resetClaudeTerminalLaunchVouchersForTests(): void {
  vouchers.clear();
}
