'use client';

import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { MoreHorizontalIcon } from '../icons/AppIcons';
import { Button } from '../primitives/Button';
import { ActionMenuRowStyle } from '../primitives/ActionMenuItems';
import {
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  MenuLabel,
} from '../primitives/MenuItem';
import { MENU_GAP, Menu } from '../primitives/Menu';
import { Tooltip } from '../primitives/Tooltip';

export interface DetailMoreMenuItem {
  readonly id: string;
  readonly label: string;
  readonly icon: ReactNode;
  readonly testId: string;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  readonly reason?: string;
  readonly destructive?: boolean;
  readonly separatorBefore?: boolean;
}

export function orderDetailMoreItems(
  own: readonly DetailMoreMenuItem[],
  contributed: readonly DetailMoreMenuItem[],
): readonly DetailMoreMenuItem[] {
  if (contributed.length === 0) return own;
  const firstDestructive = own.findIndex((row) => row.destructive === true);
  if (firstDestructive === -1) return [...own, ...contributed];
  return [
    ...own.slice(0, firstDestructive),
    ...contributed,
    ...own.slice(firstDestructive),
  ];
}

export interface DetailMoreMenuProps {
  readonly name: string;
  readonly items: readonly DetailMoreMenuItem[];
  readonly triggerTestId: string;
  readonly menuTestId: string;
  readonly size?: 'compact';
  readonly variant?: 'secondary' | 'ghost';
  readonly placement?: 'bottom-left' | 'bottom-right';
}

export function DetailMoreMenu({
  name,
  items,
  triggerTestId,
  menuTestId,
  size = 'compact',
  variant = 'secondary',
  placement = 'bottom-left',
}: DetailMoreMenuProps): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  if (items.length === 0) return null;
  return (
    <>
      <span ref={anchorRef} className="inline-flex">
        <Tooltip label="More actions">
          <Button
            ref={triggerRef}
            variant={variant}
            size={size}
            iconOnly
            aria-label={`More actions for ${name}`}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            data-testid={triggerTestId}
            onClick={(): void => setOpen((current) => !current)}
          >
            <MoreHorizontalIcon size="sm" aria-hidden="true" />
          </Button>
        </Tooltip>
      </span>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        returnFocusRef={triggerRef}
        placement={placement}
        gap={MENU_GAP}
        interaction="menu"
        aria-label={`Actions for ${name}`}
        data-testid={menuTestId}
        className="min-w-44 max-w-64"
      >
        <DetailMoreMenuRows
          items={items}
          onClose={(): void => {
            setOpen(false);
            focusMenuTrigger(anchorRef.current);
          }}
        />
      </Menu>
    </>
  );
}

export function focusMenuTrigger(anchor: HTMLElement | null): void {
  anchor?.querySelector('button')?.focus({ preventScroll: true });
}

export function DetailMoreMenuRows({
  items,
  onClose,
}: {
  readonly items: readonly DetailMoreMenuItem[];
  readonly onClose: () => void;
}): JSX.Element {
  const reasonIdBase = useId();
  return (
    <ActionMenuRowStyle>
      {items.map((item, index) => {
        const reasonId = `${reasonIdBase}-${item.id}`;
        const explained = item.disabled === true && item.reason !== undefined;
        return (
          <Fragment key={item.id}>
            {(item.destructive === true || item.separatorBefore === true) &&
            index > 0 ? (
              <MenuDivider />
            ) : null}
            <MenuItem
              tone={item.destructive ? 'destructive' : 'default'}
              disabled={item.disabled}
              aria-describedby={explained ? reasonId : undefined}
              data-testid={item.testId}
              onClick={(): void => {
                onClose();
                item.onSelect();
              }}
            >
              <MenuItemIcon>{item.icon}</MenuItemIcon>
              {item.label}
            </MenuItem>
            {explained ? (
              <MenuLabel
                id={reasonId}
                aria-hidden="true"
                className="whitespace-normal"
              >
                {item.reason}
              </MenuLabel>
            ) : null}
          </Fragment>
        );
      })}
    </ActionMenuRowStyle>
  );
}

const NO_ITEMS: readonly DetailMoreMenuItem[] = [];

interface DetailMoreItemsValue {
  readonly items: readonly DetailMoreMenuItem[];
  readonly recipient: string | null;
  readonly claim: (menuId: string) => () => void;
}

const DetailMoreItemsContext = createContext<DetailMoreItemsValue | null>(null);

export function DetailMoreItemsProvider({
  items,
  children,
}: {
  readonly items: readonly DetailMoreMenuItem[];
  readonly children: ReactNode;
}): JSX.Element {
  const [claimants, setClaimants] = useState<readonly string[]>([]);
  const claim = useCallback((menuId: string): (() => void) => {
    setClaimants((current) => [...current, menuId]);
    return (): void =>
      setClaimants((current) => current.filter((id) => id !== menuId));
  }, []);
  const value = useMemo(
    () => ({ items, recipient: claimants[0] ?? null, claim }),
    [claim, claimants, items],
  );
  return (
    <DetailMoreItemsContext.Provider value={value}>
      {children}
    </DetailMoreItemsContext.Provider>
  );
}

export function useDetailMoreItems(): readonly DetailMoreMenuItem[] {
  const menuId = useId();
  const host = useContext(DetailMoreItemsContext);
  const claim = host?.claim;
  useLayoutEffect(() => claim?.(menuId), [claim, menuId]);
  return host?.recipient === menuId ? host.items : NO_ITEMS;
}

type ContributeDetailMoreItems = (
  key: string,
  items: readonly DetailMoreMenuItem[] | null,
) => void;

const DetailMoreItemsContributionContext =
  createContext<ContributeDetailMoreItems | null>(null);

export function useDetailMoreItemContributions(): {
  readonly items: readonly DetailMoreMenuItem[];
  readonly contribute: ContributeDetailMoreItems;
} {
  const [byKey, setByKey] = useState<
    ReadonlyMap<string, readonly DetailMoreMenuItem[]>
  >(() => new Map());
  const contribute = useCallback<ContributeDetailMoreItems>((key, items) => {
    setByKey((current) => {
      const next = new Map(current);
      if (items === null) next.delete(key);
      else next.set(key, items);
      return next;
    });
  }, []);
  const items = useMemo(() => [...byKey.values()].flat(), [byKey]);
  return { items, contribute };
}

export function DetailMoreItemsContributionProvider({
  contribute,
  children,
}: {
  readonly contribute: ContributeDetailMoreItems;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <DetailMoreItemsContributionContext.Provider value={contribute}>
      {children}
    </DetailMoreItemsContributionContext.Provider>
  );
}

export function useContributeDetailMoreItems(
  key: string,
  items: readonly DetailMoreMenuItem[],
): boolean {
  const contribute = useContext(DetailMoreItemsContributionContext);
  const latest = useRef(items);
  latest.current = items;
  const signature = items
    .map((item) =>
      [
        item.id,
        item.label,
        item.testId,
        item.disabled === true ? '1' : '0',
        item.reason ?? '',
        item.destructive === true ? '1' : '0',
        item.separatorBefore === true ? '1' : '0',
      ].join('\u0000'),
    )
    .join('\u0001');
  useLayoutEffect(() => {
    if (!contribute) return undefined;
    contribute(
      key,
      latest.current.map((item) => ({
        ...item,
        onSelect: (): void =>
          latest.current
            .find((candidate) => candidate.id === item.id)
            ?.onSelect(),
      })),
    );
    return (): void => contribute(key, null);
  }, [contribute, key, signature]);
  return contribute !== null;
}
