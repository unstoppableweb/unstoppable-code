'use client';

import { useRef, type CSSProperties, type JSX, type Ref } from 'react';
import { PICKER_GAP, Menu, type MenuProps } from './Menu';
import { PickerSearchList, type PickerSearchListProps } from './PickerSearch';

type PickerStyle = CSSProperties & {
  '--canopy-picker-minimum-width'?: string;
  '--canopy-picker-maximum-width'?: string;
  '--canopy-picker-trigger-width'?: string;
};

export type PickerSearch<T> = Omit<
  PickerSearchListProps<T>,
  'autoFocus' | 'inputRef'
>;

interface PickerShellProps extends Omit<MenuProps, 'gap' | 'children'> {
  readonly ref?: Ref<HTMLDivElement>;
  readonly gap?: number;
  readonly minimumWidth?: string;
  readonly maximumWidth?: string;
}

export type PickerProps<T = unknown> = PickerShellProps &
  (
    | { readonly children: MenuProps['children']; readonly search?: undefined }
    | {
        readonly search: PickerSearch<T>;
        readonly children?: undefined;
        readonly interaction?: 'manual';
      }
  );

export function Picker<T>({
  ref,
  anchorRef,
  open,
  className = '',
  interaction = 'manual',
  maximumWidth,
  minimumWidth,
  style,
  gap = PICKER_GAP,
  initialFocusRef,
  search,
  children,
  role,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  ...props
}: PickerProps<T>): JSX.Element {
  const searchRef = useRef<HTMLInputElement>(null);
  const focusTarget = initialFocusRef ?? (search ? searchRef : undefined);
  const surfaceRole = role ?? (search ? 'dialog' : undefined);
  const surfaceLabel =
    ariaLabel ??
    (search && ariaLabelledBy === undefined ? search.listLabel : undefined);
  const pickerStyle: PickerStyle = {
    ...(minimumWidth ? { '--canopy-picker-minimum-width': minimumWidth } : {}),
    ...(maximumWidth ? { '--canopy-picker-maximum-width': maximumWidth } : {}),
    '--canopy-picker-trigger-width': `${
      open ? (anchorRef.current?.getBoundingClientRect().width ?? 0) : 0
    }px`,
    ...style,
  };

  return (
    <Menu
      {...props}
      {...(ref ? { ref } : {})}
      {...(focusTarget ? { initialFocusRef: focusTarget } : {})}
      {...(surfaceRole === undefined ? {} : { role: surfaceRole })}
      {...(surfaceLabel === undefined ? {} : { 'aria-label': surfaceLabel })}
      {...(ariaLabelledBy === undefined
        ? {}
        : { 'aria-labelledby': ariaLabelledBy })}
      open={open}
      anchorRef={anchorRef}
      gap={gap}
      interaction={search ? 'manual' : interaction}
      shell="picker"
      className={className}
      style={pickerStyle}
    >
      {search ? (
        <PickerSearchList {...search} inputRef={searchRef} autoFocus={false} />
      ) : (
        children
      )}
    </Menu>
  );
}
