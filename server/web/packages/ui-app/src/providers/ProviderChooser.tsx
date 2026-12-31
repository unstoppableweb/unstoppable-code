'use client';

import type { JSX, ReactNode } from 'react';
import type {
  ProviderChoiceModel,
  ProviderChoices,
} from '@canopy/app-state/provider-choice';
import { Heading } from '@canopy/ui-shared/components';
import {
  ProviderChoiceList,
  type ProviderChoiceListProps,
} from './ProviderChoiceList';

export interface ProviderChooserProps<
  TModel extends ProviderChoiceModel,
> extends Pick<
  ProviderChoiceListProps<TModel>,
  | 'presentation'
  | 'renderAction'
  | 'rowChildren'
  | 'renderRow'
  | 'rowError'
  | 'surface'
  | 'ariaLabel'
> {
  readonly choices: Pick<ProviderChoices<TModel>, 'rows' | 'recommended'>;
  readonly title?: ReactNode;
  readonly intro?: ReactNode;
  readonly footer?: ReactNode;
  readonly link?: ReactNode;
  readonly dataTestId?: string;
}

export function ProviderChooser<TModel extends ProviderChoiceModel>({
  choices,
  title,
  intro,
  footer,
  link,
  dataTestId,
  ...list
}: ProviderChooserProps<TModel>): JSX.Element {
  return (
    <div
      className="flex min-w-0 flex-col gap-3"
      {...(dataTestId !== undefined ? { 'data-testid': dataTestId } : {})}
    >
      {title !== undefined || intro !== undefined ? (
        <div className="flex min-w-0 flex-col gap-1">
          {title !== undefined && (
            <Heading level={2} variant="section">
              {title}
            </Heading>
          )}
          {intro !== undefined && (
            <p className="text-xs text-pretty fg-secondary">{intro}</p>
          )}
        </div>
      ) : null}
      <ProviderChoiceList
        {...list}
        rows={choices.rows}
        recommended={choices.recommended}
        layout="flat"
        dataTestId="provider-choice-list"
        {...(footer !== undefined ? { footer } : {})}
      />
      {link}
    </div>
  );
}
