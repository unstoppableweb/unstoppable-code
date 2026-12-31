import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { ApprovalPromptRequest } from '@canopy/protocol/approvals';
import { ToolApprovalCard } from '@canopy/ui-shared/components';

export function registerToolApprovalFileNameSuite(): void {
  it.each<[string, ApprovalPromptRequest['details']]>([
    ['a write', { kind: 'file-write', displayPath: 'src/routes.ts' }],
    [
      'a read',
      { kind: 'tool', toolName: 'Read', displayPath: 'src/routes.ts' },
    ],
  ])(
    'an approval card names the file of %s when no full path crossed (CAN-10760)',
    (_what, details) => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() => {
          root.render(
            <ToolApprovalCard
              pending={{ requestId: 'req-1', title: 'Use a tool', details }}
              onRespond={(): Promise<void> => Promise.resolve()}
            />,
          );
        });
        const named = container.querySelector(
          '[data-testid="tool-approval-relative-file-target"]',
        );
        expect(named?.textContent).toBe('src/routes.ts');
      } finally {
        act(() => root.unmount());
        container.remove();
      }
    },
  );
}
