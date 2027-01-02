import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import {
  Editor,
  Node,
  Range,
  Text,
  Transforms,
  Point,
  type BaseSelection,
  type Descendant,
  type RangeRef,
} from 'slate';
import { ReactEditor } from 'slate-react';
import type {
  ChatEditor,
  FileMentionOption,
  FileReferenceElement,
} from '../types';
import { editorDocumentGeneration, focusEditor } from './slate-utils';

function findTrigger(
  editor: ChatEditor,
  slash: boolean,
  at: boolean,
  dollar: boolean,
  children: Descendant[],
  selection: BaseSelection,
): { range: Range; query: string; variant: 'add' | 'commands' } | null {
  if (!selection || !Range.isCollapsed(selection) || children.length === 0)
    return null;
  let point = selection.anchor;
  const leaf = Node.getIf(editor, point.path);
  const text = Text.isText(leaf) ? leaf.text : '';
  const isPrintableAscii = (index: number): boolean => {
    const code = text.charCodeAt(index);
    return code >= 32 && code <= 126;
  };
  let query = '';
  for (let count = 0; count < 200; count++) {
    const offset = point.offset - 1;
    const local =
      point.path === selection.anchor.path &&
      isPrintableAscii(offset) &&
      isPrintableAscii(offset - 1);
    const previous: Point | undefined = local
      ? { path: point.path, offset }
      : Editor.before(editor, point, { unit: 'character' });
    if (!previous) return null;
    const character = local
      ? text.charAt(offset)
      : Editor.string(editor, { anchor: previous, focus: point });
    if (!character || /\s/.test(character)) return null;
    if (
      (slash && character === '/') ||
      (at && character === '@') ||
      (dollar && character === '$')
    ) {
      const before = Editor.before(editor, previous, { unit: 'character' });
      if (
        !before ||
        /[\s([{]/.test(
          Editor.string(editor, { anchor: before, focus: previous }),
        )
      ) {
        return {
          range: { anchor: previous, focus: selection.anchor },
          query,
          variant: character === '@' ? 'add' : 'commands',
        };
      }
    }
    query = character + query;
    point = previous;
  }
  return null;
}

function readRange(editor: ChatEditor, range: Range): string {
  try {
    return Editor.string(editor, range);
  } catch {
    return '';
  }
}

function characterBefore(editor: ChatEditor, point: Point): string {
  const before = Editor.before(editor, point, { unit: 'character' });
  return before ? Editor.string(editor, { anchor: before, focus: point }) : '';
}

function characterAfter(editor: ChatEditor, point: Point): string {
  const after = Editor.after(editor, point, { unit: 'character' });
  return after ? Editor.string(editor, { anchor: point, focus: after }) : '';
}

interface PickedTrigger {
  range: RangeRef;
  text: string;
  before: string;
  after: string;
  generation: number;
}

function isPickIntact(
  editor: ChatEditor,
  range: Range,
  pick: PickedTrigger,
): boolean {
  if (editorDocumentGeneration(editor) !== pick.generation) return false;
  try {
    const before = characterBefore(editor, Range.start(range));
    const after = characterAfter(editor, Range.end(range));
    return (
      Editor.string(editor, range) === pick.text &&
      (before === pick.before || /^\s$/u.test(before)) &&
      (after === pick.after || /^\s$/u.test(after))
    );
  } catch {
    return false;
  }
}

export interface ComposerMenuController {
  open: boolean;
  variant: 'add' | 'commands';
  origin: 'editor' | 'toolbar';
  query: string;
  setQuery: (query: string) => void;
  onOpenChange: (open: boolean) => void;
  consumeTrigger: () => boolean;
  beginSelection: () => void;
  holdSelection: () => () => void;
  anchorRef: RefObject<HTMLSpanElement | null>;
  menuRef: RefObject<HTMLDivElement | null>;
  editorRef: RefObject<HTMLElement | null>;
  activeId: string | null;
  setActiveId: (id: string | null) => void;
  setHoveredId: (id: string | null) => void;
  syncActiveRow: (reset: boolean) => void;
  handleKeyDown: (event: KeyboardEvent<HTMLDivElement>) => boolean;
  prepareAction: () => void;
  insertCommandText: (text: string) => boolean;
  insertFile: (file: FileMentionOption, repoCount: number) => void;
  insertPill: (pill: {
    displayPath: string;
    absolutePath: string;
    kind: string;
  }) => void;
}

export interface UseComposerMenuOptions {
  enabled: boolean;
  slash?: boolean;
  at?: boolean;
  dollar: boolean;
  scopeKey: string;
  onChange: () => void;
  buildFileDisplayPath?: (file: FileMentionOption, repoCount: number) => string;
}

const relativeFileDisplayPath = (file: FileMentionOption): string =>
  file.relativePath;

export function useComposerMenu(
  editor: ChatEditor,
  {
    enabled,
    slash = true,
    at = true,
    dollar,
    scopeKey,
    onChange,
    buildFileDisplayPath = relativeFileDisplayPath,
  }: UseComposerMenuOptions,
): ComposerMenuController {
  const [open, setOpen] = useState(false);
  const [variant, setVariant] = useState<'add' | 'commands'>('add');
  const [query, updateQuery] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLElement>(null);
  const trigger = useRef<RangeRef | null>(null);
  const triggerGeneration = useRef(0);
  const picked = useRef<PickedTrigger | null>(null);
  const hold = useRef<symbol | null>(null);
  const caretAfterPick = useRef<RangeRef | null>(null);
  const abandonedPick = useRef(false);
  const hoveredIdRef = useRef<string | null>(null);
  const lostHighlight = useRef(false);
  const activeIdRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);
  const dismissed = useRef<string | null>(null);
  const fromEditor = useRef(false);
  const selecting = useRef(false);
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const children = editor.children;
  const selection = editor.selection;
  const match = useMemo(
    () =>
      enabled
        ? findTrigger(editor, slash, at, dollar, children, selection)
        : null,
    [editor, enabled, slash, at, dollar, children, selection],
  );
  const signature = match ? JSON.stringify(match) : null;
  const signatureRef = useRef(signature);
  signatureRef.current = signature;

  const toolbarRange =
    open && !fromEditor.current ? trigger.current?.current : null;
  const toolbarQuery = toolbarRange ? readRange(editor, toolbarRange) : '';

  useLayoutEffect(() => {
    try {
      editorRef.current = ReactEditor.toDOMNode(editor, editor);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.includes('Cannot resolve a DOM node from Slate node')
      )
        throw error;
      editorRef.current = null;
      return;
    }
    if (hold.current) return;
    if (!signature) dismissed.current = null;
    if (!enabled || !editorRef.current.contains(document.activeElement)) return;
    if (selecting.current) {
      if (open || !match || dismissed.current === signature) return;
      selecting.current = false;
    }
    if (open && !fromEditor.current) {
      updateQuery(toolbarQuery);
      return;
    }
    if (!match) {
      if (open) setOpen(false);
      return;
    }
    if (!open && dismissed.current === signature) return;
    trigger.current?.unref();
    trigger.current = Editor.rangeRef(editor, match.range, {
      affinity: 'inward',
    });
    triggerGeneration.current = editorDocumentGeneration(editor);
    fromEditor.current = true;
    abandonedPick.current = false;
    updateQuery(match.query);
    setVariant(match.variant);
    setOpen(true);
  }, [editor, enabled, signature, match, open, toolbarQuery]);

  useLayoutEffect(() => {
    const first = open
      ? (menuRef.current?.querySelector<HTMLButtonElement>(
          '[data-action-row]:not(:disabled)',
        )?.id ?? null)
      : null;
    lostHighlight.current = open && first === null;
    activeIdRef.current = first;
    setActiveId(first);
  }, [query, open, variant]);
  useEffect(() => {
    const element = editorRef.current;
    if (!element) return;
    if (open && menuRef.current)
      element.setAttribute('aria-controls', menuRef.current.id);
    else element.removeAttribute('aria-controls');
    if (open && activeId)
      element.setAttribute('aria-activedescendant', activeId);
    else element.removeAttribute('aria-activedescendant');
    return (): void => {
      element.removeAttribute('aria-activedescendant');
      element.removeAttribute('aria-controls');
    };
  }, [open, activeId]);

  const syncActiveRow = useCallback((reset: boolean): void => {
    const menu = menuRef.current;
    if (!menu) return;
    const current = activeIdRef.current;
    if (!reset && current !== null) {
      const row = menu.ownerDocument.getElementById(current);
      if (
        row &&
        menu.contains(row) &&
        row.matches('[data-action-row]:not(:disabled)')
      )
        return;
    } else if (!reset && !lostHighlight.current) {
      return;
    }
    const first =
      menu.querySelector<HTMLButtonElement>('[data-action-row]:not(:disabled)')
        ?.id ?? null;
    lostHighlight.current = first === null;
    if (first === current) return;
    activeIdRef.current = first;
    setActiveId(first);
  }, []);
  useEffect(() => {
    const menu = menuRef.current;
    if (!open || !menu || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver((): void => syncActiveRow(false));
    observer.observe(menu, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'id'],
    });
    return (): void => observer.disconnect();
  }, [open, syncActiveRow]);

  const dropHold = useCallback((): void => {
    hold.current = null;
    picked.current?.range.unref();
    picked.current = null;
    caretAfterPick.current?.unref();
    caretAfterPick.current = null;
  }, []);

  useEffect(() => {
    if (hold.current) abandonedPick.current = true;
    dropHold();
    setOpen(false);
    dismissed.current = signatureRef.current;
    fromEditor.current = false;
    selecting.current = false;
    trigger.current?.unref();
    trigger.current = null;
    return (): void => {
      dropHold();
      trigger.current?.unref();
      trigger.current = null;
    };
  }, [scopeKey, enabled, dropHold]);

  const endStaleSession = useCallback((): void => {
    trigger.current?.unref();
    trigger.current = null;
    abandonedPick.current = true;
    selecting.current = false;
    fromEditor.current = false;
    dismissed.current = signatureRef.current;
    setOpen(false);
  }, []);

  const consumeTrigger = useCallback((): boolean => {
    if (abandonedPick.current) return false;
    selecting.current = true;
    const pick = picked.current;
    if (pick) {
      picked.current = null;
      const range = pick.range.unref();
      if (editorDocumentGeneration(editor) !== pick.generation) {
        endStaleSession();
        return false;
      }
      if (!range || !isPickIntact(editor, range, pick)) return false;
      trigger.current?.unref();
      trigger.current = null;
      const caret = editor.selection;
      caretAfterPick.current?.unref();
      caretAfterPick.current =
        caret && !Point.equals(Range.end(caret), Range.end(range))
          ? Editor.rangeRef(editor, caret)
          : null;
      Transforms.select(editor, range);
      if (!Range.isCollapsed(range)) Transforms.delete(editor);
      return true;
    }
    const range = trigger.current?.unref();
    trigger.current = null;
    if (range) {
      if (editorDocumentGeneration(editor) !== triggerGeneration.current) {
        endStaleSession();
        return false;
      }
      try {
        Transforms.select(editor, range);
        if (!Range.isCollapsed(range)) Transforms.delete(editor);
      } catch {
        endStaleSession();
        return false;
      }
    } else if (!editor.selection) {
      Transforms.select(editor, Editor.end(editor, []));
    }
    return true;
  }, [editor, endStaleSession]);

  const onOpenChange = useCallback(
    (next: boolean): void => {
      if (hold.current) {
        if (next) return;
        dropHold();
        abandonedPick.current = true;
        selecting.current = false;
      }
      if (next) {
        setVariant('add');
        fromEditor.current = false;
        abandonedPick.current = false;
        selecting.current = false;
        trigger.current?.unref();
        if (!editor.selection)
          Transforms.select(editor, Editor.end(editor, []));
        if (editor.selection) Transforms.collapse(editor, { edge: 'end' });
        if (editor.selection) {
          trigger.current = Editor.rangeRef(editor, editor.selection, {
            affinity: 'outward',
          });
          triggerGeneration.current = editorDocumentGeneration(editor);
        }
        updateQuery('');
        requestAnimationFrame(() => focusEditor(editor));
      } else {
        dismissed.current = signatureRef.current;
        if (!selecting.current) {
          trigger.current?.unref();
          trigger.current = null;
        }
      }
      setOpen(next);
    },
    [editor, dropHold],
  );

  const beginSelection = useCallback((): void => {
    selecting.current = true;
    const range = trigger.current?.unref();
    trigger.current = range
      ? Editor.rangeRef(editor, range, { affinity: 'inward' })
      : null;
  }, [editor]);

  const holdSelection = useCallback((): (() => void) => {
    dropHold();
    abandonedPick.current = false;
    const range =
      editorDocumentGeneration(editor) === triggerGeneration.current
        ? (trigger.current?.current ?? null)
        : null;
    picked.current = null;
    if (range) {
      try {
        const text = Editor.string(editor, range);
        const before = characterBefore(editor, Range.start(range));
        const after = characterAfter(editor, Range.end(range));
        picked.current = {
          range: Editor.rangeRef(editor, range, { affinity: 'inward' }),
          text,
          before,
          after,
          generation: triggerGeneration.current,
        };
      } catch {}
    }
    const generation = editorDocumentGeneration(editor);
    const token = Symbol('composer-menu-hold');
    hold.current = token;
    return (): void => {
      if (hold.current !== token) return;
      const caret = caretAfterPick.current?.current ?? null;
      dropHold();
      if (caret && editorDocumentGeneration(editor) === generation) {
        try {
          Transforms.select(editor, caret);
        } catch {}
      }
      selecting.current = false;
    };
  }, [editor, dropHold]);

  const setQuery = useCallback(
    (next: string): void => {
      const range = trigger.current?.current;
      if (!range) return;
      if (editorDocumentGeneration(editor) !== triggerGeneration.current) {
        endStaleSession();
        return;
      }
      try {
        const start = fromEditor.current
          ? Editor.after(editor, Range.start(range))
          : Range.start(range);
        if (!start) return;
        Transforms.select(editor, { anchor: start, focus: Range.end(range) });
        Transforms.insertText(editor, next);
      } catch {
        endStaleSession();
        return;
      }
      updateQuery(next);
      changeRef.current();
      requestAnimationFrame(() => focusEditor(editor));
    },
    [editor, endStaleSession],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>): boolean => {
      if (!open || event.nativeEvent.isComposing) return false;
      if (hold.current && event.key !== 'Escape') {
        if (
          (event.key === 'Enter' && !event.shiftKey) ||
          ['ArrowUp', 'ArrowDown'].includes(event.key)
        ) {
          event.preventDefault();
          return true;
        }
        return false;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        onOpenChange(false);
        return true;
      }
      const buttons = Array.from(
        menuRef.current?.querySelectorAll<HTMLButtonElement>(
          '[data-action-row]:not(:disabled)',
        ) ?? [],
      );
      const activateRow = (rows: HTMLButtonElement[]): true => {
        event.preventDefault();
        (
          rows.find((button) => button.id === activeId) ??
          rows.find((button) => button.id === hoveredIdRef.current) ??
          rows[0]
        )?.click();
        return true;
      };
      if (event.key === 'Tab') {
        const suggestions = buttons.filter((button) =>
          button.hasAttribute('data-completion-row'),
        );
        const highlighted =
          buttons.find((button) => button.id === activeId) ??
          buttons.find((button) => button.id === hoveredIdRef.current);
        if (
          fromEditor.current &&
          highlighted?.hasAttribute('data-show-all-row')
        ) {
          event.preventDefault();
          return true;
        }
        if (
          fromEditor.current &&
          suggestions.length > 0 &&
          !event.shiftKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey
        )
          return activateRow(suggestions);
        onOpenChange(false);
        return false;
      }
      if (
        !buttons.length &&
        ['Enter', 'ArrowUp', 'ArrowDown'].includes(event.key)
      ) {
        onOpenChange(false);
        return false;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const current = buttons.findIndex((button) => button.id === activeId);
        const index =
          current < 0
            ? event.key === 'ArrowDown'
              ? 0
              : buttons.length - 1
            : (current +
                (event.key === 'ArrowDown' ? 1 : -1) +
                buttons.length) %
              buttons.length;
        const button = buttons[index];
        setActiveId(button.id);
        button.scrollIntoView({ block: 'nearest' });
        return true;
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.metaKey)
        return activateRow(buttons);
      return false;
    },
    [open, activeId, onOpenChange],
  );

  const setHoveredId = useCallback((id: string | null): void => {
    hoveredIdRef.current = id;
  }, []);
  const setActiveIdExplicit = useCallback((id: string | null): void => {
    lostHighlight.current = false;
    activeIdRef.current = id;
    setActiveId(id);
  }, []);

  const prepareAction = useCallback((): void => {
    consumeTrigger();
    changeRef.current();
  }, [consumeTrigger]);

  const insertCommandText = useCallback(
    (text: string): boolean => {
      if (!consumeTrigger()) return false;
      const point = editor.selection ? Range.start(editor.selection) : null;
      const before = point
        ? Editor.before(editor, point, { unit: 'character' })
        : null;
      const after = point
        ? Editor.after(editor, point, { unit: 'character' })
        : null;
      const previous =
        before && point
          ? Editor.string(editor, { anchor: before, focus: point })
          : '';
      const next =
        point && after
          ? Editor.string(editor, { anchor: point, focus: after })
          : '';
      const leading =
        previous !== '' && !/\s/.test(previous) && !/^\s/.test(text) ? ' ' : '';
      const trailing =
        next !== '' && !/\s/.test(next) && !/\s$/.test(text) ? ' ' : '';
      const spaced = /\s/.test(next);
      const body = spaced ? text.replace(/\s+$/u, '') : text;
      Transforms.insertText(editor, `${leading}${body}${trailing}`);
      if (spaced) Transforms.move(editor, { distance: 1, unit: 'character' });
      changeRef.current();
      requestAnimationFrame(() => focusEditor(editor));
      return true;
    },
    [editor, consumeTrigger],
  );

  const insertFile = useCallback(
    (file: FileMentionOption, repoCount: number): void => {
      if (!consumeTrigger()) return;
      const node: FileReferenceElement = {
        type: 'file-reference',
        displayPath: buildFileDisplayPath(file, repoCount),
        absolutePath: file.absolutePath,
        ...(repoCount > 1 && file.repoName ? { repoName: file.repoName } : {}),
        ...(file.kind !== undefined ? { kind: file.kind } : {}),
        children: [{ text: '' }],
      };
      Transforms.insertNodes(editor, node);
      Transforms.move(editor);
      Transforms.insertText(editor, ' ');
      changeRef.current();
      requestAnimationFrame(() => focusEditor(editor));
    },
    [editor, consumeTrigger, buildFileDisplayPath],
  );

  const insertPill = useCallback(
    (pill: {
      displayPath: string;
      absolutePath: string;
      kind: string;
    }): void => {
      if (!consumeTrigger()) return;
      const start = editor.selection ? Range.start(editor.selection) : null;
      const before = start
        ? Editor.before(editor, start, { unit: 'character' })
        : null;
      const previous =
        before && start
          ? Editor.string(editor, { anchor: before, focus: start })
          : '';
      if (previous !== '' && !/\s/.test(previous)) {
        Transforms.insertText(editor, ' ');
      }
      const node: FileReferenceElement = {
        type: 'file-reference',
        displayPath: pill.displayPath,
        absolutePath: pill.absolutePath,
        kind: pill.kind,
        children: [{ text: '' }],
      };
      Transforms.insertNodes(editor, node);
      Transforms.move(editor);
      Transforms.insertText(editor, ' ');
      changeRef.current();
      requestAnimationFrame(() => focusEditor(editor));
    },
    [editor, consumeTrigger],
  );

  const origin = fromEditor.current ? 'editor' : 'toolbar';
  return useMemo(
    (): ComposerMenuController => ({
      open,
      variant,
      origin,
      query,
      setQuery,
      onOpenChange,
      consumeTrigger,
      beginSelection,
      holdSelection,
      anchorRef,
      menuRef,
      editorRef,
      activeId,
      setActiveId: setActiveIdExplicit,
      setHoveredId,
      syncActiveRow,
      handleKeyDown,
      prepareAction,
      insertCommandText,
      insertFile,
      insertPill,
    }),
    [
      open,
      variant,
      origin,
      query,
      setQuery,
      onOpenChange,
      consumeTrigger,
      beginSelection,
      holdSelection,
      activeId,
      setActiveIdExplicit,
      setHoveredId,
      syncActiveRow,
      handleKeyDown,
      prepareAction,
      insertCommandText,
      insertFile,
      insertPill,
    ],
  );
}
