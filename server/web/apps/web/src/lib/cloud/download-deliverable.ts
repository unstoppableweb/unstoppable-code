import { backendApiUrl } from '@/lib/backend-api/base';

export function downloadCloudDeliverable(args: {
  readonly chatId: string;
  readonly deliverableId: string;
}): void {
  const anchor = document.createElement('a');
  anchor.href = backendApiUrl(
    `/cloud/chats/${encodeURIComponent(args.chatId)}/deliverables/${encodeURIComponent(args.deliverableId)}/content`,
  );
  anchor.download = '';
  anchor.target = '_blank';
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
}
