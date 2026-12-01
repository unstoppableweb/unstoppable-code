'use client';

import type { JSX } from 'react';
import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';
import { OrchestratorOverlay } from '@canopy/ui-app/orchestrator/OrchestratorOverlay';
import { OrchestratorTopBar } from '@canopy/ui-app/orchestrator/OrchestratorTopBar';
import { RemoteControlAppAdvisorChat } from './remote-control-app-advisor-chat';
import { RemoteControlAppAdvisorNavControls } from './remote-control-app-advisor-nav';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import type { RemoteControlSessionShellState } from './remote-control-types';

/**
 * Full-container App Advisor overlay (CAN-2567), following the
 * `codeSelection` viewer pattern in `RemoteControlShell.renderChatCenter`: while
 * open, the normal center content gets `hidden` (staying mounted) and this
 * section fills the container. It lives INSIDE the responsive shell column,
 * so the mobile dvh/safe-area math is inherited — no extra viewport handling
 * here.
 */
export interface RemoteControlAppAdvisorOverlayProps {
  readonly sessionId: string;
  readonly state: RemoteControlSessionShellState;
  readonly visibleStatus: RemoteControlConnectionStatus;
  readonly commandsDisabled: boolean;
  readonly onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
  readonly selectedWorkEntryId?: string;
  readonly onViewedChatChange?: (chatId: string | null) => void;
  /** A chat to open in the selected Work Entry; see `RemoteControlAppAdvisorChat`. */
  readonly requestedChat?: { readonly chatId: string } | null;
  readonly onRequestedChatHandled?: (request: {
    readonly chatId: string;
  }) => void;
  readonly navCollapsed: boolean;
  readonly onBack: () => void;
  readonly onToggleNavCollapsed: () => void;
  readonly onOpenSettings?: () => void;
  readonly onCreateWorkEntry: () => void;
  readonly onClose: () => void;
  /**
   * Mobile full-screen treatment: a taller header bar and a ≥44px
   * touch-target close button, mirroring `RemoteControlCodeViewerPanel`'s mobile
   * close affordance.
   */
  readonly mobile?: boolean;
}

export function RemoteControlAppAdvisorOverlay({
  sessionId,
  state,
  visibleStatus,
  commandsDisabled,
  onSendCommand,
  selectedWorkEntryId,
  onViewedChatChange,
  requestedChat,
  onRequestedChatHandled,
  navCollapsed,
  onBack,
  onToggleNavCollapsed,
  onOpenSettings,
  onCreateWorkEntry,
  onClose,
  mobile = false,
}: RemoteControlAppAdvisorOverlayProps): JSX.Element {
  return (
    <OrchestratorOverlay
      extent="overlay"
      testId="remote-control-app-advisor-overlay"
      titlebar={
        <OrchestratorTopBar
          presentation="content"
          testIdPrefix="remote-control-app-advisor"
          mobile={mobile}
          onClose={onClose}
          controls={
            navCollapsed ? (
              <RemoteControlAppAdvisorNavControls
                collapsed
                onBack={onBack}
                onToggleCollapsed={onToggleNavCollapsed}
                onOpenSettings={onOpenSettings}
                onCreateWorkEntry={onCreateWorkEntry}
              />
            ) : null
          }
        />
      }
    >
      <RemoteControlAppAdvisorChat
        sessionId={sessionId}
        state={state}
        visibleStatus={visibleStatus}
        commandsDisabled={commandsDisabled}
        onSendCommand={onSendCommand}
        selectedWorkEntryId={selectedWorkEntryId}
        onViewedChatChange={onViewedChatChange}
        requestedChat={requestedChat}
        onRequestedChatHandled={onRequestedChatHandled}
      />
    </OrchestratorOverlay>
  );
}
