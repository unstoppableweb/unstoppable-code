'use client';

import { forwardRef, type ForwardedRef, type JSX } from 'react';
import {
  DraftComposerEditor,
  type DraftComposerEditorProps,
} from '@canopy/ui-app';
import type { ComposerEditorHandle } from '@canopy/ui-rich/editor';

export type RemoteControlSlateEditorHandle = ComposerEditorHandle;

export type RemoteControlSlateEditorProps = Omit<
  DraftComposerEditorProps,
  'editor' | 'value' | 'onChange' | 'monospace' | 'dataTestId' | 'onPaste'
>;

function RemoteControlSlateEditorInner(
  props: RemoteControlSlateEditorProps,
  ref: ForwardedRef<RemoteControlSlateEditorHandle>,
): JSX.Element {
  return (
    <DraftComposerEditor
      ref={ref}
      {...props}
      dataTestId="remote-control-chat-composer"
    />
  );
}

export const RemoteControlSlateEditor = forwardRef<
  RemoteControlSlateEditorHandle,
  RemoteControlSlateEditorProps
>(RemoteControlSlateEditorInner);
RemoteControlSlateEditor.displayName = 'RemoteControlSlateEditor';
