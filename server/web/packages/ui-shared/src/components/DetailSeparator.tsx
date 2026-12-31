import { Fragment, type JSX, type ReactNode } from 'react';

export function DetailSeparator(): JSX.Element {
  return (
    <span className="shrink-0 px-1.5">
      <span aria-hidden="true">·</span>
      <span className="sr-only">, </span>
    </span>
  );
}

export function joinDetails(
  parts: readonly (ReactNode | null | undefined | false)[],
): ReactNode {
  const shown = parts.filter(
    (part): part is ReactNode =>
      part !== null && part !== undefined && part !== false && part !== '',
  );
  if (shown.length === 0) return null;
  return shown.map((part, index) => (
    <Fragment key={index}>
      {index > 0 && <DetailSeparator />}
      {part}
    </Fragment>
  ));
}
