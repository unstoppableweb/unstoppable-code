import {
  buildAgentVisualExportDocument,
  downloadBlob,
  type AgentVisualNetworkAccess,
  type AgentVisualTheme,
} from '@canopy/ui-shared/lib';

export function chatVisualFilename(title: string): string {
  const safe = title
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 100);
  return `${safe || 'visual'}.html`;
}

export function saveChatVisualAsHtml({
  document: visual,
  theme,
  title,
  ownerDocument,
  network,
}: {
  document: string;
  theme: AgentVisualTheme;
  title: string;
  ownerDocument?: Document;
  network: AgentVisualNetworkAccess;
}): void {
  const blob = new Blob(
    [buildAgentVisualExportDocument(visual, theme, title, { network })],
    {
      type: 'text/html;charset=utf-8',
    },
  );
  downloadBlob(blob, chatVisualFilename(title), ownerDocument);
}
