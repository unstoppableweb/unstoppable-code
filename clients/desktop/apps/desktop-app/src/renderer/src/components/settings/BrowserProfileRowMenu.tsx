import {
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
} from 'react';
import { HiddenSubtreeContext } from '@canopy/ui-shared/primitives';
import {
  ActionMenuRowStyle,
  Button,
  Menu,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
} from '@canopy/ui-shared/components';
import {
  InfoIcon,
  MoreHorizontalIcon,
  PencilIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';

export type BrowserProfileRowAction = 'rename' | 'details' | 'delete';

interface BrowserProfileRowMenuProps {
  readonly nameIds: string;
  readonly revision: number;
  readonly disabled: boolean;
  readonly testIdPrefix: string;
  readonly onAction: (action: BrowserProfileRowAction) => void;
}

export function BrowserProfileRowMenu({
  nameIds,
  revision,
  disabled,
  testIdPrefix,
  onAction,
}: BrowserProfileRowMenuProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const pageHidden = useContext(HiddenSubtreeContext);
  useEffect(() => {
    if (pageHidden) setOpen(false);
  }, [pageHidden]);
  useEffect(
    () => (): void => {
      setOpen(false);
    },
    [],
  );
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const shownRevision = useRef(revision);
  useEffect(() => {
    if (shownRevision.current === revision) return;
    shownRevision.current = revision;
    const menu = document.getElementById(menuId);
    if (menu?.contains(document.activeElement)) triggerRef.current?.focus();
    setOpen(false);
  }, [revision, menuId]);
  const labelId = useId();
  const pick = (action: BrowserProfileRowAction): void => {
    setOpen(false);
    onAction(action);
  };
  return (
    <>
      <Button
        ref={triggerRef}
        variant="ghost"
        size="sm"
        iconOnly
        disabled={disabled}
        aria-label="Profile actions"
        aria-labelledby={`${labelId} ${nameIds}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-testid={`${testIdPrefix}-actions`}
        onClick={() => setOpen((value) => !value)}
      >
        <span id={labelId} className="sr-only">
          Actions for
        </span>
        <MoreHorizontalIcon size="sm" aria-hidden="true" />
      </Button>
      <Menu
        id={menuId}
        open={open && !pageHidden}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-right"
        interaction="menu"
        aria-labelledby={`${labelId} ${nameIds}`}
        data-testid={`${testIdPrefix}-menu`}
        className="w-48"
      >
        <ActionMenuRowStyle>
          <MenuItem
            data-testid={`${testIdPrefix}-rename`}
            onClick={() => pick('rename')}
          >
            <MenuItemIcon>
              <PencilIcon />
            </MenuItemIcon>
            Rename…
          </MenuItem>
          <MenuItem
            data-testid={`${testIdPrefix}-details`}
            onClick={() => pick('details')}
          >
            <MenuItemIcon>
              <InfoIcon />
            </MenuItemIcon>
            Details…
          </MenuItem>
          <MenuDivider />
          <MenuItem
            tone="destructive"
            data-testid={`${testIdPrefix}-delete`}
            onClick={() => pick('delete')}
          >
            <MenuItemIcon>
              <TrashIcon />
            </MenuItemIcon>
            Delete profile…
          </MenuItem>
        </ActionMenuRowStyle>
      </Menu>
    </>
  );
}
