import type { JSX } from 'react';
import { McpOAuthBrowser } from '@/components/plugins/McpOAuthBrowser';
import { useTryItSetupPane } from '@/stores/tryItSetupPaneStore';

export function TryItSetupPaneHost({
  projectId,
  worktreeId,
  chatId,
  visible,
}: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  visible: boolean;
}): JSX.Element | null {
  const pane = useTryItSetupPane({ projectId, worktreeId, chatId });
  if (!pane) return null;
  return (
    <McpOAuthBrowser
      key={pane.url}
      url={pane.url}
      owner={pane.attempt}
      title={`Authorize ${pane.capabilityName}`}
      visible={visible}
      allowExternalOpen={false}
      focusOnOpen
      onClose={pane.onClose}
      onError={pane.onError}
      testId="try-it-setup-pane"
      className="absolute inset-0 z-20 flex flex-col bg-base px-4 pt-3 @min-[40rem]/try-it:static @min-[40rem]/try-it:z-auto @min-[40rem]/try-it:w-[min(28rem,45%)] @min-[40rem]/try-it:min-w-72 @min-[40rem]/try-it:shrink-0 @min-[40rem]/try-it:border-l"
    />
  );
}
