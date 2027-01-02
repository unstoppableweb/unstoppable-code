import { useLayoutEffect } from 'react';
import type { TerminalClient } from '@canopy/app-core';
import { bindTerminalClient } from '@canopy/app-state/terminal';
import { cloudTerminalsEnabled } from '@/lib/web-core-scope-capabilities';
import { recordTerminalOutputApplied } from '@/lib/renderer-diagnostics/recorder';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { createDesktopCloudTerminalClient } from './cloud-terminal-client';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  canopyCloudAccountIdentity,
  isConclusiveAccountRead,
} from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import { ipcTerminalClient } from './ipc-terminal-client';
import { publishDirectTerminalOutputProgress } from './terminal-output-progress';
import { createWindowTerminalRouter } from './window-terminal-router';
import {
  createPairedTerminalClient,
  routePairedTerminals,
} from './paired-terminal-client';
import { bindPairedTerminalViews } from './paired-terminal-views';

let windowRouter: TerminalClient | null = null;

function localTerminalClient(): TerminalClient {
  windowRouter ??= createWindowTerminalRouter({
    relay: ipcTerminalClient,
    window: window.api.terminalWindow,
    observeOutput: (event, startedAt) =>
      recordTerminalOutputApplied(event.terminalId, event.seq, startedAt),
    observeProgress: publishDirectTerminalOutputProgress,
  });
  return windowRouter;
}

export function DesktopTerminalRuntime(): null {
  const cloudTerminals = useFeatureFlagsStore((s) =>
    cloudTerminalsEnabled(s.isEnabled),
  );
  useLayoutEffect(() => {
    const local = localTerminalClient();
    const bind = (): (() => void) => {
      const cloud = cloudTerminals
        ? createDesktopCloudTerminalClient(local)
        : null;
      const paired = createPairedTerminalClient();
      const unbindViews = bindPairedTerminalViews(paired);
      const unbind = bindTerminalClient(
        routePairedTerminals(cloud?.client ?? local, paired),
      );
      return (): void => {
        unbind();
        cloud?.dispose();
        unbindViews();
        paired.dispose();
      };
    };
    let dispose = bind();
    let active = true;
    let sequence = 0;
    let identity: string | null | undefined;

    const refresh = (initial = false): void => {
      const current = ++sequence;
      void window.api
        .loadCanopyCloudAccount()
        .then((account) => {
          if (
            !active ||
            current !== sequence ||
            !isConclusiveAccountRead(account)
          )
            return;
          const nextIdentity = canopyCloudAccountIdentity(account);
          if (!initial && nextIdentity !== identity) {
            dispose();
            dispose = bind();
          }
          identity = nextIdentity;
        })
        .catch(() => {});
    };
    const onAccountChanged = (): void => refresh();
    window.addEventListener(
      CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
      onAccountChanged,
    );
    refresh(true);
    return (): void => {
      active = false;
      window.removeEventListener(
        CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
        onAccountChanged,
      );
      dispose();
    };
  }, [cloudTerminals]);
  return null;
}
