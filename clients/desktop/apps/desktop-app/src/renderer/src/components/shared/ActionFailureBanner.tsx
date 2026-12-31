import { useEffect, useLayoutEffect, type JSX } from 'react';
import {
  ComposerNoticeClaimed,
  ErrorBanner,
  Surface,
  useComposerNoticeRankContext,
  useComposerNoticeSlot,
  useInsideComposerNoticeStack,
} from '@canopy/ui-shared/components';
import {
  dismissActionFailure,
  registerActionFailurePlace,
  retryActionFailure,
  useActionFailureStore,
  yieldActionFailure,
  type ActionFailurePlace,
} from '@/stores/actionFailureStore';

const INSET_CLASSES = {
  bar: 'electron-no-drag shrink-0 px-3 pt-2',
  sections: 'shrink-0 px-3 py-2',
  browser: 'shrink-0 px-2 py-2',
  page: 'electron-no-drag shrink-0 px-4 pt-2',
  dialog: 'pt-4',
} as const;

export function ActionFailureBanner({
  place,
  shown = true,
  inset,
}: {
  readonly place: ActionFailurePlace;
  readonly shown?: boolean;
  readonly inset?: keyof typeof INSET_CLASSES | 'content' | 'contentUnderBar';
}): JSX.Element | null {
  const failure = useActionFailureStore((state) => {
    const latest = state.failures[place];
    return latest?.corner ? undefined : latest;
  });
  useLayoutEffect(
    () => (shown ? registerActionFailurePlace(place) : undefined),
    [place, shown],
  );
  const rank = useComposerNoticeRankContext();
  const inComposer = useInsideComposerNoticeStack();
  const slot = useComposerNoticeSlot(
    failure && shown && inComposer ? rank : null,
    {
      label: 'action-failure',
      onOutranked: (): void => {
        if (failure) yieldActionFailure(place, failure.seq);
      },
    },
  );
  const seqWaiting = slot === 'waiting' ? failure?.seq : undefined;
  useEffect(() => {
    if (seqWaiting !== undefined) yieldActionFailure(place, seqWaiting);
  }, [place, seqWaiting]);
  if (!failure || slot !== 'shown' || (inComposer && !shown)) return null;
  const { seq, retry, retryLabel } = failure;
  const banner = (
    <ErrorBanner
      key={seq}
      className=""
      error={failure.message}
      errorSource={failure.source}
      errorRecordingDisabled={failure.recorded}
      testId="action-failure"
      dismissTestId="action-failure-dismiss"
      onDismiss={(): void => dismissActionFailure(place, seq)}
      {...(failure.details === undefined ? {} : { details: failure.details })}
      {...(retry
        ? {
            onRetry: (): void => void retryActionFailure(place, seq),
            retrying: failure.retrying,
            ...(retryLabel === undefined ? {} : { retryLabel }),
          }
        : {})}
    />
  );
  if (inComposer)
    return <ComposerNoticeClaimed>{banner}</ComposerNoticeClaimed>;
  if (inset === undefined) return banner;
  if (inset === 'content')
    return (
      <Surface variant="pane" dragRegion={false} className="sticky top-0 z-10">
        <div className="pt-4">{banner}</div>
      </Surface>
    );
  if (inset === 'contentUnderBar')
    return (
      <Surface variant="pane" dragRegion={false} className="sticky top-10 z-10">
        <div className="py-2">{banner}</div>
      </Surface>
    );
  return <div className={INSET_CLASSES[inset]}>{banner}</div>;
}
