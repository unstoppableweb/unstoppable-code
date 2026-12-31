import type { JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
import type { CapabilityUnavailable } from '@canopy/protocol/capability-bundle';

export interface CapabilityPrune {
  readonly kind: CapabilityUnavailable['ref']['kind'];
  readonly displayName?: string;
  readonly ref?: CapabilityUnavailable['ref'];
}

const UNNAMED: Record<CapabilityPrune['kind'], string> = {
  skill: 'A skill',
  plugin: 'A plugin',
  mcpServer: 'An MCP server',
};

export function capabilityPruneNoticeMessage(
  pruned: readonly CapabilityPrune[],
): string {
  const named = pruned.flatMap((entry) =>
    entry.displayName === undefined ? [] : [entry.displayName],
  );
  const unnamed = pruned.length - named.length;
  let subject: string;
  if (pruned.length === 1) {
    subject = named[0] ?? UNNAMED[pruned[0].kind];
  } else if (named.length === 0) {
    subject = `${String(pruned.length)} plugins, skills, or MCP servers`;
  } else if (named.length === 2 && unnamed === 0) {
    subject = `${named[0]} and ${named[1]}`;
  } else {
    const shown = named.slice(0, 2);
    const more = pruned.length - shown.length;
    subject =
      shown.length === 1
        ? `${shown[0]} and ${String(more)} more`
        : `${shown.join(', ')}, and ${String(more)} more`;
  }
  return pruned.length === 1
    ? `${subject} was removed from this chat because it's no longer available.`
    : `${subject} were removed from this chat because they're no longer available.`;
}

export function CapabilityPruneNotice({
  pruned,
  onDismiss,
}: {
  readonly pruned: readonly CapabilityPrune[];
  readonly onDismiss: () => void;
}): JSX.Element | null {
  if (pruned.length === 0) return null;
  return (
    <Notice
      icon={null}
      data-testid="chat-capability-prune-notice"
      actions={<NoticeButton onClick={onDismiss}>Dismiss</NoticeButton>}
    >
      {capabilityPruneNoticeMessage(pruned)}
    </Notice>
  );
}
