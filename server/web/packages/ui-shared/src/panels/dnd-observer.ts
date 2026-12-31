/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *
 *  Adapted from VS Code OSS src/vs/base/browser/dom.ts (DragAndDropObserver,
 *  IDragAndDropObserverCallbacks; commit c4632cac, 2026-06-30).
 *--------------------------------------------------------------------------------------------*/

import { Disposable, type IDisposable, toDisposable } from '../lib/disposable';

export interface IDragAndDropObserverCallbacks {
  readonly onDragEnter?: (e: DragEvent) => void;
  readonly onDragLeave?: (e: DragEvent) => void;
  readonly onDrop?: (e: DragEvent) => void;
  readonly onDragEnd?: (e: DragEvent) => void;
  readonly onDragStart?: (e: DragEvent) => void;
  readonly onDrag?: (e: DragEvent) => void;
  readonly onDragOver?: (e: DragEvent, dragDuration: number) => void;
}

type DragAndDropEventType =
  | 'dragstart'
  | 'drag'
  | 'dragenter'
  | 'dragover'
  | 'dragleave'
  | 'dragend'
  | 'drop';

function addDisposableListener(
  element: HTMLElement,
  type: DragAndDropEventType,
  handler: (e: DragEvent) => void,
): IDisposable {
  element.addEventListener(type, handler);
  return toDisposable((): void => {
    element.removeEventListener(type, handler);
  });
}

export class DragAndDropObserver extends Disposable {
  private counter = 0;

  private dragStartTime = 0;

  constructor(
    private readonly element: HTMLElement,
    private readonly callbacks: IDragAndDropObserverCallbacks,
  ) {
    super();

    this.registerListeners();
  }

  private registerListeners(): void {
    if (this.callbacks.onDragStart) {
      this._register(
        addDisposableListener(
          this.element,
          'dragstart',
          (e: DragEvent): void => {
            this.callbacks.onDragStart?.(e);
          },
        ),
      );
    }

    if (this.callbacks.onDrag) {
      this._register(
        addDisposableListener(this.element, 'drag', (e: DragEvent): void => {
          this.callbacks.onDrag?.(e);
        }),
      );
    }

    this._register(
      addDisposableListener(this.element, 'dragenter', (e: DragEvent): void => {
        this.counter++;
        this.dragStartTime = e.timeStamp;

        this.callbacks.onDragEnter?.(e);
      }),
    );

    this._register(
      addDisposableListener(this.element, 'dragover', (e: DragEvent): void => {
        e.preventDefault();

        this.callbacks.onDragOver?.(e, e.timeStamp - this.dragStartTime);
      }),
    );

    this._register(
      addDisposableListener(this.element, 'dragleave', (e: DragEvent): void => {
        this.counter--;

        if (this.counter === 0) {
          this.dragStartTime = 0;

          this.callbacks.onDragLeave?.(e);
        }
      }),
    );

    this._register(
      addDisposableListener(this.element, 'dragend', (e: DragEvent): void => {
        this.counter = 0;
        this.dragStartTime = 0;

        this.callbacks.onDragEnd?.(e);
      }),
    );

    this._register(
      addDisposableListener(this.element, 'drop', (e: DragEvent): void => {
        this.counter = 0;
        this.dragStartTime = 0;

        this.callbacks.onDrop?.(e);
      }),
    );
  }
}
