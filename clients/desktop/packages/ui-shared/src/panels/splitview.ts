/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See https://github.com/microsoft/vscode/blob/main/LICENSE.txt
 *  for license information.
 *
 *  Ported to Canopy from VS Code OSS src/vs/base/browser/ui/splitview/splitview.ts
 *  (commit c4632cac, 2026-06-30). Changed for Canopy: no `const enum`, `any`,
 *  `namespace` or non-null assertions; `.monaco-split-view2` is
 *  `.canopy-split-view`; native scrolling replaces SmoothScrollableElement; and
 *  view errors go to the host's panel error sink, once per view.
 *--------------------------------------------------------------------------------------------*/

import { pushToEnd, pushToStart, range } from './arrays';
import {
  combinedDisposable,
  Disposable,
  dispose,
  type IDisposable,
  toDisposable,
} from '../lib/disposable';
import { addDisposableListener } from './dom';
import { Emitter, Event } from '../lib/emitter';
import { clamp } from './numbers';
import { moveNodeKeepingFocus } from './panel-content-adoption';
import { reportPanelError } from './panel-error-sink';
import {
  type ISashEvent as IBaseSashEvent,
  Orientation,
  Sash,
  SashState,
} from './sash';

const VIEW_VISIBLE_CLASS = 'split-view-view-visible';

export { Orientation } from './sash';

export interface ISplitViewStyles {
  readonly separatorBorder?: string;
}

const defaultStyles: ISplitViewStyles = {};

export enum LayoutPriority {
  Normal,
  Low,
  High,
}

export interface IView<TLayoutContext = undefined> {
  readonly element: HTMLElement;

  readonly minimumSize: number;

  readonly maximumSize: number;

  readonly priority?: LayoutPriority;

  readonly proportionalLayout?: boolean;

  readonly snap?: boolean;

  readonly onDidChange: Event<number | undefined>;

  layout(
    size: number,
    offset: number,
    context: TLayoutContext | undefined,
  ): void;

  setVisible?(visible: boolean): void;
}

export interface ISplitViewDescriptor<
  TLayoutContext = undefined,
  TView extends IView<TLayoutContext> = IView<TLayoutContext>,
> {
  readonly size: number;

  readonly views: {
    readonly visible?: boolean;

    readonly size: number;

    readonly view: TView;
  }[];
}

export interface ISplitViewOptions<
  TLayoutContext = undefined,
  TView extends IView<TLayoutContext> = IView<TLayoutContext>,
> {
  readonly orientation?: Orientation;

  readonly styles?: ISplitViewStyles;

  readonly inverseAltBehavior?: boolean;

  readonly proportionalLayout?: boolean;

  readonly descriptor?: ISplitViewDescriptor<TLayoutContext, TView>;

  readonly getSashOrthogonalSize?: () => number;
}

interface ISashEvent {
  readonly sash: Sash;
  readonly start: number;
  readonly current: number;
  readonly alt: boolean;
}

type ViewItemSize = number | { cachedVisibleSize: number };

abstract class ViewItem<TLayoutContext, TView extends IView<TLayoutContext>> {
  private _size: number;

  set size(size: number) {
    this._size = size;
  }

  get size(): number {
    return this._size;
  }

  private _cachedVisibleSize: number | undefined = undefined;

  get cachedVisibleSize(): number | undefined {
    return this._cachedVisibleSize;
  }

  get visible(): boolean {
    return typeof this._cachedVisibleSize === 'undefined';
  }

  setVisible(visible: boolean, size?: number): void {
    if (visible === this.visible) {
      return;
    }

    if (visible) {
      if (typeof this._cachedVisibleSize === 'number') {
        this.size = clamp(
          this._cachedVisibleSize,
          this.viewMinimumSize,
          this.viewMaximumSize,
        );
      }
      this._cachedVisibleSize = undefined;
    } else {
      this._cachedVisibleSize = typeof size === 'number' ? size : this.size;
      this.size = 0;
    }

    this.container.classList.toggle(VIEW_VISIBLE_CLASS, visible);

    try {
      this.view.setVisible?.(visible);
    } catch (error) {
      reportPanelError(this.view, error);
    }
  }

  get minimumSize(): number {
    return this.visible ? this.view.minimumSize : 0;
  }

  get viewMinimumSize(): number {
    return this.view.minimumSize;
  }

  get maximumSize(): number {
    return this.visible ? this.view.maximumSize : 0;
  }

  get viewMaximumSize(): number {
    return this.view.maximumSize;
  }

  get priority(): LayoutPriority | undefined {
    return this.view.priority;
  }

  get proportionalLayout(): boolean {
    return this.view.proportionalLayout ?? true;
  }

  get snap(): boolean {
    return !!this.view.snap;
  }

  set enabled(enabled: boolean) {
    this.container.style.pointerEvents = enabled ? '' : 'none';
  }

  constructor(
    protected container: HTMLElement,
    readonly view: TView,
    size: ViewItemSize,
    private readonly disposable: IDisposable,
  ) {
    if (typeof size === 'number') {
      this._size = size;
      this._cachedVisibleSize = undefined;
      container.classList.add(VIEW_VISIBLE_CLASS);
    } else {
      this._size = 0;
      this._cachedVisibleSize = size.cachedVisibleSize;
    }
  }

  layout(offset: number, layoutContext: TLayoutContext | undefined): void {
    this.layoutContainer(offset);

    try {
      this.view.layout(this.size, offset, layoutContext);
    } catch (error) {
      reportPanelError(this.view, error);
    }
  }

  abstract layoutContainer(offset: number): void;

  dispose(): void {
    this.disposable.dispose();
  }
}

class VerticalViewItem<
  TLayoutContext,
  TView extends IView<TLayoutContext>,
> extends ViewItem<TLayoutContext, TView> {
  override layoutContainer(offset: number): void {
    this.container.style.top = `${offset}px`;
    this.container.style.height = `${this.size}px`;
  }
}

class HorizontalViewItem<
  TLayoutContext,
  TView extends IView<TLayoutContext>,
> extends ViewItem<TLayoutContext, TView> {
  override layoutContainer(offset: number): void {
    this.container.style.left = `${offset}px`;
    this.container.style.width = `${this.size}px`;
  }
}

export interface ISashItem {
  sash: Sash;
  disposable: IDisposable;
}

interface ISashDragSnapState {
  readonly index: number;
  readonly limitDelta: number;
  readonly size: number;
}

interface ISashDragState {
  index: number;
  start: number;
  current: number;
  sizes: number[];
  minDelta: number;
  maxDelta: number;
  alt: boolean;
  snapBefore: ISashDragSnapState | undefined;
  snapAfter: ISashDragSnapState | undefined;
  disposable: IDisposable;
}

enum State {
  Idle,
  Busy,
}

export type DistributeSizing = { type: 'distribute' };

export type SplitSizing = { type: 'split'; index: number };

export type AutoSizing = { type: 'auto'; index: number };

export type InvisibleSizing = { type: 'invisible'; cachedVisibleSize: number };

export type Sizing =
  | DistributeSizing
  | SplitSizing
  | AutoSizing
  | InvisibleSizing;

export const Sizing: {
  readonly Distribute: DistributeSizing;

  Split(index: number): SplitSizing;

  Auto(index: number): AutoSizing;

  Invisible(cachedVisibleSize: number): InvisibleSizing;
} = {
  Distribute: { type: 'distribute' },
  Split(index: number): SplitSizing {
    return { type: 'split', index };
  },
  Auto(index: number): AutoSizing {
    return { type: 'auto', index };
  },
  Invisible(cachedVisibleSize: number): InvisibleSizing {
    return { type: 'invisible', cachedVisibleSize };
  },
};

export class SplitView<
  TLayoutContext = undefined,
  TView extends IView<TLayoutContext> = IView<TLayoutContext>,
> extends Disposable {
  readonly orientation: Orientation;

  readonly el: HTMLElement;

  private sashContainer: HTMLElement;
  private viewContainer: HTMLElement;
  private size = 0;
  private layoutContext: TLayoutContext | undefined;
  private _contentSize = 0;
  private proportions: (number | undefined)[] | undefined = undefined;
  private viewItems: ViewItem<TLayoutContext, TView>[] = [];
  sashItems: ISashItem[] = [];
  private sashDragState: ISashDragState | undefined;
  private sashDragStartSizes: readonly number[] | undefined;

  getSashDragStartSizes(): readonly number[] | undefined {
    return this.sashDragStartSizes;
  }
  private state: State = State.Idle;
  private inverseAltBehavior: boolean;
  private proportionalLayout: boolean;
  private readonly getSashOrthogonalSize: (() => number) | undefined;

  private _onDidSashChange = this._register(new Emitter<number>());
  private _onDidSashReset = this._register(new Emitter<number>());
  private _orthogonalStartSash: Sash | undefined;
  private _orthogonalEndSash: Sash | undefined;
  private _startSnappingEnabled = true;
  private _endSnappingEnabled = true;

  get contentSize(): number {
    return this._contentSize;
  }

  readonly onDidSashChange = this._onDidSashChange.event;

  readonly onDidSashReset = this._onDidSashReset.event;

  readonly onDidScroll: Event<void>;

  get length(): number {
    return this.viewItems.length;
  }

  get minimumSize(): number {
    return this.viewItems.reduce((r, item) => r + item.minimumSize, 0);
  }

  get maximumSize(): number {
    return this.length === 0
      ? Number.POSITIVE_INFINITY
      : this.viewItems.reduce((r, item) => r + item.maximumSize, 0);
  }

  get orthogonalStartSash(): Sash | undefined {
    return this._orthogonalStartSash;
  }

  get orthogonalEndSash(): Sash | undefined {
    return this._orthogonalEndSash;
  }

  get startSnappingEnabled(): boolean {
    return this._startSnappingEnabled;
  }

  get endSnappingEnabled(): boolean {
    return this._endSnappingEnabled;
  }

  set orthogonalStartSash(sash: Sash | undefined) {
    for (const sashItem of this.sashItems) {
      sashItem.sash.orthogonalStartSash = sash;
    }

    this._orthogonalStartSash = sash;
  }

  set orthogonalEndSash(sash: Sash | undefined) {
    for (const sashItem of this.sashItems) {
      sashItem.sash.orthogonalEndSash = sash;
    }

    this._orthogonalEndSash = sash;
  }

  get sashes(): readonly Sash[] {
    return this.sashItems.map((s) => s.sash);
  }

  set startSnappingEnabled(startSnappingEnabled: boolean) {
    if (this._startSnappingEnabled === startSnappingEnabled) {
      return;
    }

    this._startSnappingEnabled = startSnappingEnabled;
    this.updateSashEnablement();
  }

  set endSnappingEnabled(endSnappingEnabled: boolean) {
    if (this._endSnappingEnabled === endSnappingEnabled) {
      return;
    }

    this._endSnappingEnabled = endSnappingEnabled;
    this.updateSashEnablement();
  }

  constructor(
    container: HTMLElement,
    options: ISplitViewOptions<TLayoutContext, TView> = {},
  ) {
    super();

    this.orientation = options.orientation ?? Orientation.VERTICAL;
    this.inverseAltBehavior = options.inverseAltBehavior ?? false;
    this.proportionalLayout = options.proportionalLayout ?? true;
    this.getSashOrthogonalSize = options.getSashOrthogonalSize;

    this.el = container.ownerDocument.createElement('div');
    this.el.classList.add('canopy-split-view');
    this.el.classList.add(
      this.orientation === Orientation.VERTICAL ? 'vertical' : 'horizontal',
    );
    container.appendChild(this.el);

    this.sashContainer = this.el.ownerDocument.createElement('div');
    this.sashContainer.classList.add('sash-container');
    this.el.appendChild(this.sashContainer);

    this.viewContainer = this.el.ownerDocument.createElement('div');
    this.viewContainer.classList.add('split-view-container');
    this.el.appendChild(this.viewContainer);

    const onScrollEmitter = this._register(new Emitter<void>());
    this._register(
      addDisposableListener(this.viewContainer, 'scroll', () =>
        onScrollEmitter.fire(),
      ),
    );
    this.onDidScroll = onScrollEmitter.event;

    this.style(options.styles ?? defaultStyles);

    if (options.descriptor) {
      this.size = options.descriptor.size;
      options.descriptor.views.forEach((viewDescriptor, index) => {
        const sizing: number | InvisibleSizing =
          typeof viewDescriptor.visible === 'undefined' ||
          viewDescriptor.visible
            ? viewDescriptor.size
            : { type: 'invisible', cachedVisibleSize: viewDescriptor.size };

        const view = viewDescriptor.view;
        this.doAddView(view, sizing, index, true);
      });

      this._contentSize = this.viewItems.reduce((r, i) => r + i.size, 0);
      this.saveProportions();
    }
  }

  style(styles: ISplitViewStyles): void {
    if (!styles.separatorBorder || styles.separatorBorder === 'transparent') {
      this.el.classList.remove('separator-border');
      this.el.style.removeProperty('--separator-border');
    } else {
      this.el.classList.add('separator-border');
      this.el.style.setProperty('--separator-border', styles.separatorBorder);
    }
  }

  addView(
    view: TView,
    size: number | Sizing,
    index: number = this.viewItems.length,
    skipLayout?: boolean,
  ): void {
    this.doAddView(view, size, index, skipLayout);
  }

  removeView(index: number, sizing?: Sizing): TView {
    if (index < 0 || index >= this.viewItems.length) {
      throw new Error('Index out of bounds');
    }

    if (this.state !== State.Idle) {
      throw new Error('Cant modify splitview');
    }

    this.state = State.Busy;

    try {
      let resolvedSizing = sizing;

      if (resolvedSizing?.type === 'auto') {
        if (this.areViewsDistributed()) {
          resolvedSizing = { type: 'distribute' };
        } else {
          resolvedSizing = { type: 'split', index: resolvedSizing.index };
        }
      }

      const referenceViewItem =
        resolvedSizing?.type === 'split'
          ? this.viewItems[resolvedSizing.index]
          : undefined;

      const viewItemToRemove = this.viewItems.splice(index, 1)[0];

      if (referenceViewItem) {
        referenceViewItem.size += viewItemToRemove.size;
      }

      if (this.viewItems.length >= 1) {
        const sashIndex = Math.max(index - 1, 0);
        const sashItem = this.sashItems.splice(sashIndex, 1)[0];
        sashItem.disposable.dispose();
      }

      this.relayout();

      if (resolvedSizing?.type === 'distribute') {
        this.distributeViewSizes();
      }

      const result = viewItemToRemove.view;
      viewItemToRemove.dispose();
      return result;
    } finally {
      this.state = State.Idle;
    }
  }

  removeAllViews(): TView[] {
    if (this.state !== State.Idle) {
      throw new Error('Cant modify splitview');
    }

    this.state = State.Busy;

    try {
      const viewItems = this.viewItems.splice(0, this.viewItems.length);

      for (const viewItem of viewItems) {
        viewItem.dispose();
      }

      const sashItems = this.sashItems.splice(0, this.sashItems.length);

      for (const sashItem of sashItems) {
        sashItem.disposable.dispose();
      }

      this.relayout();
      return viewItems.map((i) => i.view);
    } finally {
      this.state = State.Idle;
    }
  }

  moveView(from: number, to: number): void {
    if (this.state !== State.Idle) {
      throw new Error('Cant modify splitview');
    }

    const cachedVisibleSize = this.getViewCachedVisibleSize(from);
    const sizing =
      typeof cachedVisibleSize === 'undefined'
        ? this.getViewSize(from)
        : Sizing.Invisible(cachedVisibleSize);
    const view = this.removeView(from);
    this.addView(view, sizing, to);
  }

  swapViews(from: number, to: number): void {
    if (this.state !== State.Idle) {
      throw new Error('Cant modify splitview');
    }

    if (from > to) {
      return this.swapViews(to, from);
    }

    const fromSize = this.getViewSize(from);
    const toSize = this.getViewSize(to);
    const toView = this.removeView(to);
    const fromView = this.removeView(from);

    this.addView(toView, fromSize, from);
    this.addView(fromView, toSize, to);
  }

  isViewVisible(index: number): boolean {
    if (index < 0 || index >= this.viewItems.length) {
      throw new Error('Index out of bounds');
    }

    const viewItem = this.viewItems[index];
    return viewItem.visible;
  }

  setViewVisible(index: number, visible: boolean): void {
    if (index < 0 || index >= this.viewItems.length) {
      throw new Error('Index out of bounds');
    }

    const viewItem = this.viewItems[index];
    viewItem.setVisible(visible);

    this.distributeEmptySpace(index);
    this.layoutViews();
    this.saveProportions();
  }

  getViewCachedVisibleSize(index: number): number | undefined {
    if (index < 0 || index >= this.viewItems.length) {
      throw new Error('Index out of bounds');
    }

    const viewItem = this.viewItems[index];
    return viewItem.cachedVisibleSize;
  }

  layout(size: number, layoutContext?: TLayoutContext): void {
    const previousSize = Math.max(this.size, this._contentSize);
    this.size = size;
    this.layoutContext = layoutContext;

    if (!this.proportions) {
      const indexes = range(this.viewItems.length);
      const lowPriorityIndexes = indexes.filter(
        (i) => this.viewItems[i].priority === LayoutPriority.Low,
      );
      const highPriorityIndexes = indexes.filter(
        (i) => this.viewItems[i].priority === LayoutPriority.High,
      );

      this.resize(
        this.viewItems.length - 1,
        size - previousSize,
        undefined,
        lowPriorityIndexes,
        highPriorityIndexes,
      );
    } else {
      let total = 0;
      let remainderSize = size;

      for (let i = 0; i < this.viewItems.length; i++) {
        const item = this.viewItems[i];
        const proportion = this.proportions[i];

        if (typeof proportion === 'number') {
          total += proportion;
        } else {
          remainderSize -= item.size;
        }
      }

      for (let i = 0; i < this.viewItems.length; i++) {
        const item = this.viewItems[i];
        const proportion = this.proportions[i];

        if (typeof proportion === 'number' && total > 0) {
          item.size = clamp(
            Math.round((proportion * remainderSize) / total),
            item.minimumSize,
            item.maximumSize,
          );
        }
      }
    }

    this.distributeEmptySpace();
    this.layoutViews();
  }

  private saveProportions(): void {
    if (this.proportionalLayout && this._contentSize > 0) {
      this.proportions = this.viewItems.map((v) =>
        v.proportionalLayout && v.visible
          ? v.size / this._contentSize
          : undefined,
      );
    }
  }

  private onSashStart({ sash, start, alt }: ISashEvent): void {
    this.sashDragStartSizes = this.viewItems.map((item) => item.size);
    for (const item of this.viewItems) {
      item.enabled = false;
    }

    const index = this.sashItems.findIndex((item) => item.sash === sash);

    const disposable = combinedDisposable(
      addDisposableListener(this.el.ownerDocument.body, 'keydown', (e) => {
        if (this.sashDragState) {
          resetSashDragState(this.sashDragState.current, e.altKey);
        }
      }),
      addDisposableListener(this.el.ownerDocument.body, 'keyup', () => {
        if (this.sashDragState) {
          resetSashDragState(this.sashDragState.current, false);
        }
      }),
    );

    const resetSashDragState = (start: number, alt: boolean): void => {
      const sizes = this.viewItems.map((i) => i.size);
      let minDelta = Number.NEGATIVE_INFINITY;
      let maxDelta = Number.POSITIVE_INFINITY;

      if (this.inverseAltBehavior) {
        alt = !alt;
      }

      if (alt) {
        const isLastSash = index === this.sashItems.length - 1;

        if (isLastSash) {
          const viewItem = this.viewItems[index];
          minDelta = (viewItem.minimumSize - viewItem.size) / 2;
          maxDelta = (viewItem.maximumSize - viewItem.size) / 2;
        } else {
          const viewItem = this.viewItems[index + 1];
          minDelta = (viewItem.size - viewItem.maximumSize) / 2;
          maxDelta = (viewItem.size - viewItem.minimumSize) / 2;
        }
      }

      let snapBefore: ISashDragSnapState | undefined;
      let snapAfter: ISashDragSnapState | undefined;

      if (!alt) {
        const upIndexes = range(index, -1);
        const downIndexes = range(index + 1, this.viewItems.length);
        const minDeltaUp = upIndexes.reduce(
          (r, i) => r + (this.viewItems[i].minimumSize - sizes[i]),
          0,
        );
        const maxDeltaUp = upIndexes.reduce(
          (r, i) => r + (this.viewItems[i].viewMaximumSize - sizes[i]),
          0,
        );
        const maxDeltaDown =
          downIndexes.length === 0
            ? Number.POSITIVE_INFINITY
            : downIndexes.reduce(
                (r, i) => r + (sizes[i] - this.viewItems[i].minimumSize),
                0,
              );
        const minDeltaDown =
          downIndexes.length === 0
            ? Number.NEGATIVE_INFINITY
            : downIndexes.reduce(
                (r, i) => r + (sizes[i] - this.viewItems[i].viewMaximumSize),
                0,
              );
        const minDelta = Math.max(minDeltaUp, minDeltaDown);
        const maxDelta = Math.min(maxDeltaDown, maxDeltaUp);
        const snapBeforeIndex = this.findFirstSnapIndex(upIndexes);
        const snapAfterIndex = this.findFirstSnapIndex(downIndexes);

        if (typeof snapBeforeIndex === 'number') {
          const viewItem = this.viewItems[snapBeforeIndex];
          const halfSize = Math.floor(viewItem.viewMinimumSize / 2);

          snapBefore = {
            index: snapBeforeIndex,
            limitDelta: viewItem.visible
              ? minDelta - halfSize
              : minDelta + halfSize,
            size: viewItem.size,
          };
        }

        if (typeof snapAfterIndex === 'number') {
          const viewItem = this.viewItems[snapAfterIndex];
          const halfSize = Math.floor(viewItem.viewMinimumSize / 2);

          snapAfter = {
            index: snapAfterIndex,
            limitDelta: viewItem.visible
              ? maxDelta + halfSize
              : maxDelta - halfSize,
            size: viewItem.size,
          };
        }
      }

      this.sashDragState = {
        start,
        current: start,
        index,
        sizes,
        minDelta,
        maxDelta,
        alt,
        snapBefore,
        snapAfter,
        disposable,
      };
    };

    resetSashDragState(start, alt);
  }

  private onSashChange({ current }: ISashEvent): void {
    const dragState = this.sashDragState;

    if (!dragState) {
      throw new Error('Sash drag state must be set on sash change');
    }

    dragState.current = current;

    const {
      index,
      start,
      sizes,
      alt,
      minDelta,
      maxDelta,
      snapBefore,
      snapAfter,
    } = dragState;

    const delta = current - start;
    const newDelta = this.resize(
      index,
      delta,
      sizes,
      undefined,
      undefined,
      minDelta,
      maxDelta,
      snapBefore,
      snapAfter,
    );

    if (alt) {
      const isLastSash = index === this.sashItems.length - 1;
      const newSizes = this.viewItems.map((i) => i.size);
      const viewItemIndex = isLastSash ? index : index + 1;
      const viewItem = this.viewItems[viewItemIndex];
      const newMinDelta = viewItem.size - viewItem.maximumSize;
      const newMaxDelta = viewItem.size - viewItem.minimumSize;
      const resizeIndex = isLastSash ? index - 1 : index + 1;

      this.resize(
        resizeIndex,
        -newDelta,
        newSizes,
        undefined,
        undefined,
        newMinDelta,
        newMaxDelta,
      );
    }

    this.distributeEmptySpace();
    this.layoutViews();
  }

  private onSashEnd(index: number): void {
    this._onDidSashChange.fire(index);
    this.sashDragStartSizes = undefined;

    const dragState = this.sashDragState;

    if (!dragState) {
      throw new Error('Sash drag state must be set on sash end');
    }

    dragState.disposable.dispose();
    this.saveProportions();

    for (const item of this.viewItems) {
      item.enabled = true;
    }
  }

  private onViewChange(
    item: ViewItem<TLayoutContext, TView>,
    size: number | undefined,
  ): void {
    const index = this.viewItems.indexOf(item);

    if (index < 0 || index >= this.viewItems.length) {
      return;
    }

    let newSize = typeof size === 'number' ? size : item.size;
    newSize = clamp(newSize, item.minimumSize, item.maximumSize);

    if (this.inverseAltBehavior && index > 0) {
      this.resize(index - 1, Math.floor((item.size - newSize) / 2));
      this.distributeEmptySpace();
      this.layoutViews();
    } else {
      item.size = newSize;
      this.relayout([index], undefined);
    }
  }

  resizeView(index: number, size: number): void {
    if (index < 0 || index >= this.viewItems.length) {
      return;
    }

    if (this.state !== State.Idle) {
      throw new Error('Cant modify splitview');
    }

    this.state = State.Busy;

    try {
      const indexes = range(this.viewItems.length).filter((i) => i !== index);
      const lowPriorityIndexes = [
        ...indexes.filter(
          (i) => this.viewItems[i].priority === LayoutPriority.Low,
        ),
        index,
      ];
      const highPriorityIndexes = indexes.filter(
        (i) => this.viewItems[i].priority === LayoutPriority.High,
      );

      const item = this.viewItems[index];
      let newSize = Math.round(size);
      newSize = clamp(
        newSize,
        item.minimumSize,
        Math.min(item.maximumSize, this.size),
      );

      item.size = newSize;
      this.relayout(lowPriorityIndexes, highPriorityIndexes);
    } finally {
      this.state = State.Idle;
    }
  }

  resizeViews(sizes: readonly number[]): void {
    if (sizes.length !== this.viewItems.length || this.state !== State.Idle)
      return;
    const total = sizes.reduce((sum, size) => sum + size, 0);
    if (total <= 0) return;
    this.state = State.Busy;
    try {
      this.viewItems.forEach((item, index) => {
        item.size = clamp(
          Math.round((sizes[index] * this.size) / total),
          item.minimumSize,
          item.maximumSize,
        );
      });
      this.relayout();
    } finally {
      this.state = State.Idle;
    }
  }

  isViewExpanded(index: number): boolean {
    if (index < 0 || index >= this.viewItems.length) {
      return false;
    }

    for (const item of this.viewItems) {
      if (item !== this.viewItems[index] && item.size > item.minimumSize) {
        return false;
      }
    }

    return true;
  }

  distributeViewSizes(): void {
    const flexibleViewItems: ViewItem<TLayoutContext, TView>[] = [];
    let flexibleSize = 0;

    for (const item of this.viewItems) {
      if (item.maximumSize - item.minimumSize > 0) {
        flexibleViewItems.push(item);
        flexibleSize += item.size;
      }
    }

    const size = Math.floor(flexibleSize / flexibleViewItems.length);

    for (const item of flexibleViewItems) {
      item.size = clamp(size, item.minimumSize, item.maximumSize);
    }

    const indexes = range(this.viewItems.length);
    const lowPriorityIndexes = indexes.filter(
      (i) => this.viewItems[i].priority === LayoutPriority.Low,
    );
    const highPriorityIndexes = indexes.filter(
      (i) => this.viewItems[i].priority === LayoutPriority.High,
    );

    this.relayout(lowPriorityIndexes, highPriorityIndexes);
  }

  getViewSize(index: number): number {
    if (index < 0 || index >= this.viewItems.length) {
      return -1;
    }

    return this.viewItems[index].size;
  }

  private doAddView(
    view: TView,
    size: number | Sizing,
    index: number = this.viewItems.length,
    skipLayout?: boolean,
  ): void {
    if (this.state !== State.Idle) {
      throw new Error('Cant modify splitview');
    }

    this.state = State.Busy;

    try {
      const container = this.viewContainer.ownerDocument.createElement('div');
      container.classList.add('split-view-view');

      if (index === this.viewItems.length) {
        this.viewContainer.appendChild(container);
      } else {
        this.viewContainer.insertBefore(
          container,
          this.viewContainer.children.item(index),
        );
      }

      const onChangeDisposable = view.onDidChange((size) =>
        this.onViewChange(item, size),
      );
      const containerDisposable = toDisposable(() => container.remove());
      const disposable = combinedDisposable(
        onChangeDisposable,
        containerDisposable,
      );

      let sizing = size;

      if (typeof sizing !== 'number' && sizing.type === 'auto') {
        if (this.areViewsDistributed()) {
          sizing = { type: 'distribute' };
        } else {
          sizing = { type: 'split', index: sizing.index };
        }
      }

      let viewSize: ViewItemSize;

      if (typeof sizing === 'number') {
        viewSize = sizing;
      } else if (sizing.type === 'split') {
        viewSize = this.getViewSize(sizing.index) / 2;
      } else if (sizing.type === 'invisible') {
        viewSize = { cachedVisibleSize: sizing.cachedVisibleSize };
      } else {
        viewSize = view.minimumSize;
      }

      const item =
        this.orientation === Orientation.VERTICAL
          ? new VerticalViewItem<TLayoutContext, TView>(
              container,
              view,
              viewSize,
              disposable,
            )
          : new HorizontalViewItem<TLayoutContext, TView>(
              container,
              view,
              viewSize,
              disposable,
            );

      this.viewItems.splice(index, 0, item);

      if (this.viewItems.length > 1) {
        const opts = {
          orthogonalStartSash: this.orthogonalStartSash,
          orthogonalEndSash: this.orthogonalEndSash,
        };

        const sash =
          this.orientation === Orientation.VERTICAL
            ? new Sash(
                this.sashContainer,
                {
                  getHorizontalSashTop: (s: Sash): number =>
                    this.getSashPosition(s),
                  getHorizontalSashWidth: this.getSashOrthogonalSize,
                },
                { ...opts, orientation: Orientation.HORIZONTAL },
              )
            : new Sash(
                this.sashContainer,
                {
                  getVerticalSashLeft: (s: Sash): number =>
                    this.getSashPosition(s),
                  getVerticalSashHeight: this.getSashOrthogonalSize,
                },
                { ...opts, orientation: Orientation.VERTICAL },
              );

        const sashEventMapper =
          this.orientation === Orientation.VERTICAL
            ? (e: IBaseSashEvent): ISashEvent => ({
                sash,
                start: e.startY,
                current: e.currentY,
                alt: e.altKey,
              })
            : (e: IBaseSashEvent): ISashEvent => ({
                sash,
                start: e.startX,
                current: e.currentX,
                alt: e.altKey,
              });

        const onStart = Event.map(sash.onDidStart, sashEventMapper);
        const onStartDisposable = onStart((e) => this.onSashStart(e));
        const onChange = Event.map(sash.onDidChange, sashEventMapper);
        const onChangeDisposable = onChange((e) => this.onSashChange(e));
        const onEnd = Event.map(sash.onDidEnd, (): number =>
          this.sashItems.findIndex((item) => item.sash === sash),
        );
        const onEndDisposable = onEnd((i) => this.onSashEnd(i));

        const onDidResetDisposable = sash.onDidReset(() => {
          const index = this.sashItems.findIndex((item) => item.sash === sash);
          const upIndexes = range(index, -1);
          const downIndexes = range(index + 1, this.viewItems.length);
          const snapBeforeIndex = this.findFirstSnapIndex(upIndexes);
          const snapAfterIndex = this.findFirstSnapIndex(downIndexes);

          if (
            typeof snapBeforeIndex === 'number' &&
            !this.viewItems[snapBeforeIndex].visible
          ) {
            return;
          }

          if (
            typeof snapAfterIndex === 'number' &&
            !this.viewItems[snapAfterIndex].visible
          ) {
            return;
          }

          this._onDidSashReset.fire(index);
        });

        const sashItemDisposable = combinedDisposable(
          onStartDisposable,
          onChangeDisposable,
          onEndDisposable,
          onDidResetDisposable,
          sash,
        );
        const sashItem: ISashItem = { sash, disposable: sashItemDisposable };

        this.sashItems.splice(index - 1, 0, sashItem);
      }

      moveNodeKeepingFocus(container, view.element);

      let highPriorityIndexes: number[] | undefined;

      if (typeof sizing !== 'number' && sizing.type === 'split') {
        highPriorityIndexes = [sizing.index];
      }

      if (!skipLayout) {
        this.relayout([index], highPriorityIndexes);
      }

      if (
        !skipLayout &&
        typeof sizing !== 'number' &&
        sizing.type === 'distribute'
      ) {
        this.distributeViewSizes();
      }
    } finally {
      this.state = State.Idle;
    }
  }

  private relayout(
    lowPriorityIndexes?: number[],
    highPriorityIndexes?: number[],
  ): void {
    const contentSize = this.viewItems.reduce((r, i) => r + i.size, 0);

    this.resize(
      this.viewItems.length - 1,
      this.size - contentSize,
      undefined,
      lowPriorityIndexes,
      highPriorityIndexes,
    );
    this.distributeEmptySpace();
    this.layoutViews();
    this.saveProportions();
  }

  private resize(
    index: number,
    delta: number,
    sizes: number[] = this.viewItems.map((i) => i.size),
    lowPriorityIndexes?: number[],
    highPriorityIndexes?: number[],
    overloadMinDelta: number = Number.NEGATIVE_INFINITY,
    overloadMaxDelta: number = Number.POSITIVE_INFINITY,
    snapBefore?: ISashDragSnapState,
    snapAfter?: ISashDragSnapState,
  ): number {
    if (index < 0 || index >= this.viewItems.length) {
      return 0;
    }

    const upIndexes = range(index, -1);
    const downIndexes = range(index + 1, this.viewItems.length);

    if (highPriorityIndexes) {
      for (const index of highPriorityIndexes) {
        pushToStart(upIndexes, index);
        pushToStart(downIndexes, index);
      }
    }

    if (lowPriorityIndexes) {
      for (const index of lowPriorityIndexes) {
        pushToEnd(upIndexes, index);
        pushToEnd(downIndexes, index);
      }
    }

    const upItems = upIndexes.map((i) => this.viewItems[i]);
    const upSizes = upIndexes.map((i) => sizes[i]);

    const downItems = downIndexes.map((i) => this.viewItems[i]);
    const downSizes = downIndexes.map((i) => sizes[i]);

    const minDeltaUp = upIndexes.reduce(
      (r, i) => r + (this.viewItems[i].minimumSize - sizes[i]),
      0,
    );
    const maxDeltaUp = upIndexes.reduce(
      (r, i) => r + (this.viewItems[i].maximumSize - sizes[i]),
      0,
    );
    const maxDeltaDown =
      downIndexes.length === 0
        ? Number.POSITIVE_INFINITY
        : downIndexes.reduce(
            (r, i) => r + (sizes[i] - this.viewItems[i].minimumSize),
            0,
          );
    const minDeltaDown =
      downIndexes.length === 0
        ? Number.NEGATIVE_INFINITY
        : downIndexes.reduce(
            (r, i) => r + (sizes[i] - this.viewItems[i].maximumSize),
            0,
          );
    const minDelta = Math.max(minDeltaUp, minDeltaDown, overloadMinDelta);
    const maxDelta = Math.min(maxDeltaDown, maxDeltaUp, overloadMaxDelta);

    let snapped = false;

    if (snapBefore) {
      const snapView = this.viewItems[snapBefore.index];
      const visible = delta >= snapBefore.limitDelta;
      snapped = visible !== snapView.visible;
      snapView.setVisible(visible, snapBefore.size);
    }

    if (!snapped && snapAfter) {
      const snapView = this.viewItems[snapAfter.index];
      const visible = delta < snapAfter.limitDelta;
      snapped = visible !== snapView.visible;
      snapView.setVisible(visible, snapAfter.size);
    }

    if (snapped) {
      return this.resize(
        index,
        delta,
        sizes,
        lowPriorityIndexes,
        highPriorityIndexes,
        overloadMinDelta,
        overloadMaxDelta,
      );
    }

    const clampedDelta = clamp(delta, minDelta, maxDelta);

    for (let i = 0, deltaUp = clampedDelta; i < upItems.length; i++) {
      const item = upItems[i];
      const size = clamp(
        upSizes[i] + deltaUp,
        item.minimumSize,
        item.maximumSize,
      );
      const viewDelta = size - upSizes[i];

      deltaUp -= viewDelta;
      item.size = size;
    }

    for (let i = 0, deltaDown = clampedDelta; i < downItems.length; i++) {
      const item = downItems[i];
      const size = clamp(
        downSizes[i] - deltaDown,
        item.minimumSize,
        item.maximumSize,
      );
      const viewDelta = size - downSizes[i];

      deltaDown += viewDelta;
      item.size = size;
    }

    return clampedDelta;
  }

  private distributeEmptySpace(lowPriorityIndex?: number): void {
    const contentSize = this.viewItems.reduce((r, i) => r + i.size, 0);
    let emptyDelta = this.size - contentSize;

    const indexes = range(this.viewItems.length - 1, -1);
    const lowPriorityIndexes = indexes.filter(
      (i) => this.viewItems[i].priority === LayoutPriority.Low,
    );
    const highPriorityIndexes = indexes.filter(
      (i) => this.viewItems[i].priority === LayoutPriority.High,
    );

    for (const index of highPriorityIndexes) {
      pushToStart(indexes, index);
    }

    for (const index of lowPriorityIndexes) {
      pushToEnd(indexes, index);
    }

    if (typeof lowPriorityIndex === 'number') {
      pushToEnd(indexes, lowPriorityIndex);
    }

    for (let i = 0; emptyDelta !== 0 && i < indexes.length; i++) {
      const item = this.viewItems[indexes[i]];
      const size = clamp(
        item.size + emptyDelta,
        item.minimumSize,
        item.maximumSize,
      );
      const viewDelta = size - item.size;

      emptyDelta -= viewDelta;
      item.size = size;
    }
  }

  private layoutViews(): void {
    this._contentSize = this.viewItems.reduce((r, i) => r + i.size, 0);

    let offset = 0;

    for (const viewItem of this.viewItems) {
      viewItem.layout(offset, this.layoutContext);
      offset += viewItem.size;
    }

    this.sashItems.forEach((item) => item.sash.layout());
    this.updateSashEnablement();
  }

  private updateSashEnablement(): void {
    let previous = false;
    const collapsesDown = this.viewItems.map(
      (i) => (previous = i.size - i.minimumSize > 0 || previous),
    );

    previous = false;
    const expandsDown = this.viewItems.map(
      (i) => (previous = i.maximumSize - i.size > 0 || previous),
    );

    const reverseViews = [...this.viewItems].reverse();
    previous = false;
    const collapsesUp = reverseViews
      .map((i) => (previous = i.size - i.minimumSize > 0 || previous))
      .reverse();

    previous = false;
    const expandsUp = reverseViews
      .map((i) => (previous = i.maximumSize - i.size > 0 || previous))
      .reverse();

    let position = 0;
    for (let index = 0; index < this.sashItems.length; index++) {
      const { sash } = this.sashItems[index];
      const viewItem = this.viewItems[index];
      position += viewItem.size;

      const min = !(collapsesDown[index] && expandsUp[index + 1]);
      const max = !(expandsDown[index] && collapsesUp[index + 1]);

      if (min && max) {
        const upIndexes = range(index, -1);
        const downIndexes = range(index + 1, this.viewItems.length);
        const snapBeforeIndex = this.findFirstSnapIndex(upIndexes);
        const snapAfterIndex = this.findFirstSnapIndex(downIndexes);

        const snappedBefore =
          typeof snapBeforeIndex === 'number' &&
          !this.viewItems[snapBeforeIndex].visible;
        const snappedAfter =
          typeof snapAfterIndex === 'number' &&
          !this.viewItems[snapAfterIndex].visible;

        if (
          snappedBefore &&
          collapsesUp[index] &&
          (position > 0 || this.startSnappingEnabled)
        ) {
          sash.state = SashState.AtMinimum;
        } else if (
          snappedAfter &&
          collapsesDown[index] &&
          (position < this._contentSize || this.endSnappingEnabled)
        ) {
          sash.state = SashState.AtMaximum;
        } else {
          sash.state = SashState.Disabled;
        }
      } else if (min && !max) {
        sash.state = SashState.AtMinimum;
      } else if (!min && max) {
        sash.state = SashState.AtMaximum;
      } else {
        sash.state = SashState.Enabled;
      }
    }
  }

  private getSashPosition(sash: Sash): number {
    let position = 0;

    for (let i = 0; i < this.sashItems.length; i++) {
      position += this.viewItems[i].size;

      if (this.sashItems[i].sash === sash) {
        return position;
      }
    }

    return 0;
  }

  private findFirstSnapIndex(indexes: number[]): number | undefined {
    for (const index of indexes) {
      const viewItem = this.viewItems[index];

      if (!viewItem.visible) {
        continue;
      }

      if (viewItem.snap) {
        return index;
      }
    }

    for (const index of indexes) {
      const viewItem = this.viewItems[index];

      if (viewItem.visible && viewItem.maximumSize - viewItem.minimumSize > 0) {
        return undefined;
      }

      if (!viewItem.visible && viewItem.snap) {
        return index;
      }
    }

    return undefined;
  }

  private areViewsDistributed(): boolean {
    let min: number | undefined = undefined;
    let max: number | undefined = undefined;

    for (const view of this.viewItems) {
      min = min === undefined ? view.size : Math.min(min, view.size);
      max = max === undefined ? view.size : Math.max(max, view.size);

      if (max - min > 2) {
        return false;
      }
    }

    return true;
  }

  override dispose(): void {
    this.sashDragState?.disposable.dispose();

    dispose(this.viewItems);
    this.viewItems = [];

    this.sashItems.forEach((i) => i.disposable.dispose());
    this.sashItems = [];

    super.dispose();
  }
}
