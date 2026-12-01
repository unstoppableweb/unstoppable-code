import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import {
  SHARED_RUN_PACKAGE_VERSION,
  type SharedRunDetail,
  type SharedRunPackage,
} from '@canopy/protocol/runs';
import type { RemoteControlChatMessageView } from '@/components/remote-control/remote-control-types';

/**
 * Assemble the downloadable run-package envelope from an assembled viewer
 * detail. Pure so the download path can be unit-tested without the DOM: the
 * client component only owns the Blob/anchor click.
 */
export function buildRunPackage(
  detail: SharedRunDetail,
  generatedAt: string,
): SharedRunPackage {
  return {
    packageVersion: SHARED_RUN_PACKAGE_VERSION,
    generatedAt,
    run: detail,
  };
}

/**
 * Project a wire `RemoteControlChatMessage` into the loose view shape the shared
 * `ChatMessageRenderer` consumes (it narrows `parts` structurally, so the
 * projected parts render drop-in).
 */
export function toRunMessageView(
  message: RemoteControlChatMessage,
): RemoteControlChatMessageView {
  return {
    scope: 'worktree',
    localChatId: message.chatId,
    localMessageId: message.messageId,
    role: message.role,
    status: message.status,
    content: message.text,
    occurredAt: new Date(message.createdAtMs).toISOString(),
    parts: message.parts,
  };
}

export function formatRunTokens(value: number): string {
  return value.toLocaleString();
}

export function formatRunCost(value: number): string {
  // Sub-dollar runs need more precision than 2 decimals to read as non-zero.
  return `$${value.toFixed(value < 1 ? 4 : 2)}`;
}

export function formatRunDuration(ms: number | undefined): string | null {
  if (ms === undefined || ms <= 0) {
    return null;
  }
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}
