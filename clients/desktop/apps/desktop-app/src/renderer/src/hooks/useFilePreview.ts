import { useContext, useEffect, useState } from 'react';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import type { FilePreviewResponse } from '@canopy/desktop-shared/types';
import { cloudAttachmentPreview } from '@/cloud-chats/cloud-chat-attachments';
import { ChatMarkdownFileTargetContext } from '@/components/chat/chat-markdown-file-target';
import { readFilePreviewWithRetry } from '@/lib/read-file-preview';

export type FilePreviewState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly preview: FilePreviewResponse }
  | { readonly status: 'failed' };

export function useFilePreview(
  absolutePath: string,
  enabled = true,
  { videoFrame = false }: { readonly videoFrame?: boolean } = {},
): FilePreviewState {
  const [state, setState] = useState<FilePreviewState>({ status: 'loading' });
  const chatTarget = useContext(ChatMarkdownFileTargetContext);
  const isPairedScope =
    chatTarget !== null && isPairedComputerId(chatTarget.projectId);
  useEffect(() => {
    if (!enabled) return undefined;
    if (isPairedScope) {
      setState({ status: 'failed' });
      return undefined;
    }
    const cloud = cloudAttachmentPreview(absolutePath);
    if (cloud !== undefined) {
      setState({ status: 'ready', preview: cloud });
      return undefined;
    }
    const read = new AbortController();
    setState({ status: 'loading' });
    void readFilePreviewWithRetry(
      videoFrame ? { absolutePath, videoFrame } : { absolutePath },
      read.signal,
    )
      .then((preview) => {
        if (!read.signal.aborted) setState({ status: 'ready', preview });
      })
      .catch(() => {
        if (!read.signal.aborted) setState({ status: 'failed' });
      });
    return (): void => read.abort();
  }, [absolutePath, enabled, isPairedScope, videoFrame]);
  return state;
}
