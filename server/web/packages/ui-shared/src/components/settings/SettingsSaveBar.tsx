import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  type JSX,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

export const SettingsSaveBarSlotContext = createContext<HTMLElement | null>(
  null,
);

export interface SettingsSaveBarProps {
  readonly status?: ReactNode;
  readonly actions: ReactNode;
  readonly dataTestId?: string;
}

export function SettingsSaveBar({
  status,
  actions,
  dataTestId,
}: SettingsSaveBarProps): JSX.Element {
  const slot = useContext(SettingsSaveBarSlotContext);
  const barRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const node = barRef.current;
    if (node === null) return undefined;
    node.hidden = false;
    return (): void => {
      node.hidden = true;
    };
  });
  const bar = (
    <div
      ref={barRef}
      data-testid={dataTestId}
      data-settings-save-bar=""
      className={`relative z-10 bg-secondary ${slot ? '' : 'sticky bottom-0'}`}
    >
      <span
        aria-hidden="true"
        className="absolute inset-x-0 top-0 h-[var(--border-hairline)] bg-line-base"
      />
      <div className="mx-auto flex w-full max-w-176 items-center justify-between gap-4 px-4 py-3 sm:px-8">
        <div className="min-w-0 text-xs fg-secondary">{status}</div>
        <div className="flex shrink-0 items-center gap-3">{actions}</div>
      </div>
    </div>
  );
  return slot ? createPortal(bar, slot) : bar;
}
