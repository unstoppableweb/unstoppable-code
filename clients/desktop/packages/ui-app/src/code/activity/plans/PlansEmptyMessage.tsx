import type { JSX } from 'react';

interface PlansEmptyMessageProps {
  readonly canImport: boolean;
}

export function PlansEmptyMessage({
  canImport,
}: PlansEmptyMessageProps): JSX.Element {
  return (
    <p className="text-xs fg-secondary">
      Plans your agent writes appear here.
      {canImport &&
        ' Import a Markdown plan to review it, comment on it, and hand it to an agent.'}
    </p>
  );
}
