'use client';

import {
  useEffect,
  useMemo,
  useRef,
  type JSX,
  type HTMLAttributes,
  type MouseEvent,
  type PointerEvent,
  type Ref,
} from 'react';
import { PencilIcon } from '../../icons';
import {
  BUBBLE_SURFACE_CLASS,
  BUBBLE_INFO_SURFACE_CLASS,
  BUBBLE_MUTED_SURFACE_CLASS,
} from '../bubble-badge';
import { Button } from '../../primitives/Button';
import { CopyButton } from '../../primitives/CopyButton';
import { Notice } from '../../primitives/Notice';
import { Surface } from '../../primitives/Surface';
import { MessageEditCard } from './MessageEditCard';
import type { BotColor } from '@canopy/protocol/bot-glyph';
import { BotTintLayer } from '../bots/BotIdentityDirectory';

export const MESSAGE_NO_LONGER_EDITABLE_NOTICE =
  'This message is no longer available to edit.';

const EXCLUDED_TARGET_SELECTOR = [
  'button',
  'a[href]',
  'input',
  'textarea',
  'select',
  'summary',
  'label',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="option"]',
  '[role="radio"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="treeitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[data-no-double-click-edit]',
].join(',');

export type MessageEditHandler = () => void | Promise<void>;

export interface DoubleClickToEditProps {
  onPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  onPointerCancel?: () => void;
  onMouseDown?: (event: MouseEvent<HTMLElement>) => void;
  onMouseUp?: (event: MouseEvent<HTMLElement>) => void;
  onDoubleClick?: (event: MouseEvent<HTMLElement>) => void;
  'data-double-click-edit'?: 'true';
}

function isExcludedTarget(
  surface: HTMLElement,
  target: EventTarget | null,
): boolean {
  if (!(target instanceof Element) || !surface.contains(target)) return true;
  const control = target.closest(EXCLUDED_TARGET_SELECTOR);
  return control !== null && surface.contains(control);
}

function selectionIntersects(surface: HTMLElement): boolean {
  const selection = surface.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed) return false;
  for (let index = 0; index < selection.rangeCount; index += 1) {
    if (selection.getRangeAt(index).intersectsNode(surface)) return true;
  }
  return false;
}

function isSynthesizedTouch(event: MouseEvent<HTMLElement>): boolean {
  const capabilities: unknown = Reflect.get(
    event.nativeEvent,
    'sourceCapabilities',
  );
  return (
    typeof capabilities === 'object' &&
    capabilities !== null &&
    Reflect.get(capabilities, 'firesTouchEvents') === true
  );
}

function isPrimaryUnmodified(event: MouseEvent<HTMLElement>): boolean {
  return (
    event.button === 0 &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey
  );
}

export function useDoubleClickToEdit(
  onEdit: MessageEditHandler | undefined,
): DoubleClickToEditProps {
  const gesture = useRef({
    armed: false,
    pointerType: '',
    protectedSelection: false,
    pending: false,
  });
  const latestEdit = useRef(onEdit);
  useEffect(() => {
    latestEdit.current = onEdit;
  }, [onEdit]);
  const editable = onEdit !== undefined;
  useEffect(() => {
    const state = gesture.current;
    state.armed = false;
    state.protectedSelection = false;
  }, [editable]);

  return useMemo((): DoubleClickToEditProps => {
    if (!editable) return {};
    const state = gesture.current;
    const canStart = (event: MouseEvent<HTMLElement>): boolean =>
      state.armed &&
      !state.pending &&
      !state.protectedSelection &&
      state.pointerType !== 'touch' &&
      !event.currentTarget.closest('fieldset:disabled') &&
      !isSynthesizedTouch(event) &&
      isPrimaryUnmodified(event) &&
      !isExcludedTarget(event.currentTarget, event.target);
    return {
      onPointerDown: (event): void => {
        state.pointerType = event.pointerType;
      },
      onPointerCancel: (): void => {
        state.armed = false;
        state.protectedSelection = false;
      },
      onMouseDown: (event): void => {
        if (event.detail <= 1) {
          state.armed = true;
          state.protectedSelection = selectionIntersects(event.currentTarget);
          return;
        }
        if (canStart(event)) event.preventDefault();
      },
      onMouseUp: (event): void => {
        if (event.detail === 1 && selectionIntersects(event.currentTarget))
          state.protectedSelection = true;
      },
      onDoubleClick: (event): void => {
        const start = canStart(event);
        state.armed = false;
        state.protectedSelection = false;
        const edit = latestEdit.current;
        if (!start || !edit) return;
        const result = edit();
        if (result instanceof Promise) {
          state.pending = true;
          void result
            .catch(() => undefined)
            .finally(() => {
              state.pending = false;
            });
        }
      },
      'data-double-click-edit': 'true',
    };
  }, [editable]);
}

export function MessageEditSurface({
  onEdit,
  children,
  variant = 'message',
  tone = 'default',
  botColor = null,
  ...props
}: Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'style'> & {
  readonly onEdit?: MessageEditHandler;
  readonly variant?: 'message' | 'draft';
  readonly tone?: 'default' | 'info' | 'bot' | 'muted';
  readonly botColor?: BotColor | null;
}): JSX.Element {
  const gesture = useDoubleClickToEdit(onEdit);
  if (variant === 'draft') {
    return (
      <Surface
        {...props}
        {...gesture}
        variant="subtle"
        corner="16"
        padding="compact"
        className="relative"
      >
        <div className="text-s fg-secondary">{children}</div>
      </Surface>
    );
  }
  const botTint = tone === 'bot' ? botColor : null;
  return (
    <div
      {...props}
      {...gesture}
      data-bot-tint={botTint ? '' : undefined}
      className={`relative ${tone === 'info' ? BUBBLE_INFO_SURFACE_CLASS : tone === 'muted' ? BUBBLE_MUTED_SURFACE_CLASS : BUBBLE_SURFACE_CLASS} text-s fg-secondary${botTint ? ' isolate' : ''}`}
    >
      {botTint ? <BotTintLayer color={botTint} /> : null}
      {children}
    </div>
  );
}

export interface MessageEditBadgeProps {
  readonly label: string;
  readonly onEdit: MessageEditHandler;
  readonly testId: string;
  readonly disabled?: boolean;
  readonly buttonRef?: Ref<HTMLButtonElement>;
}

export function MessageEditBadge({
  label,
  onEdit,
  testId,
  disabled,
  buttonRef,
}: MessageEditBadgeProps): JSX.Element {
  const pending = useRef(false);
  return (
    <Button
      ref={buttonRef}
      variant="secondary"
      size="compact"
      iconOnly
      data-testid={testId}
      aria-label={label}
      disabled={disabled}
      onClick={(event) => {
        if (event.detail > 1 || pending.current) return;
        const result = onEdit();
        if (result instanceof Promise) {
          pending.current = true;
          void result
            .catch(() => undefined)
            .finally(() => {
              pending.current = false;
            });
        }
      }}
    >
      <PencilIcon size="sm" aria-hidden="true" />
    </Button>
  );
}

export interface MessageEditNoticeProps {
  readonly message: string;
  readonly onDismiss: () => void;
}

export function MessageEditNotice({
  message,
  onDismiss,
}: MessageEditNoticeProps): JSX.Element {
  return (
    <Notice
      errorSource="message-edit-notice"
      intent="destructive"
      data-testid="message-edit-notice"
      onDismiss={onDismiss}
      dismissTestId="message-edit-notice-dismiss"
    >
      {message}
    </Notice>
  );
}

export interface UnsavedMessageEdit {
  readonly id: string;
  readonly text: string;
  readonly unconfirmed?: boolean;
}

export interface UnsavedMessageEditsProps {
  readonly drafts: readonly UnsavedMessageEdit[];
  readonly onDismiss: (draft: UnsavedMessageEdit) => void;
  readonly onRestore?: (draft: UnsavedMessageEdit) => void;
}

export const UNCONFIRMED_EDIT_LABEL = "Couldn't confirm this edit";

export function UnsavedMessageEdits({
  drafts,
  onDismiss,
  onRestore,
}: UnsavedMessageEditsProps): JSX.Element {
  return (
    <>
      {drafts.map((draft) => (
        <MessageEditCard
          key={draft.id}
          dataTestId="queued-message-unsaved-edit"
          label={draft.unconfirmed ? UNCONFIRMED_EDIT_LABEL : 'Unsaved edit'}
          readOnly
          ariaLabel={
            draft.unconfirmed ? UNCONFIRMED_EDIT_LABEL : 'Unsaved edit'
          }
          inputTestId="queued-message-unsaved-edit-text"
          value={draft.text}
          actions={
            <>
              <CopyButton
                value={draft.text}
                label="Copy"
                size="md"
                variant="secondary"
                dataTestId="queued-message-unsaved-edit-copy"
              />
              {onRestore && (
                <Button
                  size="md"
                  variant="secondary"
                  onClick={(): void => onRestore(draft)}
                  data-testid="queued-message-unsaved-edit-restore"
                >
                  Restore
                </Button>
              )}
              <Button
                size="md"
                variant="secondary"
                onClick={(): void => onDismiss(draft)}
                data-testid="queued-message-unsaved-edit-dismiss"
              >
                Dismiss
              </Button>
            </>
          }
        />
      ))}
    </>
  );
}
