'use client';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type DragEvent,
  type JSX,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import type { BotImageGlyph } from '@canopy/protocol/bot-glyph';
import { Button } from '../../primitives/Button';
import { FieldError } from '../../primitives/Field';
import { Slider } from '../../primitives/Slider';
import {
  UPLOAD_ACCEPT,
  UPLOAD_ERRORS,
  ZOOM_STOPS,
  clampFrame,
  encodeBotAvatar,
  frameCrop,
  initialFrame,
  panFrame,
  readUploadImage,
  zoomAt,
  type Frame,
  type UploadRefusal,
} from './bot-image-upload';

export interface BotImageUploadProps {
  readonly onUse: (glyph: BotImageGlyph) => void;
  readonly disabled?: boolean;
}

const FRAME_PX = 224;
const WHEEL_PX_PER_STOP = 50;
const PINCH_PX_PER_STOP = 10;

interface Framing {
  readonly bitmap: ImageBitmap;
  readonly frame: Frame;
}

function firstFile(data: DataTransfer | null): File | null {
  if (!data) return null;
  const file = data.files.item(0);
  if (file) return file;
  for (const item of Array.from(data.items)) {
    if (item.kind === 'file') return item.getAsFile();
  }
  return null;
}

export function BotImageUpload({
  onUse,
  disabled = false,
}: BotImageUploadProps): JSX.Element {
  const id = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const browseRef = useRef<HTMLButtonElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [framing, setFraming] = useState<Framing | null>(null);
  const [error, setError] = useState<UploadRefusal | null>(null);
  const [dragging, setDragging] = useState(false);
  const attemptRef = useRef(0);
  const bitmapRef = useRef<ImageBitmap | null>(null);
  const encodingRef = useRef<number | null>(null);
  const focusNextRef = useRef<'frame' | 'browse' | null>(null);
  const wheelRef = useRef(0);
  const dragRef = useRef<{ x: number; y: number } | null>(null);

  const release = useCallback((): void => {
    bitmapRef.current?.close();
    bitmapRef.current = null;
  }, []);

  useEffect(
    () => (): void => {
      attemptRef.current += 1;
      release();
    },
    [release],
  );

  const takeFile = useCallback(
    async (file: Blob): Promise<void> => {
      if (disabled) return;
      attemptRef.current += 1;
      const attempt = attemptRef.current;
      setError(null);
      const result = await readUploadImage(file);
      if (attempt !== attemptRef.current) {
        if (result.ok) result.bitmap.close();
        return;
      }
      if (!result.ok) {
        setError(result.reason);
        return;
      }
      release();
      bitmapRef.current = result.bitmap;
      wheelRef.current = 0;
      focusNextRef.current = 'frame';
      setFraming({
        bitmap: result.bitmap,
        frame: initialFrame(result.bitmap.width, result.bitmap.height),
      });
    },
    [disabled, release],
  );

  const cancel = (): void => {
    attemptRef.current += 1;
    release();
    setError(null);
    focusNextRef.current = 'browse';
    setFraming(null);
  };

  const use = async (): Promise<void> => {
    const attempt = attemptRef.current;
    if (!framing || disabled || encodingRef.current === attempt) return;
    encodingRef.current = attempt;
    const { bitmap, frame } = framing;
    const glyph = await encodeBotAvatar(
      bitmap,
      frameCrop(frame, bitmap.width, bitmap.height),
    );
    if (attempt !== attemptRef.current) return;
    encodingRef.current = null;
    if (glyph === null) {
      setError('encode_failed');
      return;
    }
    attemptRef.current += 1;
    release();
    setError(null);
    setFraming(null);
    focusNextRef.current = 'browse';
    onUse(glyph);
  };

  const updateFrame = useCallback(
    (next: (frame: Frame, bitmap: ImageBitmap) => Frame): void =>
      setFraming((current) =>
        current
          ? { ...current, frame: next(current.frame, current.bitmap) }
          : current,
      ),
    [],
  );
  const zoomTo = useCallback(
    (stop: (current: number) => number): void =>
      updateFrame((frame, bitmap) =>
        clampFrame(
          { ...frame, stop: stop(frame.stop) },
          bitmap.width,
          bitmap.height,
        ),
      ),
    [updateFrame],
  );
  const zoomBy = (steps: number): void => zoomTo((stop) => stop + steps);
  const panBy = (dx: number, dy: number, unit: 'side' | 'screen'): void =>
    updateFrame((frame, bitmap) => {
      const side = frameCrop(frame, bitmap.width, bitmap.height).side;
      const scale = unit === 'side' ? side : side / FRAME_PX;
      return panFrame(
        frame,
        bitmap.width,
        bitmap.height,
        dx * scale,
        dy * scale,
      );
    });

  useEffect(() => {
    const onPaste = (event: ClipboardEvent): void => {
      const root =
        rootRef.current?.closest('[data-testid="bot-glyph-picker"]') ??
        rootRef.current;
      if (!root || !root.contains(document.activeElement)) return;
      const file = firstFile(event.clipboardData);
      if (!file || disabled) return;
      event.preventDefault();
      void takeFile(file);
    };
    document.addEventListener('paste', onPaste);
    return (): void => document.removeEventListener('paste', onPaste);
  }, [disabled, takeFile]);

  const framingOpen = framing !== null;
  useEffect(() => {
    const element = frameRef.current;
    if (!framingOpen || !element) return;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const lines = event.deltaMode === 1 ? 16 : 1;
      const pages = event.deltaMode === 2 ? FRAME_PX : 1;
      wheelRef.current -= event.deltaY * lines * pages;
      const perStop = event.ctrlKey ? PINCH_PX_PER_STOP : WHEEL_PX_PER_STOP;
      const steps = Math.trunc(wheelRef.current / perStop);
      if (steps === 0) return;
      wheelRef.current -= steps * perStop;
      zoomTo((stop) => stop + steps);
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return (): void => element.removeEventListener('wheel', onWheel);
  }, [framingOpen, zoomTo]);

  useEffect(() => {
    const target = focusNextRef.current;
    if (target === null) return;
    focusNextRef.current = null;
    (target === 'frame' ? frameRef.current : browseRef.current)?.focus({
      preventScroll: true,
    });
  }, [framingOpen]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!framing || !canvas) return;
    const ratio = window.devicePixelRatio || 1;
    const size = Math.round(FRAME_PX * ratio);
    if (canvas.width !== size) canvas.width = size;
    if (canvas.height !== size) canvas.height = size;
    const context = canvas.getContext('2d');
    if (!context) return;
    const { bitmap, frame } = framing;
    const crop = frameCrop(frame, bitmap.width, bitmap.height);
    context.clearRect(0, 0, size, size);
    context.imageSmoothingQuality = 'high';
    context.drawImage(
      bitmap,
      crop.x,
      crop.y,
      crop.side,
      crop.side,
      0,
      0,
      size,
      size,
    );
    context.beginPath();
    context.rect(0, 0, size, size);
    context.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
    const scrim = getComputedStyle(canvas)
      .getPropertyValue('--overlay-scrim')
      .trim();
    if (scrim) {
      context.fillStyle = scrim;
      context.fill('evenodd');
    }
  }, [framing]);

  const onFrameKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const step = event.shiftKey ? 0.25 : 0.05;
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const move = moves[event.key];
    if (move) panBy(move[0], move[1], 'side');
    else if (event.key === '+' || event.key === '=') zoomBy(1);
    else if (event.key === '-') zoomBy(-1);
    else return;
    event.preventDefault();
  };
  const onFramingKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    cancel();
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { x: event.clientX, y: event.clientY };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const last = dragRef.current;
    if (!last) return;
    dragRef.current = { x: event.clientX, y: event.clientY };
    panBy(last.x - event.clientX, last.y - event.clientY, 'screen');
  };
  const endDrag = (): void => {
    dragRef.current = null;
  };

  const acceptsDrag = (event: DragEvent<HTMLDivElement>): boolean =>
    !disabled && Array.from(event.dataTransfer.types).includes('Files');
  const errorText = error ? (
    <FieldError id={`${id}-error`} announce>
      {UPLOAD_ERRORS[error]}
    </FieldError>
  ) : null;
  const hintId = `${id}-frame-hint`;

  return (
    <div ref={rootRef} className="p-3" data-testid="bot-image-upload">
      {framing ? (
        <div className="flex flex-col gap-3" onKeyDown={onFramingKeyDown}>
          <div
            ref={frameRef}
            tabIndex={0}
            role="group"
            aria-label="Framing"
            aria-describedby={hintId}
            className="mx-auto size-56 cursor-grab touch-none overflow-hidden rounded-lg bg-muted outline-none focus-visible:ring-2 focus-visible:ring-line-selected"
            data-testid="bot-image-frame"
            onKeyDown={onFrameKeyDown}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <canvas ref={canvasRef} className="size-full" aria-hidden="true" />
          </div>
          <span id={hintId} className="text-xs fg-tertiary">
            Drag or use the arrow keys to move. Scroll or press plus and minus
            to zoom.
          </span>
          <Slider
            value={framing.frame.stop}
            stops={ZOOM_STOPS}
            label="Zoom"
            valueText={`${Math.round(zoomAt(framing.frame.stop) * 100)}%`}
            disabled={disabled}
            onChange={(stop): void => zoomTo(() => stop)}
            onPreview={(stop): void => zoomTo(() => stop)}
          />
          {errorText}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="compact" onClick={cancel}>
              Cancel
            </Button>
            <Button
              variant="primary"
              size="compact"
              disabled={disabled}
              onClick={(): void => void use()}
            >
              Use
            </Button>
          </div>
        </div>
      ) : (
        <div
          className={`flex h-48 flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 text-center ${dragging ? 'border-line-selected bg-muted' : 'border-line-secondary'}`}
          data-testid="bot-image-drop-zone"
          onDragEnter={(event): void => {
            if (!acceptsDrag(event)) return;
            event.preventDefault();
            setDragging(true);
          }}
          onDragOver={(event): void => {
            if (!acceptsDrag(event)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
          }}
          onDragLeave={(event): void => {
            const next = event.relatedTarget;
            if (!(next instanceof Node) || !event.currentTarget.contains(next))
              setDragging(false);
          }}
          onDrop={(event): void => {
            setDragging(false);
            if (!acceptsDrag(event)) return;
            event.preventDefault();
            const file = firstFile(event.dataTransfer);
            if (file) void takeFile(file);
          }}
        >
          <span className="text-m fg-secondary">
            Drag, drop, or paste an image
          </span>
          <span className="text-xs fg-tertiary">or</span>
          <Button
            ref={browseRef}
            variant="secondary"
            size="compact"
            disabled={disabled}
            aria-describedby={error ? `${id}-error` : undefined}
            onClick={(): void => inputRef.current?.click()}
          >
            Browse files
          </Button>
          <input
            ref={inputRef}
            type="file"
            accept={UPLOAD_ACCEPT}
            className="hidden"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event): void => {
              const file = event.target.files?.item(0);
              event.target.value = '';
              if (file) void takeFile(file);
            }}
          />
          {errorText}
        </div>
      )}
    </div>
  );
}
