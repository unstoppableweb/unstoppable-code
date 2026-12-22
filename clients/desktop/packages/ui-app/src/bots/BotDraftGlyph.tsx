import type { JSX } from 'react';
import { Surface } from '@canopy/ui-shared/components';

const SIZE_CLASS = { xs: 'size-4', md: 'size-8', xl: 'size-16' } as const;

/**
 * A New Bot draft's avatar before it is named: a dashed circle the size of
 * an `xs` Bot glyph in the sidebar row and the setup's title, an `md` one on
 * a chat's create proposal card, or an `xl` one on the setup's first card.
 */
export function BotDraftGlyph({
  size = 'xs',
  testId,
}: {
  readonly size?: keyof typeof SIZE_CLASS;
  readonly testId?: string;
}): JSX.Element {
  return (
    <span
      aria-hidden
      className={`block ${SIZE_CLASS[size]} shrink-0`}
      {...(testId === undefined ? {} : { 'data-testid': testId })}
    >
      <Surface
        as="span"
        variant="dashed"
        corner="pill"
        extent="parent"
        className="block w-full"
      />
    </span>
  );
}
