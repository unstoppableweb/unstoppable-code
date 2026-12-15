import { z } from 'zod';
import {
  IPC_CHANNELS,
  type NativeSubagentInterruptRequest,
  type NativeSubagentInterruptResult,
} from '@canopy/desktop-shared/types';
import {
  interruptNativeSubagentInProcess,
  tryDaemonControl,
} from '../canopy-runtime/core-managed-delegation-adapter';
import {
  interruptNativeSubagentInDaemon,
  selectDaemonDelegationControl,
} from '../canopy-runtime/daemon-delegation-control-route';
import { validateId, validateMessageAnchorId } from '../lib/validation';
import { registerIpcHandler } from './register';

const requestSchema = z
  .object({
    projectId: z.string(),
    worktreeId: z.string(),
    chatId: z.string(),
    subagentKind: z.enum(['claude-native', 'codex-native']),
    subagentId: z.string(),
  })
  .strict();

function parseRequest(raw: unknown): NativeSubagentInterruptRequest {
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) throw new Error('Invalid native subagent request');
  const { projectId, worktreeId, chatId, subagentKind, subagentId } =
    parsed.data;
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  validateId(chatId, 'chatId');
  // Claude Task tool_use ids include provider characters such as `_`; Codex
  // receiver thread ids are UUID-like. The bounded transcript-anchor validator
  // accepts both formats while rejecting paths, whitespace and controls.
  validateMessageAnchorId(subagentId, 'subagentId');
  return { projectId, worktreeId, chatId, subagentKind, subagentId };
}

/**
 * Interrupt a provider child without widening to its root chat: through
 * core-daemon where selected, otherwise in process.
 */
export async function interruptNativeSubagent(
  raw: unknown,
): Promise<NativeSubagentInterruptResult> {
  let request: NativeSubagentInterruptRequest;
  try {
    request = parseRequest(raw);
  } catch {
    return {
      ok: false,
      code: 'failed',
      error: 'Invalid native subagent request.',
    };
  }
  if (selectDaemonDelegationControl()) {
    const daemon = await tryDaemonControl(() =>
      interruptNativeSubagentInDaemon(request),
    );
    if (daemon) return daemon.value;
  }
  return (
    (await interruptNativeSubagentInProcess(request)) ?? {
      ok: false,
      code: 'failed',
      error: "Couldn't interrupt the Claude subagent.",
    }
  );
}

export function registerNativeSubagentHandlers(): void {
  registerIpcHandler<[unknown], NativeSubagentInterruptResult>(
    IPC_CHANNELS.nativeSubagentInterrupt,
    (_event, raw): Promise<NativeSubagentInterruptResult> =>
      interruptNativeSubagent(raw),
  );
}
