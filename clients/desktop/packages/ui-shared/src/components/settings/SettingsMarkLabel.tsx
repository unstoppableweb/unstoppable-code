import type { JSX, ReactNode } from 'react';

export interface SettingsMarkLabelProps {
  /**
   * The thing's mark: a brand logo (a provider's, the multicolor Google one)
   * or a Lucide icon at `size="md"` (16px). One size for every mark in a
   * column: the column holds a larger mark to 16px.
   */
  readonly mark: ReactNode;
  /**
   * `wide` gives a mark that is not square (a card network's) a 32px column
   * and its own size, starting at the row's leading edge.
   */
  readonly markFit?: 'icon' | 'wide';
  readonly title: ReactNode;
  /**
   * A `Badge` after the title, for a fact about the thing itself that the
   * subtitle has no room for (a provider still in Labs).
   */
  readonly badge?: ReactNode;
  /**
   * A `ProviderStatusDot` after the title, for a connection whose state the
   * person scans for (Linear's key). The subtitle still says the state in
   * words.
   */
  readonly status?: ReactNode;
  /** The row's state or detail, in words. */
  readonly subtitle?: ReactNode;
}

/**
 * The label of a Settings row that names a thing (a sign-in method, a place,
 * a service, a provider): its mark in a 16px column of its own, then the
 * title over the subtitle, 16px from the mark. Pass it as a row's `label`
 * and leave the row's `description` empty, so the subtitle sits beside the
 * mark instead of under it.
 */
export function SettingsMarkLabel({
  mark,
  markFit = 'icon',
  title,
  badge,
  status,
  subtitle,
}: SettingsMarkLabelProps): JSX.Element {
  return (
    <span className="flex min-w-0 items-center gap-4">
      <span
        aria-hidden="true"
        data-settings-row-mark={markFit === 'wide' ? 'wide' : ''}
        className={
          markFit === 'wide'
            ? 'flex h-4 w-8 shrink-0 items-center justify-start'
            : 'flex size-4 shrink-0 items-center justify-center *:max-h-4 *:max-w-4'
        }
      >
        {mark}
      </span>
      {/* Fills the row beside the mark, so a subtitle that sizes itself to
          its container (a failure notice) gets the row's width, not the
          title's. */}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        {badge || status ? (
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0">{title}</span>
            {status}
            {badge}
          </span>
        ) : (
          <span className="min-w-0">{title}</span>
        )}
        {subtitle ? (
          <span className="text-caption font-normal text-pretty fg-secondary">
            {subtitle}
          </span>
        ) : null}
      </span>
    </span>
  );
}
