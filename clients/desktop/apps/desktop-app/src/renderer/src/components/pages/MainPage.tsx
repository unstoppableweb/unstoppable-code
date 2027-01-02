import { memo, type JSX } from 'react';
import { WorktreeManager } from '../worktree/WorktreeManager';

export const MainPage = memo(function MainPage(): JSX.Element {
  return (
    <div data-testid="page-main" className="h-full">
      <WorktreeManager />
    </div>
  );
});
