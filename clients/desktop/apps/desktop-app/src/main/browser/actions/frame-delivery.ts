import {
  inputMatches,
  type ExpectedInput,
  type InputRecorder,
} from '../frames/input-recorder';
import type { DocumentMapping } from './actionability';
import type { InputAttribution } from './input-dispatch';

const POLL_INTERVAL_MS = 50;

export function isPressEvent(
  method: string,
  params: Record<string, unknown>,
): boolean {
  return (
    (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') ||
    (method === 'Input.dispatchKeyEvent' &&
      (params.type === 'keyDown' || params.type === 'rawKeyDown'))
  );
}

export function mouseButtonNumber(button: InputAttribution['button']): number {
  return button === 'right' ? 2 : button === 'middle' ? 1 : 0;
}

export function documentPoint(
  mapping: DocumentMapping | undefined,
  point: { x: number; y: number },
): { x: number; y: number } {
  if (!mapping) return point;
  return {
    x: (point.x - mapping.originX) / mapping.scaleX,
    y: (point.y - mapping.originY) / mapping.scaleY,
  };
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    const abort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}

export class FrameDelivery {
  private readonly expected: ExpectedInput[] = [];

  private matched = false;

  public constructor(
    private readonly options: {
      recorder: InputRecorder | undefined;
      track: <T>(command: Promise<T>) => Promise<T>;
      open: () => boolean;
      onMatch: () => void;
      mapping: () => DocumentMapping | undefined;
    },
  ) {}

  public expect(event: InputAttribution): void {
    if (event.type === 'mousePressed') {
      if (event.x === undefined || event.y === undefined) return;
      this.expected.push({
        at: event.timestamp,
        type: 'pointerdown',
        button: mouseButtonNumber(event.button),
        point: documentPoint(this.options.mapping(), {
          x: event.x,
          y: event.y,
        }),
      });
    } else if (
      (event.type === 'keyDown' || event.type === 'rawKeyDown') &&
      event.key !== undefined
    )
      this.expected.push({
        at: event.timestamp,
        type: 'keydown',
        key: event.key,
      });
  }

  public async confirm(): Promise<void> {
    const recorder = this.options.recorder;
    if (!recorder || this.matched || this.expected.length === 0) return;
    if (!this.options.open()) return;
    const recorded = await this.options
      .track(recorder.read())
      .catch(() => undefined);
    if (
      this.matched ||
      !this.options.open() ||
      !recorded?.some((entry) =>
        this.expected.some((expected) => inputMatches(entry, expected)),
      )
    )
      return;
    this.matched = true;
    this.options.onMatch();
  }

  public async poll(signal: AbortSignal): Promise<void> {
    while (!this.matched && this.options.open() && !signal.aborted) {
      await this.confirm();
      if (this.matched || signal.aborted) return;
      await pause(POLL_INTERVAL_MS, signal);
    }
  }
}
