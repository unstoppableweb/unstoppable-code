import type { JSX } from 'react';
import type { TerminalSession } from '@canopy/protocol/terminal';
import type { ErrorBannerProps } from '@canopy/ui-shared/components';

export interface TerminalPanelHost {
  getBinding: (worktreeKey: string, panelId: string) => string | undefined;
  bindTerminal: (
    worktreeKey: string,
    panelId: string,
    session: TerminalSession,
  ) => boolean;
  prepareWorktree?: (
    projectId: string,
    worktreeId: string,
    worktreeKey: string,
  ) => Promise<void>;
  restoreOnReveal?: boolean;
  ownsRecoveryUi?: boolean;
  registerStart?: (panelId: string, start: () => Promise<void>) => () => void;
  registerRestart?: (
    panelId: string,
    restart: () => Promise<void>,
  ) => () => void;
  onRecoveryError?: (error: unknown) => void;
  onStartingChange?: (starting: boolean) => void;
  ErrorBanner?: (props: ErrorBannerProps) => JSX.Element | null;
}
