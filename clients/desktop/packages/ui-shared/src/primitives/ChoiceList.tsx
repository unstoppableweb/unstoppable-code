'use client';

import {
  forwardRef,
  useId,
  useMemo,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { HAIRLINE_INSET_RING_CLASS } from '../lib/row-chips';
import {
  ChoiceListContext,
  type ChoiceListContextValue,
} from './choice-list-context';
import { OverlayScrollArea } from './OverlayScrollArea';

interface ChoiceListBaseProps {
  readonly children: ReactNode;
  readonly 'data-testid'?: string;
  readonly height?: 'bounded';
  readonly className?: string;
  readonly kind?: 'checkbox' | 'radio';
  readonly onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
}

export type ChoiceListProps = ChoiceListBaseProps &
  (
    | { readonly 'aria-label': string; readonly 'aria-labelledby'?: string }
    | { readonly 'aria-label'?: string; readonly 'aria-labelledby': string }
  );

export const ChoiceList = forwardRef<HTMLDivElement, ChoiceListProps>(
  function ChoiceList(
    {
      'aria-label': ariaLabel,
      'aria-labelledby': ariaLabelledBy,
      children,
      'data-testid': dataTestId,
      className = '',
      height,
      kind = 'checkbox',
      onKeyDown,
    },
    ref,
  ): JSX.Element {
    const radio = kind === 'radio';
    const radioName = useId();
    const context = useMemo<ChoiceListContextValue>(
      () => ({ radioName: radio ? radioName : undefined }),
      [radio, radioName],
    );
    return (
      <ChoiceListContext.Provider value={context}>
        <div
          className={`flex flex-col overflow-hidden rounded-lg ${HAIRLINE_INSET_RING_CLASS} ring-line-base ${height === 'bounded' ? 'max-h-72' : ''} ${className}`}
        >
          <OverlayScrollArea
            viewportRef={ref}
            viewportProps={{
              role: radio ? 'radiogroup' : 'group',
              'aria-label': ariaLabel,
              'aria-labelledby': ariaLabelledBy,
              onKeyDown,
              ...(dataTestId === undefined
                ? {}
                : { 'data-testid': dataTestId }),
            }}
            viewportClassName="overflow-x-hidden"
            thumbEndInset={12}
          >
            <div className="flex flex-col divide-y">{children}</div>
          </OverlayScrollArea>
        </div>
      </ChoiceListContext.Provider>
    );
  },
);
