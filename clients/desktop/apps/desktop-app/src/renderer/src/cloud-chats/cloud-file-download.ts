import type { CloudChatFileDownloadResult } from '@canopy/desktop-shared/types';
import type { CanopyCoreRelayApi } from '../../../shared/canopy-core-relay';
import type { WebCoreFileLocation } from '@/lib/chat-authority';
import {
  ambiguousDeliverableMessage,
  cloudDeliverableName,
  savedDeliverable,
} from '@/lib/files/saved-deliverables';
import { bareScope, qualifiedId } from '@/stores/chat/web-core/translate';

export { ambiguousDeliverableMessage, cloudDeliverableName };

export type CloudDeliverableDownloadResult =
  | CloudChatFileDownloadResult
  | { readonly ok: false; readonly reason: 'ambiguous' };

export async function downloadCloudDeliverable(
  relay: CanopyCoreRelayApi,
  scope: { readonly projectId: string; readonly worktreeId: string },
  location: WebCoreFileLocation,
): Promise<CloudDeliverableDownloadResult> {
  const name = cloudDeliverableName(location.relativePath);
  if (name === null) return { ok: false, reason: 'not_found' };
  const saved = await savedDeliverable(relay, location.chatId, name, scope);
  if (saved === 'ambiguous') return { ok: false, reason: 'ambiguous' };
  if (saved === null) return { ok: false, reason: 'not_found' };
  return window.api.cloudChats.downloadFile(
    { key: qualifiedId(saved.chatId), ...bareScope(scope) },
    { kind: 'deliverable', id: saved.id, filename: name },
  );
}
