'use client';

import { forwardRef, type ForwardedRef, type JSX } from 'react';
import {
  DraftComposerEditor,
  type DraftComposerEditorProps,
} from '@canopy/ui-app';
import type { ComposerEditorHandle } from '@canopy/ui-rich/editor';

export type RemoteControlSlateEditorHandle = ComposerEditorHandle;

/**
 * The web composer's editor props: the shared `ComposerEditor` minus the
 * host-ownership knobs desktop uses (its own Slate instance, controlled
 * value, raw paste handler). Web lets the editor own the draft; its
 * host-first key and selection handlers serve the gated `!` typeahead.
 */
export type RemoteControlSlateEditorProps = Omit<
  DraftComposerEditorProps,
  'editor' | 'value' | 'onChange' | 'monospace' | 'dataTestId' | 'onPaste'
>;

/**
 * The web chat composer's editor: the shared `@canopy/ui-rich`
 * `ComposerEditor` (the same wrapper the desktop composer renders) under the
 * `remote-control-chat-composer` test id every portal spec selects.
 */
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
