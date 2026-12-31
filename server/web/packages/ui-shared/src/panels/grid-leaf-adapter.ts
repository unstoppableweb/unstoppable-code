import { DisposableStore } from '../lib/disposable';
import { Emitter, type Event } from '../lib/emitter';
import { LayoutPriority } from './splitview';
import type { ISerializableView, IViewSize } from './grid';

export const DEFAULT_PANEL_LEAF_MINIMUM_WIDTH = 320;

export const DEFAULT_PANEL_LEAF_MINIMUM_HEIGHT = 70;

export interface PanelLeafViewOptions {
  readonly id: string;
  readonly element: HTMLElement;
  readonly minimumWidth?: number;
  readonly maximumWidth?: number;
  readonly minimumHeight?: number;
  readonly maximumHeight?: number;
}

export interface PanelLeafViewConstraints {
  readonly minimumWidth?: number;
  readonly maximumWidth?: number;
  readonly minimumHeight?: number;
  readonly maximumHeight?: number;
}

export interface PanelLeafLayoutBox {
  readonly width: number;
  readonly height: number;
  readonly top: number;
  readonly left: number;
}

export interface PanelLeafViewJson {
  readonly id: string;
}

export function isPanelLeafViewJson(
  value: unknown,
): value is PanelLeafViewJson {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    value.id.length > 0
  );
}

export class PanelLeafView implements ISerializableView {
  readonly id: string;
  readonly element: HTMLElement;

  private readonly disposables = new DisposableStore();

  private readonly changeEmitter = new Emitter<IViewSize | undefined>();
  readonly onDidChange: Event<IViewSize | undefined> = this.changeEmitter.event;

  private readonly layoutEmitter = new Emitter<PanelLeafLayoutBox>();
  readonly onDidLayout: Event<PanelLeafLayoutBox> = this.layoutEmitter.event;

  private readonly visibilityEmitter = new Emitter<boolean>();
  readonly onDidVisibilityChange: Event<boolean> = this.visibilityEmitter.event;

  private _minimumWidth: number;
  private _maximumWidth: number;
  private _minimumHeight: number;
  private _maximumHeight: number;
  private _lastLayout: PanelLeafLayoutBox | undefined;
  private _visible = true;
  private _priority = LayoutPriority.Normal;

  get priority(): LayoutPriority {
    return this._priority;
  }

  withHighLayoutPriority(action: () => void): void {
    const previous = this._priority;
    this._priority = LayoutPriority.High;
    try {
      action();
    } finally {
      this._priority = previous;
    }
  }

  constructor(options: PanelLeafViewOptions) {
    this.id = options.id;
    this.element = options.element;
    this._minimumWidth =
      options.minimumWidth ?? DEFAULT_PANEL_LEAF_MINIMUM_WIDTH;
    this._maximumWidth = options.maximumWidth ?? Number.POSITIVE_INFINITY;
    this._minimumHeight =
      options.minimumHeight ?? DEFAULT_PANEL_LEAF_MINIMUM_HEIGHT;
    this._maximumHeight = options.maximumHeight ?? Number.POSITIVE_INFINITY;

    this.disposables.add(this.changeEmitter);
    this.disposables.add(this.layoutEmitter);
    this.disposables.add(this.visibilityEmitter);
  }

  get minimumWidth(): number {
    return this._minimumWidth;
  }

  get maximumWidth(): number {
    return this._maximumWidth;
  }

  get minimumHeight(): number {
    return this._minimumHeight;
  }

  get maximumHeight(): number {
    return this._maximumHeight;
  }

  get lastLayout(): PanelLeafLayoutBox | undefined {
    return this._lastLayout;
  }

  get visible(): boolean {
    return this._visible;
  }

  layout(width: number, height: number, top: number, left: number): void {
    const box: PanelLeafLayoutBox = { width, height, top, left };
    this._lastLayout = box;
    this.layoutEmitter.fire(box);
  }

  setVisible(visible: boolean): void {
    if (visible === this._visible) {
      return;
    }

    this._visible = visible;
    this.visibilityEmitter.fire(visible);
  }

  setConstraints(constraints: PanelLeafViewConstraints): void {
    const minimumWidth = constraints.minimumWidth ?? this._minimumWidth;
    const maximumWidth = constraints.maximumWidth ?? this._maximumWidth;
    const minimumHeight = constraints.minimumHeight ?? this._minimumHeight;
    const maximumHeight = constraints.maximumHeight ?? this._maximumHeight;

    if (
      minimumWidth === this._minimumWidth &&
      maximumWidth === this._maximumWidth &&
      minimumHeight === this._minimumHeight &&
      maximumHeight === this._maximumHeight
    ) {
      return;
    }

    this._minimumWidth = minimumWidth;
    this._maximumWidth = maximumWidth;
    this._minimumHeight = minimumHeight;
    this._maximumHeight = maximumHeight;
    this.changeEmitter.fire(undefined);
  }

  toJSON(): PanelLeafViewJson {
    return { id: this.id };
  }

  dispose(): void {
    this.disposables.dispose();
  }
}

export function createPanelLeafElement(ownerDocument: Document): HTMLElement {
  const element = ownerDocument.createElement('div');
  element.classList.add('canopy-panel-leaf');
  element.style.position = 'relative';
  element.style.width = '100%';
  element.style.height = '100%';
  element.style.overflow = 'hidden';
  return element;
}
