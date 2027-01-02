/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See https://github.com/microsoft/vscode/blob/main/LICENSE.txt
 *  for license information.
 *
 *  Ported to Canopy from VS Code OSS src/vs/base/browser/dom.ts and
 *  src/vs/base/browser/domStylesheets.ts (commit c4632cac, 2026-06-30).
 *  Minimal subset required by the Canopy panels primitives, adapted to Canopy
 *  lint rules.
 *--------------------------------------------------------------------------------------------*/

import { type IDisposable, toDisposable } from '../lib/disposable';

export interface EventLike {
  preventDefault(): void;
  stopPropagation(): void;
}

export function stopEvent(event: EventLike, cancelBubble?: boolean): void {
  event.preventDefault();

  if (cancelBubble) {
    event.stopPropagation();
  }
}

export function addDisposableListener<K extends keyof HTMLElementEventMap>(
  element: HTMLElement,
  type: K,
  handler: (event: HTMLElementEventMap[K]) => void,
): IDisposable {
  element.addEventListener(type, handler);
  return toDisposable(() => element.removeEventListener(type, handler));
}

export function addDisposableWindowListener<K extends keyof WindowEventMap>(
  targetWindow: Window,
  type: K,
  handler: (event: WindowEventMap[K]) => void,
): IDisposable {
  targetWindow.addEventListener(type, handler);
  return toDisposable(() => targetWindow.removeEventListener(type, handler));
}

export function createStyleSheet(container: HTMLElement): HTMLStyleElement {
  const style = container.ownerDocument.createElement('style');
  container.appendChild(style);
  return style;
}
