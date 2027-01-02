import type { JSX } from 'react';
import {
  MenuItem,
  MenuItemIcon,
  Tooltip,
  type WorkEntryRowMenuContext,
} from '@canopy/ui-shared/components';
import { AgentIcon } from '@canopy/ui-shared/icons/AppIcons';
import { MIGRATE_TO_BOT_COPY } from '@canopy/ui-app/bots';

export function LegacyTaskMigrateMenuItem({
  menu,
  disabledReason,
  onSelect,
}: {
  readonly menu: WorkEntryRowMenuContext;
  readonly disabledReason: string | undefined;
  readonly onSelect: () => void;
}): JSX.Element {
  return (
    <Tooltip
      label={disabledReason}
      clamp={false}
      replayBlock
      disabled={disabledReason === undefined}
      className="w-full"
      allowShrink
    >
      <span className="w-full" tabIndex={disabledReason ? 0 : undefined}>
        <MenuItem
          onClick={(event): void => {
            event.stopPropagation();
            menu.close();
            onSelect();
          }}
          disabled={disabledReason !== undefined}
          data-testid={menu.testIdFor('-migrate')}
        >
          <MenuItemIcon>
            <AgentIcon />
          </MenuItemIcon>
          {MIGRATE_TO_BOT_COPY.action}
        </MenuItem>
      </span>
    </Tooltip>
  );
}
