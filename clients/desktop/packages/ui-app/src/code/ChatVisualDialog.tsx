'use client';

import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
import { useCallback, useId, useMemo, useState, type JSX } from 'react';
import { allowsAgentVisualRemoteAssets } from '@canopy/app-core';
import { useCapabilities } from '@canopy/app-state';
import {
  AgentVisualFrame,
  Button,
  DialogModal,
  SHARE_ACTION_LABEL,
  SegmentedControl,
} from '@canopy/ui-shared/components';
import type { AgentVisualTheme } from '@canopy/ui-shared/lib';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  CHAT_VISUAL_TEST_IDS,
  type ChatVisualHost,
  type ChatVisualOwner,
} from './chat-visual-host';
import { saveChatVisualAsHtml } from './chat-visual-save';
import { useSharedArtifactShareControl } from '../shared-artifacts/share-control';
import { SharedArtifactShareButton } from '../shared-artifacts/SharedArtifactShareButton';
import { Surface } from '@canopy/ui-shared/components';

export interface ChatVisualDialogProps {
  owner: ChatVisualOwner;
  document: string;
  host: ChatVisualHost;
  theme: AgentVisualTheme;
  initialTab: 'visual' | 'source';
  ownerDocument?: Document;
  onClose: () => void;
}

export function ChatVisualDialog({
  owner,
  document,
  host,
  theme,
  initialTab,
  ownerDocument,
  onClose,
}: ChatVisualDialogProps): JSX.Element {
  const [tab, setTab] = useState(initialTab);
  const network = allowsAgentVisualRemoteAssets(useCapabilities())
    ? 'cdn'
    : 'none';
  const ids = useId();
  const visualTabId = `${ids}-visual-tab`;
  const sourceTabId = `${ids}-source-tab`;
  const panelId = `${ids}-panel`;
  const onOpenLink = useCallback(
    (url: string): void => host.openLink(url),
    [host],
  );
  const save = useCallback(
    (): void =>
      saveChatVisualAsHtml({
        document,
        theme,
        title: owner.reference.title,
        ownerDocument,
        network,
      }),
    [document, theme, owner.reference.title, ownerDocument, network],
  );
  // Share as artifact (CAN-8018), in the same states as the inline frame's
  // action. Sharing closes this dialog first, so the share dialog never
  // stacks on a focus-trapped modal.
  const shareControl = useSharedArtifactShareControl(host.share !== undefined);
  const share = useCallback((): void => {
    onClose();
    host.share?.(owner);
  }, [host, onClose, owner]);
  // The one labeled Share button, top right, with the visual's audience on
  // its glyph (CAN-8230).
  const shareSource = useMemo(
    () => host.shareSource?.(owner) ?? null,
    [host, owner],
  );
  return (
    // Portalled out of the transcript and the Chat visuals panel, so their
    // session replay blocks do not reach the title or the source below.
    <DialogModal
      title={<span className={REPLAY_MASK_CLASS}>{owner.reference.title}</span>}
      onClose={onClose}
      dataTestId={CHAT_VISUAL_TEST_IDS.dialog}
      maxWidth="full"
      maxHeight="100%"
      height="min(90vh, 90dvh)"
      // The tabs stay put and the Source view scrolls inside the card.
      scrollableBody={false}
      trapFocus
      ownerDocument={ownerDocument}
      topRightActions={
        <div className="flex items-center gap-2">
          {shareControl.state === 'hidden' ? null : (
            <SharedArtifactShareButton
              source={shareSource}
              control={shareControl}
              ariaLabel={`${SHARE_ACTION_LABEL} ${owner.reference.title}`}
              dataTestId={CHAT_VISUAL_TEST_IDS.shareButton}
              onShare={share}
            />
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid={CHAT_VISUAL_TEST_IDS.saveButton}
            onClick={save}
          >
            Save as HTML
          </Button>
        </div>
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-3">
        {/* A row, so the track keeps its own width. */}
        <div className="flex">
          <SegmentedControl
            value={tab}
            onChange={setTab}
            label="Visual view"
            semantics="tabs"
            options={[
              {
                value: 'visual',
                label: 'Visual',
                id: visualTabId,
                controls: panelId,
              },
              {
                value: 'source',
                label: 'Source',
                id: sourceTabId,
                controls: panelId,
              },
            ]}
          />
        </div>
        <div
          id={panelId}
          role="tabpanel"
          aria-labelledby={tab === 'visual' ? visualTabId : sourceTabId}
          className="flex min-h-0 flex-1 flex-col"
        >
          {tab === 'visual' ? (
            document.length > 0 ? (
              <AgentVisualFrame
                document={document}
                title={owner.reference.title}
                maxHeight={owner.reference.maxHeight}
                heights={owner.reference.heights}
                theme={theme}
                onOpenLink={onOpenLink}
                variant="expanded"
                frameUrl={host.frameUrl}
                network={network}
                testIds={CHAT_VISUAL_TEST_IDS}
              />
            ) : (
              <p className="text-s fg-secondary">This visual is empty.</p>
            )
          ) : (
            <Surface
              variant="subtle"
              className="flex min-h-0 flex-1 overflow-hidden"
            >
              <CodeBlock
                data-testid={CHAT_VISUAL_TEST_IDS.sourceView}
                variant="document"
                size="xs"
                wrap="all"
                tone="primary"
                replay="block"
                className="min-h-0 flex-1"
                aria-label="Visual source"
              >
                {document.length > 100000
                  ? `${document.slice(0, 100000)}\n… Source preview limited to 100,000 characters.`
                  : document}
              </CodeBlock>
            </Surface>
          )}
        </div>
      </div>
    </DialogModal>
  );
}
