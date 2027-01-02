import { useEffect, useRef, useState, type RefObject } from 'react';
import { CHAT_DROP_ZONE_ATTRIBUTE } from './ChatDropOverlay';

export interface UseChatFileDropOptions {
  readonly boxRef: RefObject<HTMLElement | null>;
  readonly rootRef: RefObject<HTMLElement | null>;
  readonly enabled: boolean;
  readonly ownBoxOnly: boolean;
  readonly onDropFiles: (files: File[]) => void;
}

export interface ChatFileDropState {
  readonly dragging: boolean;
  readonly zone: HTMLElement | null;
}

function carriesFiles(event: DragEvent): boolean {
  return event.dataTransfer?.types.includes('Files') ?? false;
}

export function useChatFileDrop({
  boxRef,
  rootRef,
  enabled,
  ownBoxOnly,
  onDropFiles,
}: UseChatFileDropOptions): ChatFileDropState {
  const [dragging, setDragging] = useState(false);
  const [zone, setZone] = useState<HTMLElement | null>(null);
  const onDropFilesRef = useRef(onDropFiles);
  onDropFilesRef.current = onDropFiles;

  useEffect(() => {
    if (!enabled) return undefined;
    const root = rootRef.current;
    const el = ownBoxOnly
      ? boxRef.current
      : (root?.closest<HTMLElement>(`[${CHAT_DROP_ZONE_ATTRIBUTE}]`) ?? root);
    if (!el) return undefined;
    const capture = ownBoxOnly;
    let depth = 0;

    const onDragEnter = (event: DragEvent): void => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth += 1;
      if (depth === 1) {
        if (!ownBoxOnly) setZone(el);
        setDragging(true);
      }
    };
    const onDragLeave = (event: DragEvent): void => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth -= 1;
      if (depth <= 0) {
        depth = 0;
        setDragging(false);
      }
    };
    const onDragOver = (event: DragEvent): void => {
      if (!carriesFiles(event) || !event.dataTransfer) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    };
    const onDrop = (event: DragEvent): void => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      depth = 0;
      setDragging(false);
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length > 0) onDropFilesRef.current(files);
    };
    const onDropEndsDrag = (event: DragEvent): void => {
      if (!carriesFiles(event)) return;
      depth = 0;
      setDragging(false);
    };

    el.addEventListener('dragenter', onDragEnter);
    el.addEventListener('dragleave', onDragLeave);
    el.addEventListener('dragover', onDragOver);
    el.addEventListener('drop', onDrop, capture);
    if (!ownBoxOnly) el.addEventListener('drop', onDropEndsDrag, true);
    return (): void => {
      el.removeEventListener('dragenter', onDragEnter);
      el.removeEventListener('dragleave', onDragLeave);
      el.removeEventListener('dragover', onDragOver);
      el.removeEventListener('drop', onDrop, capture);
      el.removeEventListener('drop', onDropEndsDrag, true);
      setDragging(false);
      setZone(null);
    };
  }, [boxRef, rootRef, enabled, ownBoxOnly]);

  return { dragging, zone };
}
