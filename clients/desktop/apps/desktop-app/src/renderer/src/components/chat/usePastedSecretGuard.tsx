import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type JSX,
} from 'react';
import { Editor, Transforms, type RangeRef } from 'slate';
import { ReactEditor } from 'slate-react';
import type { ChatEditor } from '@canopy/ui-rich/types';
import { editorDocumentGeneration } from '@canopy/ui-rich/editor';
import type { AgentSecretsChatScope } from '@canopy/desktop-shared/types';
import { AGENT_SECRET_VALUE_MAX_LENGTH } from '@canopy/protocol/agent-secrets';
import {
  findSecretSpans,
  type SecretSpan,
} from '@canopy/protocol/secret-redaction';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  PastedSecretNotice,
  splitPastedSecret,
} from '@canopy/ui-shared/components/chat/PastedSecretNotice';
import { localChatBackend } from '@/stores/chat/backend';
import { readRemoteControlContext } from '@/stores/remoteControlStore';

interface HeldPaste {
  readonly text: string;
  readonly spans: readonly SecretSpan[];
  readonly scopeKey: string;
  readonly id: number;
  readonly at: RangeRef | null;
  readonly generation: number;
}

function scopeKeyOf(scope: AgentSecretsChatScope): string {
  return [scope.projectId, scope.worktreeId, scope.chatId].join('\0');
}

export interface PastedSecretGuard {
  readonly interceptPaste: (event: ClipboardEvent<HTMLDivElement>) => boolean;
  readonly notice: JSX.Element | null;
}

export function usePastedSecretGuard({
  editor,
  scope,
  readOnly,
  onInserted,
}: {
  readonly editor: ChatEditor;
  readonly scope: AgentSecretsChatScope | undefined;
  readonly readOnly: boolean;
  readonly onInserted: () => void;
}): PastedSecretGuard {
  const [held, setHeldState] = useState<HeldPaste | null>(null);
  const heldRef = useRef<HeldPaste | null>(null);
  const nextId = useRef(0);
  const setHeld = useCallback(
    (
      next:
        | HeldPaste
        | null
        | ((current: HeldPaste | null) => HeldPaste | null),
    ): void => {
      const value = typeof next === 'function' ? next(heldRef.current) : next;
      if (heldRef.current && heldRef.current !== value)
        heldRef.current.at?.unref();
      heldRef.current = value;
      setHeldState(value);
    },
    [],
  );
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | undefined>();
  const currentKey = scope ? scopeKeyOf(scope) : undefined;

  useEffect(
    () => (): void => {
      heldRef.current?.at?.unref();
    },
    [],
  );

  useEffect(() => {
    setHeld((current) =>
      current && current.scopeKey === currentKey ? current : null,
    );
    setErrorMessage(undefined);
  }, [currentKey, setHeld]);

  const interceptPaste = useCallback(
    (event: ClipboardEvent<HTMLDivElement>): boolean => {
      if (readOnly || !scope) return false;
      if (readRemoteControlContext().mode === 'remote') return false;
      const data = event.clipboardData;
      if (!data || Array.from(data.items).some((i) => i.kind === 'file'))
        return false;
      const text = data.getData('text/plain');
      const spans = findSecretSpans(text);
      if (spans.length === 0) return false;
      event.preventDefault();
      event.stopPropagation();
      setErrorMessage(undefined);
      setBusy(false);
      nextId.current += 1;
      setHeld({
        text,
        spans,
        scopeKey: scopeKeyOf(scope),
        id: nextId.current,
        at: editor.selection ? Editor.rangeRef(editor, editor.selection) : null,
        generation: editorDocumentGeneration(editor),
      });
      return true;
    },
    [editor, readOnly, scope, setHeld],
  );

  const insert = useCallback(
    (text: string, from: HeldPaste): void => {
      try {
        const at =
          from.generation === editorDocumentGeneration(editor)
            ? from.at?.current
            : undefined;
        Transforms.select(editor, at ?? Editor.end(editor, []));
        Transforms.insertText(editor, text);
        onInserted();
        ReactEditor.focus(editor);
      } catch (error: unknown) {
        toAppError(error);
      }
    },
    [editor, onInserted],
  );

  const dismiss = useCallback((): void => {
    setHeld(null);
    setBusy(false);
    setErrorMessage(undefined);
  }, [setHeld]);

  const sendAnyway = useCallback((): void => {
    if (!held) return;
    insert(held.text, held);
    setHeld(null);
  }, [held, insert, setHeld]);

  const sendAsSecret = useCallback(
    (name: string): void => {
      if (!held || !scope || held.scopeKey !== scopeKeyOf(scope)) return;
      const split = splitPastedSecret(held.text, name);
      if (split.value.length > AGENT_SECRET_VALUE_MAX_LENGTH) {
        setErrorMessage(
          `This paste is too long to keep as a secret. Use at most ${AGENT_SECRET_VALUE_MAX_LENGTH.toLocaleString('en-US')} characters.`,
        );
        return;
      }
      setBusy(true);
      setErrorMessage(undefined);
      void localChatBackend()
        .chat.storePastedAgentSecret({
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
          name,
          value: split.value,
        })
        .then((response) => {
          if (heldRef.current !== held) return;
          if (!response.ok) {
            setErrorMessage(
              response.error ?? "Couldn't keep the secret. Try again.",
            );
            return;
          }
          insert(split.message, held);
          setHeld(null);
        })
        .catch((error: unknown) => {
          toAppError(error);
          if (heldRef.current === held)
            setErrorMessage("Couldn't keep the secret. Try again.");
        })
        .finally(() => {
          if (heldRef.current === held || heldRef.current === null)
            setBusy(false);
        });
    },
    [held, insert, scope, setHeld],
  );

  const notice =
    held && held.scopeKey === currentKey ? (
      <PastedSecretNotice
        key={held.id}
        text={held.text}
        spans={held.spans}
        busy={busy}
        {...(errorMessage !== undefined ? { errorMessage } : {})}
        onSendAnyway={sendAnyway}
        onSendAsSecret={sendAsSecret}
        onDismiss={dismiss}
      />
    ) : null;

  return { interceptPaste, notice };
}
