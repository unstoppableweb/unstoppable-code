import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { BadgeTone } from '../lib/badge';
import {
  AlertTriangle,
  CheckIcon,
  CircleCheckIcon,
  CloseIcon,
  PlayIcon,
  PlusIcon,
  QuestionMarkIcon,
  RefreshIcon,
} from '../icons/AppIcons';

export type ItemStateTone =
  | 'active'
  | 'available'
  | 'disabled'
  | 'unavailable'
  | 'add'
  | 'run'
  | 'installed'
  | 'sign-in'
  | 'failed'
  | 'update';

const ItemStateMarksContext = createContext(false);

export function ItemStateMarksProvider({
  enabled,
  children,
}: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <ItemStateMarksContext.Provider value={enabled}>
      {children}
    </ItemStateMarksContext.Provider>
  );
}

export function useItemStateMarks(): boolean {
  return useContext(ItemStateMarksContext);
}

export const ITEM_STATE_LABEL_CLASS: Readonly<Record<ItemStateTone, string>> = {
  active: 'fg-primary',
  available: 'fg-primary',
  disabled: 'fg-tertiary',
  unavailable: 'fg-tertiary',
  add: 'fg-primary',
  run: 'fg-primary',
  installed: 'fg-primary',
  'sign-in': 'fg-primary',
  failed: 'fg-primary',
  update: 'fg-primary',
};

export function StatusToneText({
  tone,
  children,
  size,
  testId,
  status,
}: {
  readonly tone: BadgeTone;
  readonly children: ReactNode;
  readonly size?: 'xs' | 's';
  readonly testId?: string;
  readonly status?: string;
}): JSX.Element {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap fg-primary${size === 'xs' ? ' text-xs' : size === 's' ? ' text-s' : ''}`}
      data-testid={testId}
      data-status={status}
      data-status-tone={tone}
    >
      {tone === 'success' ? (
        <CheckIcon size="xs" aria-hidden className="shrink-0 fg-success" />
      ) : tone === 'warning' ? (
        <AlertTriangle
          width={12}
          height={12}
          aria-hidden="true"
          className="shrink-0 fg-warning"
        />
      ) : tone === 'danger' ? (
        <AlertTriangle
          width={12}
          height={12}
          aria-hidden="true"
          className="shrink-0 fg-destructive"
        />
      ) : null}
      <span>{children}</span>
    </span>
  );
}

function LineMark({
  tone,
  size,
  className,
  children,
}: {
  readonly tone: ItemStateTone;
  readonly size: number;
  readonly className: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <svg
      aria-hidden
      data-item-state-icon={tone}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 ${className}`}
    >
      {children}
    </svg>
  );
}

export function ItemStateMark({
  tone,
  size = 14,
}: {
  readonly tone: ItemStateTone;
  readonly size?: number;
}): JSX.Element {
  const marks = useItemStateMarks();
  switch (tone) {
    case 'active':
      return (
        <LineMark tone={tone} size={size} className="fg-success">
          <path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z" />
        </LineMark>
      );
    case 'available':
      return (
        <LineMark tone={tone} size={size} className="fg-primary">
          <rect width="18" height="18" x="3" y="3" rx="2" />
          <path d="M9 15 15 9" />
        </LineMark>
      );
    case 'disabled':
      return (
        <LineMark tone={tone} size={size} className="fg-tertiary">
          <circle cx="12" cy="12" r="10" />
          <path d="m4.9 4.9 14.2 14.2" />
        </LineMark>
      );
    case 'unavailable':
      return (
        <span aria-hidden data-item-state-icon={tone} className="inline-flex">
          <QuestionMarkIcon
            size="sm"
            aria-hidden
            className="shrink-0 fg-tertiary"
          />
        </span>
      );
    case 'add':
      return (
        <span aria-hidden data-item-state-icon={tone} className="inline-flex">
          <PlusIcon size="sm" aria-hidden className="shrink-0 fg-primary" />
        </span>
      );
    case 'run':
      return (
        <span aria-hidden data-item-state-icon={tone} className="inline-flex">
          <PlayIcon size="sm" aria-hidden className="shrink-0 fg-primary" />
        </span>
      );
    case 'installed':
      return (
        <span aria-hidden data-item-state-icon={tone} className="inline-flex">
          <CircleCheckIcon
            size="sm"
            aria-hidden
            className="shrink-0 fg-secondary"
          />
        </span>
      );
    case 'sign-in':
      return (
        <AlertTriangle
          data-item-state-icon={tone}
          width={13}
          height={13}
          aria-hidden="true"
          className="shrink-0 fg-warning"
        />
      );
    case 'failed':
      return marks ? (
        <span aria-hidden data-item-state-icon={tone} className="inline-flex">
          <CloseIcon
            size="sm"
            aria-hidden
            className="shrink-0 fg-destructive"
          />
        </span>
      ) : (
        <AlertTriangle
          data-item-state-icon={tone}
          width={13}
          height={13}
          aria-hidden="true"
          className="shrink-0 fg-destructive"
        />
      );
    case 'update':
      return (
        <span aria-hidden data-item-state-icon={tone} className="inline-flex">
          {marks ? (
            <RefreshIcon
              size="xs"
              aria-hidden
              className="shrink-0 fg-primary"
            />
          ) : (
            <RefreshIcon
              size="xs"
              aria-hidden
              className="shrink-0 fg-secondary"
            />
          )}
        </span>
      );
  }
}
