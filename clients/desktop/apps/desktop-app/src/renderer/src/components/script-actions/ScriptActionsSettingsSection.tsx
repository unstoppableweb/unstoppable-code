import type { JSX } from 'react';
import { ScriptActionsReview } from '@canopy/ui-app/script-actions';
import { useChatStore } from '@/stores/chatStore';
import { useDesktopScriptActionsReviewProps } from './desktopScriptActions';
import { Heading, Surface } from '@canopy/ui-shared/components';

interface ScriptActionsSettingsSectionProps {
  readonly projectId: string;
  readonly fallbackWorktreeId?: string;
  readonly surface?: 'card' | 'plain';
}

export function ScriptActionsSettingsSection({
  projectId,
  fallbackWorktreeId,
  surface = 'card',
}: ScriptActionsSettingsSectionProps): JSX.Element {
  const reviewProps = useDesktopScriptActionsReviewProps();
  const selected = useChatStore((state) => state.selectedWorktree);
  const worktreeId =
    selected !== null && selected.projectId === projectId
      ? selected.worktreeId
      : fallbackWorktreeId;
  const noWorktreeNote = (
    <p className="text-xs fg-secondary">
      Open a worktree in this project to review the scripts found in it.
    </p>
  );
  if (worktreeId === undefined)
    return surface === 'card' ? (
      <Surface
        as="section"
        variant="outline"
        padding="compact"
        gap="tight"
        data-testid="script-actions-settings-no-worktree"
      >
        <Heading level={3} variant="title">
          Detected scripts
        </Heading>
        {noWorktreeNote}
      </Surface>
    ) : (
      <section
        className="flex flex-col gap-1"
        data-testid="script-actions-settings-no-worktree"
      >
        {noWorktreeNote}
      </section>
    );
  const review = (
    <ScriptActionsReview
      {...reviewProps}
      projectId={projectId}
      worktreeId={worktreeId}
    />
  );
  return surface === 'card' ? (
    <Surface
      variant="outline"
      padding="compact"
      data-testid="script-actions-settings"
    >
      {review}
    </Surface>
  ) : (
    <div data-testid="script-actions-settings">{review}</div>
  );
}
