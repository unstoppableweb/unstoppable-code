'use client';

import type { JSX } from 'react';
import type { AppErrorPresentation } from '@canopy/protocol/app-errors';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { CopyButton } from './CopyButton';
import { Disclosure } from './Disclosure';
import { OverlayScrollArea } from './OverlayScrollArea';

export interface AppErrorDetailsProps {
  readonly presentation: Pick<
    AppErrorPresentation,
    'referenceId' | 'rawDetail'
  >;
  readonly dataTestId?: string;
  readonly align?: 'start' | 'center';
  readonly className?: string;
}

export function AppErrorDetails({
  presentation,
  dataTestId = 'app-error-details',
  align = 'start',
  className,
}: AppErrorDetailsProps): JSX.Element {
  const { referenceId, rawDetail } = presentation;
  const centered = align === 'center';
  return (
    <div
      className={`flex min-w-0 flex-col gap-2${centered ? ' items-center' : ''}${className ? ` ${className}` : ''}`}
      data-testid={dataTestId}
    >
      <div className="flex items-center gap-2 text-xs fg-secondary">
        <span>Reference</span>
        <span className="flex items-center">
          <span data-selectable data-testid={`${dataTestId}-reference`}>
            {referenceId}
          </span>
          <CopyButton
            value={referenceId}
            variant="ghost"
            glyphSize="xs"
            ariaLabel="Copy reference"
            title="Copy reference"
            dataTestId={`${dataTestId}-copy`}
          />
        </span>
      </div>
      {rawDetail ? (
        <Disclosure
          label="Technical details"
          dataTestId={`${dataTestId}-raw`}
          className={centered ? 'max-w-full items-center' : undefined}
        >
          <OverlayScrollArea
            className="max-w-full"
            viewportClassName="max-h-64"
            keyboardScrollLabel="Technical details"
          >
            <p
              className={`whitespace-pre-wrap break-words text-xs fg-secondary ${centered ? 'text-left' : ''} ${REPLAY_BLOCK_CLASS}`}
              data-selectable
            >
              {[rawDetail.name, rawDetail.message, rawDetail.stack]
                .filter(Boolean)
                .join('\n')}
            </p>
          </OverlayScrollArea>
        </Disclosure>
      ) : null}
    </div>
  );
}
