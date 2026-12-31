import { lazy, Suspense, type JSX } from 'react';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useRepoRulesModalStore } from '@/stores/repoRulesModalStore';

const RepoRulesModal = lazy(() =>
  import('./RepoRulesModal').then((module) => ({
    default: module.RepoRulesModal,
  })),
);

export function RepoRulesModalHost(): JSX.Element | null {
  const target = useRepoRulesModalStore((state) => state.target);
  const close = useRepoRulesModalStore((state) => state.close);
  const openCount = useRepoRulesModalStore((state) => state.openCount);
  useCurrentUiStateReporter(
    'chat.repoRulesModal',
    target ? { open: true, source: target.source } : null,
  );
  if (!target) return null;
  return (
    <Suspense fallback={null}>
      <RepoRulesModal key={openCount} target={target} onClose={close} />
    </Suspense>
  );
}
