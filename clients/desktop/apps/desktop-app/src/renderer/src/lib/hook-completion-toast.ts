import { readHookChatStartNotice } from '@canopy/desktop-shared/lib/hook-chat-start-notice';
import type { HookCompleteEvent } from '@canopy/desktop-shared/types';

export interface HookCompletionToast {
  message: string;
  type: 'error' | 'warning';
}

const MAX_HOOK_FAILURE_TOAST_DETAIL_CHARS = 360;

function formatHookFailureDetail(output: string): string | null {
  const detail = output
    .trim()
    .split(/\s*\r?\n\s*/)
    .filter((line) => line.length > 0)
    .join(' ');
  if (!detail) {
    return null;
  }

  if (detail.length <= MAX_HOOK_FAILURE_TOAST_DETAIL_CHARS) {
    return detail;
  }

  return `${detail.slice(0, MAX_HOOK_FAILURE_TOAST_DETAIL_CHARS).trimEnd()}...`;
}

export function buildHookCompletionToast(
  event: HookCompleteEvent,
): HookCompletionToast | null {
  if (event.result.success) {
    return null;
  }

  const notice = readHookChatStartNotice(event);
  if (notice !== undefined) return { message: notice, type: 'error' };

  const prefix = event.hook.label;
  if (event.result.stopped && event.result.exitCode === 2) {
    return {
      message: `${prefix} did not run because its if-command stopped the hook.`,
      type: 'warning',
    };
  }

  if (event.result.stopped) {
    return {
      message: `${prefix} stopped`,
      type: 'warning',
    };
  }

  if (event.result.timedOut) {
    return {
      message: `${prefix} timed out`,
      type: 'error',
    };
  }

  const detail = formatHookFailureDetail(event.result.output);
  if (detail) {
    return {
      message: `${prefix} failed — exit ${event.result.exitCode ?? 'unknown'}: ${detail}`,
      type: 'error',
    };
  }

  return {
    message: `${prefix} failed — exit ${event.result.exitCode ?? 'unknown'}`,
    type: 'error',
  };
}
