import {
  ledgerViewScopeKey,
  type LedgerViewScope,
} from '@canopy/protocol/ledger-view';
import type { WorkPathPart } from '@canopy/ui-shared/components';

export interface LedgerScopeNames {
  readonly projectName: string;
  readonly taskName: string | null;
}

export type LedgerScopeNamesFor = (
  scope: LedgerViewScope,
) => LedgerScopeNames | null;

export function ledgerScopeWorkPath(
  scope: LedgerViewScope,
  names: LedgerScopeNames | null,
  options: {
    readonly fallback: string;
    readonly onOpenScope?: (scope: LedgerViewScope) => void;
    readonly extra?: readonly WorkPathPart[];
    readonly root?: LedgerViewScope;
  },
): WorkPathPart[] {
  if (
    options.root !== undefined &&
    ledgerViewScopeKey(options.root) === ledgerViewScopeKey(scope)
  ) {
    return options.extra === undefined ? [] : [...options.extra];
  }
  const open =
    options.onOpenScope === undefined
      ? undefined
      : (): void => options.onOpenScope?.(scope);
  const withOpen = (key: string, label: string): WorkPathPart =>
    open === undefined ? { key, label } : { key, label, onOpen: open };
  const parts: WorkPathPart[] =
    names === null
      ? [withOpen('scope', options.fallback)]
      : names.taskName === null
        ? [withOpen('project', names.projectName)]
        : [
            withOpen('project', names.projectName),
            withOpen('task', names.taskName),
          ];
  return options.extra === undefined ? parts : [...parts, ...options.extra];
}
