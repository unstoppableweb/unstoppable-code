import type { JSX } from 'react';
import {
  readRemoteControlChatOriginMarker,
  type RemoteControlChatOriginMarkerKind,
} from '@canopy/protocol/remote-control/shell';
import {
  ApprovalSafetyDeniedNotice,
  ChatAutomationStartedMarker,
  ChatHookStartedBanner,
  ChatPullRequestWorkflowMarker,
  ChatRebaseResolutionMarker,
  ChatRevertMarker,
  ClaudeTerminalSyncWarningNotice,
} from '@canopy/ui-shared/components';
import { triggerDisplayName } from './activity/remote-control-hooks-section-mapper';

/**
 * A paired computer's origin or change marker (CAN-9201), drawn with the
 * shared markers the desktop transcript uses. The hook shows by the name
 * desktop gives it (CAN-9379), as plain text: the web has no Hooks page.
 */
export function OriginMarkerPart({
  kind,
  data,
}: {
  readonly kind: RemoteControlChatOriginMarkerKind;
  readonly data: unknown;
}): JSX.Element | null {
  const marker = readRemoteControlChatOriginMarker(kind, data);
  if (!marker) return null;
  const timestamp = marker.occurredAt;
  switch (marker.kind) {
    case 'hook_start':
      return (
        <ChatHookStartedBanner
          hookName={triggerDisplayName(marker.hookName)}
          timestamp={timestamp}
        />
      );
    case 'automation_start':
      return (
        <ChatAutomationStartedMarker
          {...(marker.activityName
            ? { activityName: marker.activityName }
            : {})}
          timestamp={timestamp}
        />
      );
    case 'terminal_sync_warning':
      return (
        <ClaudeTerminalSyncWarningNotice
          {...(marker.message !== undefined ? { message: marker.message } : {})}
        />
      );
    case 'revert':
      return (
        <ChatRevertMarker fileCount={marker.fileCount} timestamp={timestamp} />
      );
    case 'rebase_resolution':
      return (
        <ChatRebaseResolutionMarker
          kind={marker.conflict}
          repoName={marker.repoName}
          branchName={marker.branchName}
          timestamp={timestamp}
        />
      );
    case 'pull_request_workflow':
      return (
        <ChatPullRequestWorkflowMarker
          kind={marker.workflow}
          {...(marker.repoName !== undefined
            ? { repoName: marker.repoName }
            : {})}
          {...(marker.branchName !== undefined
            ? { branchName: marker.branchName }
            : {})}
          timestamp={timestamp}
        />
      );
    case 'safety_denial':
      return (
        <ApprovalSafetyDeniedNotice
          reason={marker.reason}
          command={marker.command}
        />
      );
  }
}
