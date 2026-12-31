/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See https://github.com/microsoft/vscode/blob/main/LICENSE.txt
 *  for license information.
 *
 *  Ported to Canopy from VS Code OSS src/vs/base/browser/ui/grid/grid.ts
 *  (commit c4632cac, 2026-06-30). Changed for Canopy: no `const enum`, `any`,
 *  `namespace` or non-null assertions; `getViewLocation` is public; and
 *  `getGridLocation` walks three parents, not four, because the Canopy
 *  SplitView has no scrollable wrapper element.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../lib/disposable';
import { type Event } from '../../lib/emitter';
import { type IBoundarySashes, Orientation } from '../sash';
import type {
  AutoSizing as GridViewAutoSizing,
  DistributeSizing as GridViewDistributeSizing,
} from '../splitview';
import {
  type Box,
  type GridBranchNode as GridViewBranchNode,
  type GridNode as GridViewNode,
  GridView,
  type GridLocation,
  type IGridViewOptions,
  type IGridViewStyles,
  isGridBranchNode as isGridViewBranchNode,
  type IView as IGridViewView,
  type IViewSize,
  orthogonal,
  Sizing as GridViewSizing,
  tail,
} from './gridview';

export type { IViewSize };
export { LayoutPriority, Orientation, orthogonal } from './gridview';

export enum Direction {
  Up,
  Down,
  Left,
  Right,
}

function oppositeDirection(direction: Direction): Direction {
  switch (direction) {
    case Direction.Up:
      return Direction.Down;
    case Direction.Down:
      return Direction.Up;
    case Direction.Left:
      return Direction.Right;
    case Direction.Right:
      return Direction.Left;
  }
}

export interface IView extends IGridViewView {
  readonly preferredWidth?: number;

  readonly preferredHeight?: number;
}

export interface GridLeafNode<T extends IView> {
  readonly view: T;
  readonly box: Box;
  readonly cachedVisibleSize: number | undefined;
  readonly maximized: boolean;
}

export interface GridBranchNode<T extends IView> {
  readonly collapsedElement?: HTMLElement;
  readonly collapsedAtEnd?: boolean;
  readonly expandedSize?: number;
  readonly expandedSizes?: readonly number[];
  readonly children: GridNode<T>[];
  readonly box: Box;
}

export type GridNode<T extends IView> = GridLeafNode<T> | GridBranchNode<T>;

export function isGridBranchNode<T extends IView>(
  node: GridNode<T>,
): node is GridBranchNode<T> {
  return 'children' in node;
}

function getGridNode<T extends IView>(
  node: GridNode<T>,
  location: GridLocation,
): GridNode<T> {
  if (location.length === 0) {
    return node;
  }

  if (!isGridBranchNode(node)) {
    throw new Error('Invalid location');
  }

  const [index, ...rest] = location;
  return getGridNode(node.children[index], rest);
}

interface Range {
  readonly start: number;
  readonly end: number;
}

function intersects(one: Range, other: Range): boolean {
  return !(one.start >= other.end || other.start >= one.end);
}

interface Boundary {
  readonly offset: number;
  readonly range: Range;
}

function getBoxBoundary(box: Box, direction: Direction): Boundary {
  const orientation = getDirectionOrientation(direction);
  const offset =
    direction === Direction.Up
      ? box.top
      : direction === Direction.Right
        ? box.left + box.width
        : direction === Direction.Down
          ? box.top + box.height
          : box.left;

  const range = {
    start: orientation === Orientation.HORIZONTAL ? box.top : box.left,
    end:
      orientation === Orientation.HORIZONTAL
        ? box.top + box.height
        : box.left + box.width,
  };

  return { offset, range };
}

function findAdjacentBoxLeafNodes<T extends IView>(
  boxNode: GridNode<T>,
  direction: Direction,
  boundary: Boundary,
): GridLeafNode<T>[] {
  const result: GridLeafNode<T>[] = [];

  function collect(
    node: GridNode<T>,
    currentDirection: Direction,
    currentBoundary: Boundary,
  ): void {
    if (isGridBranchNode(node)) {
      for (const child of node.children) {
        collect(child, currentDirection, currentBoundary);
      }
    } else {
      const { offset, range } = getBoxBoundary(node.box, currentDirection);

      if (
        offset === currentBoundary.offset &&
        intersects(range, currentBoundary.range)
      ) {
        result.push(node);
      }
    }
  }

  collect(boxNode, direction, boundary);
  return result;
}

function getLocationOrientation(
  rootOrientation: Orientation,
  location: GridLocation,
): Orientation {
  return location.length % 2 === 0
    ? orthogonal(rootOrientation)
    : rootOrientation;
}

function getDirectionOrientation(direction: Direction): Orientation {
  return direction === Direction.Up || direction === Direction.Down
    ? Orientation.VERTICAL
    : Orientation.HORIZONTAL;
}

export function getRelativeLocation(
  rootOrientation: Orientation,
  location: GridLocation,
  direction: Direction,
): GridLocation {
  const orientation = getLocationOrientation(rootOrientation, location);
  const directionOrientation = getDirectionOrientation(direction);

  if (orientation === directionOrientation) {
    const [rest, lastIndex] = tail(location);
    let index = lastIndex;

    if (direction === Direction.Right || direction === Direction.Down) {
      index += 1;
    }

    return [...rest, index];
  } else {
    const index =
      direction === Direction.Right || direction === Direction.Down ? 1 : 0;
    return [...location, index];
  }
}

function locationsEqual(one: GridLocation, other: GridLocation): boolean {
  if (one.length !== other.length) {
    return false;
  }

  for (let i = 0; i < one.length; i++) {
    if (one[i] !== other[i]) {
      return false;
    }
  }

  return true;
}

function parentOf(element: HTMLElement): HTMLElement {
  const parentElement = element.parentElement;

  if (!parentElement) {
    throw new Error('Invalid grid element');
  }

  return parentElement;
}

function indexInParent(element: HTMLElement): number {
  const parentElement = parentOf(element);

  let el = parentElement.firstElementChild;
  let index = 0;

  while (el !== element && el !== parentElement.lastElementChild && el) {
    el = el.nextElementSibling;
    index++;
  }

  return index;
}

function getGridLocation(element: HTMLElement): GridLocation {
  const parentElement = parentOf(element);

  if (/\bcanopy-grid-view\b/.test(parentElement.className)) {
    return [];
  }

  const index = indexInParent(parentElement);
  const ancestor = parentOf(parentOf(parentOf(parentElement)));
  return [...getGridLocation(ancestor), index];
}

export type DistributeSizing = { type: 'distribute' };
export type SplitSizing = { type: 'split' };
export type AutoSizing = { type: 'auto' };
export type InvisibleSizing = { type: 'invisible'; cachedVisibleSize: number };
export type Sizing =
  | DistributeSizing
  | SplitSizing
  | AutoSizing
  | InvisibleSizing;

export const Sizing: {
  readonly Distribute: DistributeSizing;
  readonly Split: SplitSizing;
  readonly Auto: AutoSizing;
  Invisible(cachedVisibleSize: number): InvisibleSizing;
} = {
  Distribute: { type: 'distribute' },
  Split: { type: 'split' },
  Auto: { type: 'auto' },
  Invisible(cachedVisibleSize: number): InvisibleSizing {
    return { type: 'invisible', cachedVisibleSize };
  },
};

export type IGridStyles = IGridViewStyles;
export type IGridOptions = IGridViewOptions;

export class Grid<T extends IView = IView> extends Disposable {
  protected gridview: GridView;
  private views = new Map<T, HTMLElement>();

  get orientation(): Orientation {
    return this.gridview.orientation;
  }
  set orientation(orientation: Orientation) {
    this.gridview.orientation = orientation;
  }

  get width(): number {
    return this.gridview.width;
  }

  get height(): number {
    return this.gridview.height;
  }

  get minimumWidth(): number {
    return this.gridview.minimumWidth;
  }

  get minimumHeight(): number {
    return this.gridview.minimumHeight;
  }

  get maximumWidth(): number {
    return this.gridview.maximumWidth;
  }

  get maximumHeight(): number {
    return this.gridview.maximumHeight;
  }

  readonly onDidChange: Event<{ width: number; height: number } | undefined>;

  readonly onDidSashChange: Event<GridLocation>;

  readonly onDidScroll: Event<void>;

  get boundarySashes(): IBoundarySashes {
    return this.gridview.boundarySashes;
  }
  set boundarySashes(boundarySashes: IBoundarySashes) {
    this.gridview.boundarySashes = boundarySashes;
  }

  set edgeSnapping(edgeSnapping: boolean) {
    this.gridview.edgeSnapping = edgeSnapping;
  }

  get element(): HTMLElement {
    return this.gridview.element;
  }

  private didLayout = false;

  readonly onDidChangeViewMaximized: Event<boolean>;

  constructor(view: T | GridView, options: IGridOptions = {}) {
    super();

    if (view instanceof GridView) {
      this.gridview = view;
      this.gridview.getViewMap(this.views);
    } else {
      this.gridview = new GridView(options);
    }

    this._register(this.gridview);
    this._register(
      this.gridview.onDidSashReset((location) => this.onDidSashReset(location)),
    );

    if (!(view instanceof GridView)) {
      this._addView(view, 0, [0]);
    }

    this.onDidChange = this.gridview.onDidChange;
    this.onDidSashChange = this.gridview.onDidSashChange;
    this.onDidScroll = this.gridview.onDidScroll;
    this.onDidChangeViewMaximized = this.gridview.onDidChangeViewMaximized;
  }

  style(styles: IGridStyles): void {
    this.gridview.style(styles);
  }

  layout(
    width: number,
    height: number,
    top: number = 0,
    left: number = 0,
  ): void {
    this.gridview.layout(width, height, top, left);
    this.didLayout = true;
  }

  addView(
    newView: T,
    size: number | Sizing,
    referenceView: T,
    direction: Direction,
  ): void {
    if (this.views.has(newView)) {
      throw new Error("Can't add same view twice");
    }

    const orientation = getDirectionOrientation(direction);

    if (this.views.size === 1 && this.orientation !== orientation) {
      this.orientation = orientation;
    }

    const referenceLocation = this.getViewLocation(referenceView);
    const location = getRelativeLocation(
      this.gridview.orientation,
      referenceLocation,
      direction,
    );

    let viewSize: number | GridViewSizing;

    if (typeof size === 'number') {
      viewSize = size;
    } else if (size.type === 'split') {
      const [, index] = tail(referenceLocation);
      viewSize = GridViewSizing.Split(index);
    } else if (size.type === 'distribute') {
      viewSize = GridViewSizing.Distribute;
    } else if (size.type === 'auto') {
      const [, index] = tail(referenceLocation);
      viewSize = GridViewSizing.Auto(index);
    } else {
      viewSize = size;
    }

    this._addView(newView, viewSize, location);
  }

  private addViewAt(
    newView: T,
    size: number | DistributeSizing | InvisibleSizing,
    location: GridLocation,
  ): void {
    if (this.views.has(newView)) {
      throw new Error("Can't add same view twice");
    }

    let viewSize: number | GridViewSizing;

    if (typeof size === 'number') {
      viewSize = size;
    } else if (size.type === 'distribute') {
      viewSize = GridViewSizing.Distribute;
    } else {
      viewSize = size;
    }

    this._addView(newView, viewSize, location);
  }

  protected _addView(
    newView: T,
    size: number | GridViewSizing,
    location: GridLocation,
  ): void {
    this.views.set(newView, newView.element);
    this.gridview.addView(newView, size, location);
  }

  removeView(view: T, sizing?: Sizing): void {
    if (this.views.size === 1) {
      throw new Error("Can't remove last view");
    }

    const location = this.getViewLocation(view);

    let gridViewSizing:
      | GridViewDistributeSizing
      | GridViewAutoSizing
      | undefined;

    if (sizing?.type === 'distribute') {
      gridViewSizing = GridViewSizing.Distribute;
    } else if (sizing?.type === 'auto') {
      const index = location[location.length - 1];
      gridViewSizing = GridViewSizing.Auto(index === 0 ? 1 : index - 1);
    }

    this.gridview.removeView(location, gridViewSizing);
    this.views.delete(view);
  }

  moveView(
    view: T,
    sizing: number | Sizing,
    referenceView: T,
    direction: Direction,
  ): void {
    const sourceLocation = this.getViewLocation(view);
    const [sourceParentLocation, from] = tail(sourceLocation);

    const referenceLocation = this.getViewLocation(referenceView);
    const targetLocation = getRelativeLocation(
      this.gridview.orientation,
      referenceLocation,
      direction,
    );
    const [targetParentLocation, to] = tail(targetLocation);

    if (locationsEqual(sourceParentLocation, targetParentLocation)) {
      this.gridview.moveView(sourceParentLocation, from, to);
    } else {
      this.removeView(view, typeof sizing === 'number' ? undefined : sizing);
      this.addView(view, sizing, referenceView, direction);
    }
  }

  moveViewTo(view: T, location: GridLocation): void {
    const sourceLocation = this.getViewLocation(view);
    const [sourceParentLocation, from] = tail(sourceLocation);
    const [targetParentLocation, to] = tail(location);

    if (locationsEqual(sourceParentLocation, targetParentLocation)) {
      this.gridview.moveView(sourceParentLocation, from, to);
    } else {
      const size = this.getViewSize(view);
      const orientation = getLocationOrientation(
        this.gridview.orientation,
        sourceLocation,
      );
      const cachedViewSize = this.getViewCachedVisibleSize(view);
      const sizing =
        typeof cachedViewSize === 'undefined'
          ? orientation === Orientation.HORIZONTAL
            ? size.width
            : size.height
          : Sizing.Invisible(cachedViewSize);

      this.removeView(view);
      this.addViewAt(view, sizing, location);
    }
  }

  swapViews(from: T, to: T): void {
    const fromLocation = this.getViewLocation(from);
    const toLocation = this.getViewLocation(to);
    return this.gridview.swapViews(fromLocation, toLocation);
  }

  resizeView(
    view: T,
    size: Partial<IViewSize>,
    updateExpandedSizes = false,
  ): void {
    const location = this.getViewLocation(view);
    return this.gridview.resizeView(location, size, updateExpandedSizes);
  }

  isViewExpanded(view: T): boolean {
    const location = this.getViewLocation(view);
    return this.gridview.isViewExpanded(location);
  }

  isViewMaximized(view: T): boolean {
    const location = this.getViewLocation(view);
    return this.gridview.isViewMaximized(location);
  }

  hasMaximizedView(): boolean {
    return this.gridview.hasMaximizedView();
  }

  getViewSize(view?: T): IViewSize {
    if (!view) {
      return this.gridview.getViewSize();
    }

    const location = this.getViewLocation(view);
    return this.gridview.getViewSize(location);
  }

  getViewCachedVisibleSize(view: T): number | undefined {
    const location = this.getViewLocation(view);
    return this.gridview.getViewCachedVisibleSize(location);
  }

  maximizeView(view: T, excludeViews: readonly T[] = []): void {
    if (this.views.size < 2) {
      throw new Error('At least two views are required to maximize a view');
    }
    const location = this.getViewLocation(view);
    this.gridview.maximizeView(location, excludeViews);
  }

  exitMaximizedView(): void {
    this.gridview.exitMaximizedView();
  }

  expandView(view: T): void {
    const location = this.getViewLocation(view);
    this.gridview.expandView(location);
  }

  distributeViewSizes(): void {
    this.gridview.distributeViewSizes();
  }

  isViewVisible(view: T): boolean {
    const location = this.getViewLocation(view);
    return this.gridview.isViewVisible(location);
  }

  setViewVisible(view: T, visible: boolean): void {
    const location = this.getViewLocation(view);
    this.gridview.setViewVisible(location, visible);
  }

  isViewInCollapsedBranch(view: T): boolean {
    return this.gridview.isViewInCollapsedBranch(this.getViewLocation(view));
  }

  restoreExpandedSizes(): void {
    this.gridview.restoreExpandedSizes();
  }

  setCollapsedViews(
    collapsed: ReadonlySet<T>,
    barSize: number,
    captureExpandedSizes = false,
  ): void {
    this.gridview.setCollapsedViews(collapsed, barSize, captureExpandedSizes);
  }

  getViews(): GridBranchNode<T> {
    return this.toTypedBranchNode(this.gridview.getView());
  }

  getNeighborViews(view: T, direction: Direction, wrap: boolean = false): T[] {
    if (!this.didLayout) {
      throw new Error("Can't call getNeighborViews before first layout");
    }

    const location = this.getViewLocation(view);
    const root = this.getViews();
    const node = getGridNode(root, location);
    let boundary = getBoxBoundary(node.box, direction);

    if (wrap) {
      if (direction === Direction.Up && node.box.top === 0) {
        boundary = {
          offset: root.box.top + root.box.height,
          range: boundary.range,
        };
      } else if (
        direction === Direction.Right &&
        node.box.left + node.box.width === root.box.width
      ) {
        boundary = { offset: 0, range: boundary.range };
      } else if (
        direction === Direction.Down &&
        node.box.top + node.box.height === root.box.height
      ) {
        boundary = { offset: 0, range: boundary.range };
      } else if (direction === Direction.Left && node.box.left === 0) {
        boundary = {
          offset: root.box.left + root.box.width,
          range: boundary.range,
        };
      }
    }

    return findAdjacentBoxLeafNodes(
      root,
      oppositeDirection(direction),
      boundary,
    ).map((n) => n.view);
  }

  getViewLocation(view: T): GridLocation {
    const element = this.views.get(view);

    if (!element) {
      throw new Error('View not found');
    }

    return getGridLocation(element);
  }

  hasView(view: T): boolean {
    return this.views.has(view);
  }

  private toTypedBranchNode(node: GridViewBranchNode): GridBranchNode<T> {
    return {
      children: node.children.map((child) => this.toTypedNode(child)),
      box: node.box,
      ...(node.collapsedElement !== undefined
        ? {
            collapsedElement: node.collapsedElement,
            collapsedAtEnd: node.collapsedAtEnd,
          }
        : {}),
      ...(node.expandedSize !== undefined
        ? { expandedSize: node.expandedSize }
        : {}),
      ...(node.expandedSizes !== undefined
        ? { expandedSizes: node.expandedSizes }
        : {}),
    };
  }

  private toTypedNode(node: GridViewNode): GridNode<T> {
    if (isGridViewBranchNode(node)) {
      return this.toTypedBranchNode(node);
    }

    return {
      view: this.toTypedView(node.view),
      box: node.box,
      cachedVisibleSize: node.cachedVisibleSize,
      maximized: node.maximized,
    };
  }

  private toTypedView(view: IGridViewView): T {
    for (const candidate of this.views.keys()) {
      if (candidate === view) {
        return candidate;
      }
    }

    throw new Error('View not found');
  }

  private onDidSashReset(location: GridLocation): void {
    const resizeToPreferredSize = (candidate: GridLocation): boolean => {
      const node = this.gridview.getView(candidate);

      if (isGridViewBranchNode(node)) {
        return false;
      }

      const view = this.toTypedView(node.view);
      const direction = getLocationOrientation(this.orientation, candidate);
      const size =
        direction === Orientation.HORIZONTAL
          ? view.preferredWidth
          : view.preferredHeight;

      if (typeof size !== 'number') {
        return false;
      }

      const viewSize =
        direction === Orientation.HORIZONTAL
          ? { width: Math.round(size) }
          : { height: Math.round(size) };
      this.gridview.resizeView(candidate, viewSize, true);
      return true;
    };

    if (resizeToPreferredSize(location)) {
      return;
    }

    const [parentLocation, index] = tail(location);

    if (resizeToPreferredSize([...parentLocation, index + 1])) {
      return;
    }

    this.gridview.distributeViewSizes(parentLocation);
  }
}

export interface ISerializableView extends IView {
  toJSON(): object;
}

export interface IViewDeserializer<T extends ISerializableView> {
  fromJSON(json: unknown): T;
}

export interface ISerializedLeafNode {
  type: 'leaf';
  data: unknown;
  size: number;
  visible?: boolean;
  maximized?: boolean;
}

export interface ISerializedBranchNode {
  expandedSize?: number;
  expandedSizes?: readonly number[];
  type: 'branch';
  data: ISerializedNode[];
  size: number;
  visible?: boolean;
}

export type ISerializedNode = ISerializedLeafNode | ISerializedBranchNode;

export interface ISerializedGrid {
  root: ISerializedNode;
  orientation: Orientation;
  width: number;
  height: number;
}

function isLiveSerializableView<T extends ISerializableView>(
  data: unknown,
): data is T {
  return (
    typeof data === 'object' &&
    data !== null &&
    'element' in data &&
    'layout' in data &&
    'toJSON' in data
  );
}

export class SerializableGrid<T extends ISerializableView> extends Grid<T> {
  private static serializeNode<T extends ISerializableView>(
    node: GridNode<T>,
    orientation: Orientation,
  ): ISerializedNode {
    const size =
      orientation === Orientation.VERTICAL ? node.box.width : node.box.height;

    if (!isGridBranchNode(node)) {
      const serializedLeafNode: ISerializedLeafNode = {
        type: 'leaf',
        data: node.view.toJSON(),
        size,
      };

      if (typeof node.cachedVisibleSize === 'number') {
        serializedLeafNode.size = node.cachedVisibleSize;
        serializedLeafNode.visible = false;
      } else if (node.maximized) {
        serializedLeafNode.maximized = true;
      }

      return serializedLeafNode;
    }

    const data = node.children.map((c) =>
      SerializableGrid.serializeNode(c, orthogonal(orientation)),
    );
    if (data.some((c) => c.visible !== false)) {
      return {
        type: 'branch',
        data: data,
        size,
        ...(node.expandedSize !== undefined
          ? { expandedSize: node.expandedSize }
          : {}),
        ...(node.expandedSizes !== undefined
          ? { expandedSizes: node.expandedSizes }
          : {}),
      };
    }
    return { type: 'branch', data: data, size, visible: false };
  }

  static deserialize<T extends ISerializableView>(
    json: ISerializedGrid,
    deserializer: IViewDeserializer<T>,
    options: IGridOptions = {},
  ): SerializableGrid<T> {
    if (typeof json.orientation !== 'number') {
      throw new Error("Invalid JSON: 'orientation' property must be a number.");
    } else if (typeof json.width !== 'number') {
      throw new Error("Invalid JSON: 'width' property must be a number.");
    } else if (typeof json.height !== 'number') {
      throw new Error("Invalid JSON: 'height' property must be a number.");
    }

    const gridview = GridView.deserialize(json, deserializer, options);
    const result = new SerializableGrid<T>(gridview, options);

    return result;
  }

  static from<T extends ISerializableView>(
    gridDescriptor: GridDescriptor<T>,
    options: IGridOptions = {},
  ): SerializableGrid<T> {
    return SerializableGrid.deserialize(
      createSerializedGrid(gridDescriptor),
      {
        fromJSON: (view: unknown): T => {
          if (!isLiveSerializableView<T>(view)) {
            throw new Error(
              'Invalid grid descriptor: leaf data must be a live view',
            );
          }

          return view;
        },
      },
      options,
    );
  }

  private initialLayoutContext: boolean = true;

  serialize(): ISerializedGrid {
    return {
      root: SerializableGrid.serializeNode(this.getViews(), this.orientation),
      orientation: this.orientation,
      width: this.width,
      height: this.height,
    };
  }

  override layout(
    width: number,
    height: number,
    top: number = 0,
    left: number = 0,
  ): void {
    super.layout(width, height, top, left);

    if (this.initialLayoutContext) {
      this.initialLayoutContext = false;
      this.gridview.trySet2x2();
    }
  }
}

export type GridLeafNodeDescriptor<T> = { size?: number; data?: T };
export type GridBranchNodeDescriptor<T> = {
  size?: number;
  groups: GridNodeDescriptor<T>[];
};
export type GridNodeDescriptor<T> =
  | GridBranchNodeDescriptor<T>
  | GridLeafNodeDescriptor<T>;
export type GridDescriptor<T> = {
  orientation: Orientation;
} & GridBranchNodeDescriptor<T>;

function isGridBranchNodeDescriptor<T>(
  nodeDescriptor: GridNodeDescriptor<T>,
): nodeDescriptor is GridBranchNodeDescriptor<T> {
  return 'groups' in nodeDescriptor && nodeDescriptor.groups !== undefined;
}

export function sanitizeGridNodeDescriptor<T>(
  nodeDescriptor: GridNodeDescriptor<T>,
  rootNode: boolean,
): void {
  const mutableDescriptor: {
    size?: number;
    data?: T;
    groups?: GridNodeDescriptor<T>[];
  } = nodeDescriptor;

  if (
    !rootNode &&
    isGridBranchNodeDescriptor(nodeDescriptor) &&
    nodeDescriptor.groups.length <= 1
  ) {
    mutableDescriptor.groups = undefined;
  }

  if (!isGridBranchNodeDescriptor(nodeDescriptor)) {
    return;
  }

  let totalDefinedSize = 0;
  let totalDefinedSizeCount = 0;

  for (const child of nodeDescriptor.groups) {
    sanitizeGridNodeDescriptor(child, false);

    if (child.size) {
      totalDefinedSize += child.size;
      totalDefinedSizeCount++;
    }
  }

  const totalUndefinedSize = totalDefinedSizeCount > 0 ? totalDefinedSize : 1;
  const totalUndefinedSizeCount =
    nodeDescriptor.groups.length - totalDefinedSizeCount;
  const eachUndefinedSize = totalUndefinedSize / totalUndefinedSizeCount;

  for (const child of nodeDescriptor.groups) {
    if (!child.size) {
      child.size = eachUndefinedSize;
    }
  }
}

function createSerializedNode<T>(
  nodeDescriptor: GridNodeDescriptor<T>,
): ISerializedNode {
  if (isGridBranchNodeDescriptor(nodeDescriptor)) {
    return {
      type: 'branch',
      data: nodeDescriptor.groups.map((c) => createSerializedNode(c)),
      size: nodeDescriptor.size ?? 0,
    };
  } else {
    return {
      type: 'leaf',
      data: nodeDescriptor.data,
      size: nodeDescriptor.size ?? 0,
    };
  }
}

function getDimensions(
  node: ISerializedNode,
  orientation: Orientation,
): { width?: number; height?: number } {
  if (node.type === 'branch') {
    const childrenDimensions = node.data.map((c) =>
      getDimensions(c, orthogonal(orientation)),
    );

    if (orientation === Orientation.VERTICAL) {
      const width =
        node.size ||
        (childrenDimensions.length === 0
          ? undefined
          : Math.max(...childrenDimensions.map((d) => d.width || 0)));
      const height =
        childrenDimensions.length === 0
          ? undefined
          : childrenDimensions.reduce((r, d) => r + (d.height || 0), 0);
      return { width, height };
    } else {
      const width =
        childrenDimensions.length === 0
          ? undefined
          : childrenDimensions.reduce((r, d) => r + (d.width || 0), 0);
      const height =
        node.size ||
        (childrenDimensions.length === 0
          ? undefined
          : Math.max(...childrenDimensions.map((d) => d.height || 0)));
      return { width, height };
    }
  } else {
    const width = orientation === Orientation.VERTICAL ? node.size : undefined;
    const height = orientation === Orientation.VERTICAL ? undefined : node.size;
    return { width, height };
  }
}

export function createSerializedGrid<T>(
  gridDescriptor: GridDescriptor<T>,
): ISerializedGrid {
  sanitizeGridNodeDescriptor(gridDescriptor, true);

  const root = createSerializedNode(gridDescriptor);
  const { width, height } = getDimensions(root, gridDescriptor.orientation);

  return {
    root,
    orientation: gridDescriptor.orientation,
    width: width || 1,
    height: height || 1,
  };
}
