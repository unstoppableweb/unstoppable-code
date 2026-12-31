'use client';

import { lazy, memo, Suspense, type JSX } from 'react';

const LazyAccountProxySwitchPart = lazy(async () => {
  const module = await import('./AccountProxySwitchLine');
  return { default: module.AccountProxySwitchPart };
});

function DeferredAccountProxySwitchPartComponent({
  data,
}: {
  readonly data: unknown;
}): JSX.Element {
  return (
    <Suspense fallback={null}>
      <LazyAccountProxySwitchPart data={data} />
    </Suspense>
  );
}

export const DeferredAccountProxySwitchPart = memo(
  DeferredAccountProxySwitchPartComponent,
);
