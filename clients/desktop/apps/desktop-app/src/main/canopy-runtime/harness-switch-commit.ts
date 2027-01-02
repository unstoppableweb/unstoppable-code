import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import type { DaemonRoutedLifecycle } from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import {
  isBoundedCanopyJsonValue,
  type CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import type { LifecycleResult } from './daemon-chat-lifecycle-route';
import {
  SOURCE_APPROVAL_NARROWER_MESSAGE,
  SOURCE_APPROVAL_UNREAD_MESSAGE,
  type sourceApprovalReader,
} from './harness-switch-approval';
import {
  readHarnessPluginSupport,
  selectionsForHarness,
} from './harness-switch-plugins';
import { HARNESS_SWITCH_TOO_LARGE_MESSAGE } from './harness-switch-seed';
import type { HarnessSwitchPorts } from './daemon-chat-harness-switch-route';

export type ForkParams = CanopyInstructionParams<'core.chat.fork'>;
export type Fork = Extract<
  DaemonRoutedLifecycle,
  { readonly operation: 'core.chat.fork' }
>;
export type Send = (target: DaemonRoutedLifecycle) => Promise<LifecycleResult>;
export type ReadLowered = ReturnType<typeof sourceApprovalReader>;

export type SentHarnessSwitches = Map<string, Fork>;
const MAX_SENT_SWITCHES = 512;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function withSeed(target: Fork, seedTab: Record<string, unknown>): Fork {
  const { params } = target;
  const { destinationCreate } = params.action;
  if (destinationCreate === undefined) return target;
  return {
    operation: target.operation,
    params: {
      ...params,
      action: {
        ...params.action,
        destinationCreate: {
          ...destinationCreate,
          seedTab: seedTab as (typeof destinationCreate)['seedTab'],
        },
      },
    },
  };
}

export function rejected(
  { commandId }: ForkParams,
  details: Pick<LifecycleResult, 'reason' | 'refusal'>,
): LifecycleResult {
  return { commandId, revision: 0, outcome: 'rejected', ...details };
}

function unnamedPlugins(
  error: unknown,
): { readonly selections: unknown } | undefined {
  const payload = isRecord(error) ? error.payload : undefined;
  const details = isRecord(payload) ? payload.details : undefined;
  return isRecord(details) && details.reason === 'continuation_plugins'
    ? { selections: details.pluginSelections }
    : undefined;
}

export async function sendThroughLostAnswer(
  target: DaemonRoutedLifecycle,
  send: Send,
): Promise<LifecycleResult> {
  try {
    return await send(target);
  } catch (error) {
    if (!(error instanceof CanopyOutcomeUnknownError)) throw error;
    let again: LifecycleResult;
    try {
      again = await send(target);
    } catch (retried) {
      if (unnamedPlugins(retried)) throw retried;
      throw error;
    }
    return again.outcome === 'already_applied'
      ? { ...again, outcome: 'applied' }
      : again;
  }
}

const PLUGINS_UNCHECKED_MESSAGE =
  'Could not check which plugins work on the other harness. Refresh the plugin marketplaces, or turn off plugins that are gone, then continue this chat again.';
const PLUGINS_TOO_MANY_MESSAGE =
  'This chat has too many plugins and skills selected to continue on another provider. Turn some off, then continue it again.';

export async function commitHarnessSwitch(
  target: Fork,
  send: Send,
  ports: HarnessSwitchPorts,
  lowered: ReadLowered,
): Promise<LifecycleResult> {
  const { params } = target;
  const { sentSwitches } = ports;
  const { projectId, worktreeId, commandId } = params;
  const key = JSON.stringify([projectId, worktreeId, commandId]);
  const seed: unknown = params.action.destinationCreate?.seedTab;
  if (!isRecord(seed)) return send(target);
  const deliver = async (fork: Fork): Promise<LifecycleResult> => {
    const held = await lowered();
    if (held)
      return rejected(params, {
        reason: held.savedUnknown
          ? SOURCE_APPROVAL_UNREAD_MESSAGE
          : SOURCE_APPROVAL_NARROWER_MESSAGE,
      });
    sentSwitches.set(key, fork);
    for (const oldest of sentSwitches.keys()) {
      if (sentSwitches.size <= MAX_SENT_SWITCHES) break;
      sentSwitches.delete(oldest);
    }
    try {
      const result = await sendThroughLostAnswer(fork, send);
      if (result.outcome === 'conflict') sentSwitches.delete(key);
      return result;
    } catch (error) {
      if (!(error instanceof CanopyOutcomeUnknownError))
        sentSwitches.delete(key);
      throw error;
    }
  };
  const naming = async (selections: unknown): Promise<LifecycleResult> => {
    if (!isRecord(selections))
      return rejected(params, { reason: PLUGINS_TOO_MANY_MESSAGE });
    const left = await selectionsForHarness(
      selections,
      seed.providerType,
      ports.pluginSupport ?? readHarnessPluginSupport,
    );
    if (left === null)
      return rejected(params, { reason: PLUGINS_UNCHECKED_MESSAGE });
    const next: Record<string, unknown> = { ...seed, pluginSelections: left };
    return isBoundedCanopyJsonValue(next)
      ? deliver(withSeed(target, next))
      : rejected(params, { reason: HARNESS_SWITCH_TOO_LARGE_MESSAGE });
  };
  const sent = sentSwitches.get(key);
  if (!sent && seed.pluginSelections !== undefined)
    return naming(seed.pluginSelections);
  try {
    return await deliver(sent ?? target);
  } catch (error) {
    const unnamed = unnamedPlugins(error);
    if (unnamed === undefined) throw error;
    return naming(unnamed.selections);
  }
}
