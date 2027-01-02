'use client';

import type { JSX, MouseEvent, ReactNode } from 'react';
import {
  ActivityCardGroup,
  ActivityCardItem,
  StatusGlyph,
  type ActionMenuItem,
} from '@canopy/ui-shared/components';
import type { PlanDisplayStatusKind } from '@canopy/ui-shared/lib';
import { ActivityCardRowMenu } from '../ActivityCardRowMenu';
import { planCardStatusGlyph } from './planCardStatusGlyph';

export function PlanCardRow({
  title,
  status,
  menuItems,
  onOpen,
  titleAttribute = true,
  testId,
  menuTestId,
}: {
  readonly title: string;
  readonly status: PlanDisplayStatusKind;
  readonly menuItems: readonly ActionMenuItem[];
  readonly onOpen?: () => void;
  readonly titleAttribute?: boolean;
  readonly testId: string;
  readonly menuTestId?: string;
}): JSX.Element {
  return (
    <ActivityCardRowMenu
      items={menuItems}
      {...(menuTestId === undefined ? {} : { testId: menuTestId })}
    >
      {(openMenu): JSX.Element => {
        const onClick =
          onOpen ??
          (openMenu === undefined
            ? undefined
            : (event: MouseEvent<HTMLButtonElement>): void =>
                openMenu(event.currentTarget));
        return (
          <ActivityCardItem
            icon={<StatusGlyph state={planCardStatusGlyph(status)} />}
            label={title}
            {...(titleAttribute ? { title } : {})}
            testId={testId}
            {...(onClick === undefined ? {} : { onClick })}
          />
        );
      }}
    </ActivityCardRowMenu>
  );
}

export function PlansCardList<T>({
  shownPlans,
  hiddenPlans,
  renderRow,
  testId,
}: {
  readonly shownPlans: readonly T[];
  readonly hiddenPlans: readonly T[];
  readonly renderRow: (plan: T) => ReactNode;
  readonly testId: string;
}): JSX.Element {
  return (
    <div className="flex flex-col" data-testid={testId}>
      {shownPlans.map(renderRow)}
      {hiddenPlans.length > 0 ? (
        <>
          <ActivityCardGroup>Hidden</ActivityCardGroup>
          {hiddenPlans.map(renderRow)}
        </>
      ) : null}
    </div>
  );
}
