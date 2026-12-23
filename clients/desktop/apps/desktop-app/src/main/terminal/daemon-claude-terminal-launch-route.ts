import { runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  fromPortableApprovalRule,
  toPortableApprovalRule,
} from '@canopy/core-runtime/node/agent/approvals';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type {
  ApprovalRule,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import {
  CORE_TERMINAL_CLAUDE_LAUNCH_MAX_SESSION_RULES,
  CoreApprovalStoredRuleSchema,
  CoreTerminalClaudePluginSelectionsSchema,
  type CoreApprovalStoredRule,
  type CoreTerminalClaudeLaunchParams,
  type CoreTerminalClaudeLaunchResult,
  type CoreTerminalClaudeLaunchSeedTab,
  type CoreTerminalClaudeLaunchSettleParams,
  type CoreTerminalClaudeLaunchSettleResult,
  type CoreTerminalClaudeSeedBlock,
  type CoreTerminalClaudeSeedMessage,
} from '@canopy/protocol/canopy-core';
import {
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from '../canopy-runtime/daemon-chat-session';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';

/*
 * CAN-9905: `claude-terminal:launch` under the daemon
 * agent host route on macOS, Linux and Windows. Under `daemon`, core-daemon
 * owns `chat_storage_v2` and authoritatively executes the launch chat-tab
 * read/seed/starting-state commit (`core.terminal.claude.launch`) and final
 * spawn/failure settlement (`core.terminal.claude.launch.settle`) with zero
 * in-process fallback to `ChatStateService`.
 *
 * Both send the scope core-daemon serves: a standalone chat goes as its cowork
 * workspace's `home` entry, where the daemon also saves the terminal's session
 * approval rules, so a relaunch reads them back.
 */

const LAUNCH_OPERATION = 'core.terminal.claude.launch';
const SETTLE_OPERATION = 'core.terminal.claude.launch.settle';

export const DAEMON_CLAUDE_TERMINAL_LAUNCH_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({ darwin: true, linux: true, win32: true });

export interface ClaudeTerminalLaunchRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly session?: () => Promise<
    Pick<ElectronDaemonClient, 'instruction'> & {
      readonly signal?: AbortSignal;
    }
  >;
}

/** Whether `claude-terminal:launch` routes its chat-tab transaction to core-daemon. */
export function resolveClaudeTerminalLaunchRoute(
  options: Pick<ClaudeTerminalLaunchRouteOptions, 'route' | 'platform'> = {},
): () => AgentHostRoute {
  return resolveDaemonChatRoute(
    DAEMON_CLAUDE_TERMINAL_LAUNCH_PLATFORMS,
    options,
  );
}

/** Refuses a launch whose session deny rules the portable seed cannot carry. */
export class ClaudeTerminalLaunchSeedRulesError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ClaudeTerminalLaunchSeedRulesError';
  }
}

/**
 * Projects session approval rules into the portable launch DTO. A deny rule is
 * never dropped, because dropping it would let the terminal run what the user
 * denied: a deny rule without a portable form, or more deny rules than the
 * cap, refuses the launch. Allow rules past the cap are dropped (they only
 * ask again), after every deny rule.
 */
export function toPortableLaunchSessionRules(
  rules: readonly ApprovalRule[],
): CoreApprovalStoredRule[] {
  const deny: CoreApprovalStoredRule[] = [];
  const allow: CoreApprovalStoredRule[] = [];
  for (const rule of rules) {
    let portable: CoreApprovalStoredRule | undefined;
    try {
      const candidate = toPortableApprovalRule(rule);
      if (CoreApprovalStoredRuleSchema.safeParse(candidate).success)
        portable = candidate;
    } catch {
      portable = undefined;
    }
    if (rule.behavior === 'deny') {
      if (!portable)
        throw new ClaudeTerminalLaunchSeedRulesError(
          'A session deny rule in this chat cannot be carried to the terminal.',
        );
      deny.push(portable);
    } else if (portable) {
      allow.push(portable);
    }
  }
  if (deny.length > CORE_TERMINAL_CLAUDE_LAUNCH_MAX_SESSION_RULES)
    throw new ClaudeTerminalLaunchSeedRulesError(
      'This chat has too many session deny rules to launch a terminal.',
    );
  return [...deny, ...allow].slice(
    0,
    CORE_TERMINAL_CLAUDE_LAUNCH_MAX_SESSION_RULES,
  );
}

/** Projects a renderer fallback tab snapshot into the strict portable seed DTO. */
export function toClaudeTerminalLaunchSeedTab(
  snapshot: PersistedChatTab,
): CoreTerminalClaudeLaunchSeedTab {
  const messages: CoreTerminalClaudeSeedMessage[] = [];
  for (const message of snapshot.messages.slice(-500)) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const blocks: CoreTerminalClaudeSeedBlock[] = [];
    for (const block of message.blocks.slice(0, 256)) {
      if (block.type === 'text') {
        blocks.push({ type: 'text', text: block.text.slice(0, 131_072) });
      } else if (block.type === 'thinking') {
        blocks.push({ type: 'thinking', text: block.text.slice(0, 131_072) });
      } else if (block.type === 'compaction_info') {
        blocks.push({
          type: 'compaction_info',
          ...(block.summary !== undefined
            ? { summary: block.summary.slice(0, 32_768) }
            : {}),
          ...(block.reason !== undefined
            ? { reason: block.reason.slice(0, 1024) }
            : {}),
        });
      }
    }
    messages.push({
      id: message.id,
      role: message.role,
      timestamp: message.timestamp,
      blocks,
    });
  }

  const portableRules = toPortableLaunchSessionRules(
    snapshot.sessionApprovalRules ?? [],
  );

  const parsedPlugins =
    snapshot.pluginSelections !== undefined
      ? CoreTerminalClaudePluginSelectionsSchema.safeParse(
          snapshot.pluginSelections,
        )
      : undefined;

  return {
    id: snapshot.id,
    title: snapshot.title.slice(0, 512),
    createdAt: snapshot.createdAt,
    messages,
    ...(snapshot.model !== undefined ? { model: snapshot.model } : {}),
    ...(snapshot.providerType === 'claude' ||
    snapshot.providerType === 'codex' ||
    snapshot.providerType === 'cursor' ||
    snapshot.providerType === 'opencode' ||
    snapshot.providerType === 'ollama'
      ? { providerType: snapshot.providerType }
      : {}),
    ...(isThinkingLevel(snapshot.thinkingLevel)
      ? { thinkingLevel: snapshot.thinkingLevel }
      : {}),
    ...(snapshot.interfaceMode === 'canopy' ||
    snapshot.interfaceMode === 'claude-code' ||
    snapshot.interfaceMode === 'auto'
      ? { interfaceMode: snapshot.interfaceMode }
      : {}),
    ...(snapshot.planMode !== undefined ? { planMode: snapshot.planMode } : {}),
    ...(snapshot.approvalMode === 'ask' ||
    snapshot.approvalMode === 'auto' ||
    snapshot.approvalMode === 'full-access'
      ? { approvalMode: snapshot.approvalMode }
      : {}),
    ...(portableRules.length > 0
      ? { sessionApprovalRules: portableRules }
      : {}),
    ...(snapshot.deferredToolsAllowed !== undefined
      ? { deferredToolsAllowed: snapshot.deferredToolsAllowed }
      : {}),
    ...(parsedPlugins?.success ? { pluginSelections: parsedPlugins.data } : {}),
    ...(snapshot.sdkSessionId !== undefined
      ? { sdkSessionId: snapshot.sdkSessionId }
      : {}),
  };
}

/** Projects portable daemon session approval rules back to Electron host rules. */
export function fromPortableLaunchSessionRules(
  rules: readonly CoreApprovalStoredRule[],
): ApprovalRule[] {
  return rules.map((rule) => fromPortableApprovalRule(rule));
}

/** Sends `core.terminal.claude.launch` under the daemon route; null in process. */
export async function prepareClaudeTerminalLaunchOnDaemon(
  params: CoreTerminalClaudeLaunchParams,
  options: ClaudeTerminalLaunchRouteOptions = {},
  signal?: AbortSignal,
): Promise<CoreTerminalClaudeLaunchResult | null> {
  if (resolveClaudeTerminalLaunchRoute(options)() !== 'daemon') return null;
  try {
    return await runAgentHostWrite({
      operation: LAUNCH_OPERATION,
      daemon: async (attempt) => {
        const client = await (
          options.session ??
          ((): Promise<ElectronDaemonClient> =>
            openDaemonChatSession('electron-main:chat-lifecycle', [
              'core.chat.write',
            ]))
        )();
        attempt.markReached();
        attempt.markDispatched();
        try {
          return await client.instruction(
            LAUNCH_OPERATION,
            { ...params, scope: canonicalDaemonRoutedChatScope(params.scope) },
            { signal },
          );
        } catch (error) {
          if (signal?.aborted || client.signal?.aborted)
            throw new CanopyOutcomeUnknownError();
          throw error;
        }
      },
    });
  } catch (error) {
    if (error instanceof CanopyOutcomeUnknownError) throw error;
    throw typedChatDaemonError(error);
  }
}

/** Sends `core.terminal.claude.launch.settle` under the daemon route; null in process. */
export async function settleClaudeTerminalLaunchOnDaemon(
  params: CoreTerminalClaudeLaunchSettleParams,
  options: ClaudeTerminalLaunchRouteOptions = {},
  signal?: AbortSignal,
): Promise<CoreTerminalClaudeLaunchSettleResult | null> {
  if (resolveClaudeTerminalLaunchRoute(options)() !== 'daemon') return null;
  try {
    return await runAgentHostWrite({
      operation: SETTLE_OPERATION,
      daemon: async (attempt) => {
        const client = await (
          options.session ??
          ((): Promise<ElectronDaemonClient> =>
            openDaemonChatSession('electron-main:chat-lifecycle', [
              'core.chat.write',
            ]))
        )();
        attempt.markReached();
        attempt.markDispatched();
        try {
          return await client.instruction(
            SETTLE_OPERATION,
            { ...params, scope: canonicalDaemonRoutedChatScope(params.scope) },
            { signal },
          );
        } catch (error) {
          if (signal?.aborted || client.signal?.aborted)
            throw new CanopyOutcomeUnknownError();
          throw error;
        }
      },
    });
  } catch (error) {
    if (error instanceof CanopyOutcomeUnknownError) throw error;
    throw typedChatDaemonError(error);
  }
}
