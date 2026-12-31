import {
  classifyPipelinePanelWidth,
  type PipelinePanelWidthClass,
} from '@/stores/pipelinePanelUiStore';

export class PipelinePanelWidthTracker {
  private widthClass: PipelinePanelWidthClass = 'wide';
  private readonly listeners = new Set<() => void>();
  private observer: ResizeObserver | null = null;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): PipelinePanelWidthClass => this.widthClass;

  observe(element: HTMLElement | null): void {
    this.disconnect();
    if (element !== null) this.measure(element.clientWidth);
    const view = element?.ownerDocument.defaultView;
    if (
      element === null ||
      view === null ||
      view === undefined ||
      typeof view.ResizeObserver !== 'function'
    ) {
      return;
    }
    const observer = new view.ResizeObserver(
      (entries: ResizeObserverEntry[]): void => {
        const entry = entries[entries.length - 1];
        if (entry !== undefined) this.measure(entry.contentRect.width);
      },
    );
    observer.observe(element);
    this.observer = observer;
  }

  measure(width: number): void {
    const next = classifyPipelinePanelWidth(width);
    if (next === null || next === this.widthClass) return;
    this.widthClass = next;
    for (const listener of Array.from(this.listeners)) listener();
  }

  disconnect(): void {
    this.observer?.disconnect();
    this.observer = null;
  }
}
