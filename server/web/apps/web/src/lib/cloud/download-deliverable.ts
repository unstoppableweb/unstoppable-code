import { backendApiUrl } from '@/lib/backend-api/base';

export function downloadCloudDeliverable(args: {
  readonly chatId: string;
  readonly deliverableId: string;
}): void {
  const anchor = document.createElement('a');
  anchor.href = backendApiUrl(
    `/cloud/chats/${encodeURIComponent(args.chatId)}/deliverables/${encodeURIComponent(args.deliverableId)}/content`,
  );
  // Keep the authenticated proxy response browser-managed so large files can
  // stream directly to disk. The download attribute prevents an error body
  // from replacing the portal; target is a fallback for browsers that ignore
  // download, and Content-Disposition still supplies the saved filename.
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
