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

/**
 * One plan in the Activity card: its status glyph and title. A click opens
 * or loads the plan; the host's other actions are on its right-click menu.
 * A plan with nothing to open opens that menu on click, so its actions stay
 * reachable from the keyboard.
 */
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
  /** False keeps the title out of attributes (a paired computer's plan). */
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

/**
 * The Activity card's plan list: every shown plan, then hidden plans under a
 * `Hidden` label. The section scrolls under its header when it runs long.
 */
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
