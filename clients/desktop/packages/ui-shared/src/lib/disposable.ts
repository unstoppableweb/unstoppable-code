/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See https://github.com/microsoft/vscode/blob/main/LICENSE.txt
 *  for license information.
 *
 *  Ported to Canopy from VS Code OSS src/vs/base/common/lifecycle.ts
 *  (commit c4632cac, 2026-06-30). Minimal subset required by the Canopy panels
 *  primitives (sash / splitview / gridview), adapted to Canopy lint rules.
 *--------------------------------------------------------------------------------------------*/

export interface IDisposable {
  dispose(): void;
}

export function toDisposable(fn: () => void): IDisposable {
  let disposed = false;

  return {
    dispose(): void {
      if (!disposed) {
        disposed = true;
        fn();
      }
    },
  };
}

export function dispose<T extends IDisposable>(disposables: T[]): T[] {
  const errors: unknown[] = [];

  for (const disposable of disposables) {
    try {
      disposable.dispose();
    } catch (error) {
      errors.push(error);
    }
  }

  if (errors.length > 0) {
    const firstError = errors[0];

    if (firstError instanceof Error) {
      throw firstError;
    }

    throw new Error('Encountered an error while disposing of disposables');
  }

  return disposables;
}

export function combinedDisposable(...disposables: IDisposable[]): IDisposable {
  return toDisposable(() => {
    dispose(disposables);
  });
}

export class DisposableStore implements IDisposable {
  private readonly _toDispose = new Set<IDisposable>();
  private _isDisposed = false;

  get isDisposed(): boolean {
    return this._isDisposed;
  }

  dispose(): void {
    if (this._isDisposed) {
      return;
    }

    this._isDisposed = true;
    this.clear();
  }

  clear(): void {
    if (this._toDispose.size === 0) {
      return;
    }

    const disposables = Array.from(this._toDispose);
    this._toDispose.clear();
    dispose(disposables);
  }

  add<T extends IDisposable>(o: T): T {
    if (Object.is(o, this)) {
      throw new Error('Cannot register a disposable on itself!');
    }

    if (this._isDisposed) {
      o.dispose();
    } else {
      this._toDispose.add(o);
    }

    return o;
  }
}

export abstract class Disposable implements IDisposable {
  static readonly None: IDisposable = Object.freeze<IDisposable>({
    dispose(): void {},
  });

  private readonly _store = new DisposableStore();

  dispose(): void {
    this._store.dispose();
  }

  protected _register<T extends IDisposable>(o: T): T {
    if (Object.is(o, this)) {
      throw new Error('Cannot register a disposable on itself!');
    }

    return this._store.add(o);
  }
}
