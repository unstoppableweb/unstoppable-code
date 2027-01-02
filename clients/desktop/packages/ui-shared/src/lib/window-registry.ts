/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See https://github.com/microsoft/vscode/blob/main/LICENSE.txt
 *  for license information.
 *
 *  Ported to Canopy from VS Code OSS src/vs/base/browser/dom.ts (commit
 *  c4632cac, 2026-06-30): the `registerWindow` / `getWindow` /
 *  `getActiveWindow` window-registry cluster plus the window-scoped
 *  scheduling helpers. Contract-level port, not a line-for-line copy —
 *  Canopy keys the registry by `Window` identity instead of branding windows
 *  with a `vscodeWindowId`, and only the scheduling surface the panel
 *  components actually need is included.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, type IDisposable, toDisposable } from './disposable';
import { Emitter, type Event } from './emitter';

export type PanelWindow = Window & typeof globalThis;

export type WindowTarget = Node | UIEvent | null | undefined;

const mainWindowRef: PanelWindow | undefined =
  typeof window !== 'undefined' ? window : undefined;

const registeredWindows = new Set<PanelWindow>();

if (mainWindowRef) {
  registeredWindows.add(mainWindowRef);
}

const didRegisterEmitter = new Emitter<PanelWindow>();
const didUnregisterEmitter = new Emitter<PanelWindow>();

export const onDidRegisterWindow: Event<PanelWindow> = didRegisterEmitter.event;

export const onDidUnregisterWindow: Event<PanelWindow> =
  didUnregisterEmitter.event;

function requireMainWindow(): PanelWindow {
  if (!mainWindowRef) {
    throw new Error(
      'Panel window registry used outside a DOM environment (no main window)',
    );
  }

  return mainWindowRef;
}

export function registerWindow(targetWindow: Window): IDisposable {
  const win = targetWindow.window;

  if (registeredWindows.has(win)) {
    return Disposable.None;
  }

  registeredWindows.add(win);
  didRegisterEmitter.fire(win);

  return toDisposable(() => {
    if (registeredWindows.delete(win)) {
      didUnregisterEmitter.fire(win);
    }
  });
}

function isNode(target: Node | UIEvent): target is Node {
  return 'nodeType' in target;
}

function isDocumentNode(node: Node): node is Document {
  return node.nodeType === 9;
}

export function getWindow(target: WindowTarget): PanelWindow {
  if (target) {
    if (isNode(target)) {
      if (isDocumentNode(target)) {
        return target.defaultView ?? requireMainWindow();
      }

      const view = target.ownerDocument?.defaultView;

      if (view) {
        return view;
      }
    } else if (target.view) {
      return target.view.window;
    }
  }

  return requireMainWindow();
}

export function getDocument(target: WindowTarget): Document {
  if (target && isNode(target) && isDocumentNode(target)) {
    return target;
  }

  return getWindow(target).document;
}

export function getActiveWindow(): PanelWindow {
  const main = requireMainWindow();

  if (registeredWindows.size > 1) {
    for (const win of registeredWindows) {
      try {
        if (win.document.hasFocus()) {
          return win;
        }
      } catch {}
    }
  }

  return main;
}

export function getWindows(): readonly PanelWindow[] {
  return Array.from(registeredWindows);
}

export type SchedulingTarget = WindowTarget | Window;

function isWindowLike(target: SchedulingTarget): target is Window {
  return (
    typeof target === 'object' &&
    target !== null &&
    'self' in target &&
    'setTimeout' in target &&
    'document' in target
  );
}

function resolveWindow(target: SchedulingTarget): PanelWindow {
  if (target && isWindowLike(target)) {
    return target.window;
  }

  return getWindow(target);
}

export function scheduleWindowAnimationFrame(
  target: SchedulingTarget,
  callback: () => void,
): IDisposable {
  const win = resolveWindow(target);

  if (typeof win.requestAnimationFrame !== 'function') {
    callback();
    return Disposable.None;
  }

  let ran = false;
  const handle = win.requestAnimationFrame(() => {
    ran = true;
    callback();
  });

  return toDisposable(() => {
    if (!ran) {
      win.cancelAnimationFrame(handle);
    }
  });
}

export function scheduleWindowTimeout(
  target: SchedulingTarget,
  callback: () => void,
  delayMs: number,
): IDisposable {
  const win = resolveWindow(target);
  let ran = false;
  const handle = win.setTimeout(() => {
    ran = true;
    callback();
  }, delayMs);

  return toDisposable(() => {
    if (!ran) {
      win.clearTimeout(handle);
    }
  });
}
