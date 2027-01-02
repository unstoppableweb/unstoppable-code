import { type JSX, useCallback, useMemo } from 'react';
import { type ShareGateContext, useShareAccess } from './useShareAccess';
import {
  SHARE_COLLECTION_GATE_CONTEXT,
  SHARE_PIPELINE_GATE_CONTEXT,
  SHARE_PLUGIN_GATE_CONTEXT,
  SHARE_SKILL_GATE_CONTEXT,
} from '@/lib/share-gate-context';

export type ShareActionKind =
  | 'skill'
  | 'pipeline'
  | 'automation'
  | 'agent'
  | 'collection'
  | 'plugin'
  | 'artifact';

const GATE_CONTEXT: Record<ShareActionKind, ShareGateContext | null> = {
  skill: SHARE_SKILL_GATE_CONTEXT,
  pipeline: SHARE_PIPELINE_GATE_CONTEXT,
  collection: SHARE_COLLECTION_GATE_CONTEXT,
  plugin: SHARE_PLUGIN_GATE_CONTEXT,
  automation: null,
  agent: null,
  artifact: null,
};

export interface ShareAction {
  canShare: (kind: ShareActionKind) => boolean;
  share: (
    kind: ShareActionKind,
    open: () => void,
    onCancelled?: () => void,
  ) => void;
  shareGateModal: JSX.Element | null;
}

export function useShareAction(): ShareAction {
  const { requestShare, shareGateModal } = useShareAccess();
  const canShare = useCallback((): boolean => true, []);
  const share = useCallback(
    (
      kind: ShareActionKind,
      open: () => void,
      onCancelled?: () => void,
    ): void => {
      const context = GATE_CONTEXT[kind];
      if (context === null) {
        open();
        return;
      }
      requestShare(context, open, onCancelled);
    },
    [requestShare],
  );
  return useMemo(
    () => ({ canShare, share, shareGateModal }),
    [canShare, share, shareGateModal],
  );
}
