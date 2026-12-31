/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *
 *  Adapted from VS Code OSS src/vs/platform/dnd/browser/dnd.ts
 *  (LocalSelectionTransfer, commit c4632cac, 2026-06-30). The payload slot is
 *  keyed by a TransferIdentifier instance instead of a class prototype.
 *--------------------------------------------------------------------------------------------*/

export class TransferIdentifier<T> {
  private payload: T[] | undefined;

  constructor(public readonly description?: string) {}

  writePayload(data: T[]): void {
    this.payload = data;
  }

  readPayload(): T[] | undefined {
    return this.payload;
  }

  clearPayload(): void {
    this.payload = undefined;
  }
}

export class LocalSelectionTransfer {
  private static readonly INSTANCE = new LocalSelectionTransfer();

  private active: TransferIdentifier<unknown> | undefined;

  private constructor() {}

  static getInstance(): LocalSelectionTransfer {
    return LocalSelectionTransfer.INSTANCE;
  }

  hasData<T>(identifier: TransferIdentifier<T>): boolean {
    return identifier === this.active;
  }

  clearData<T>(identifier: TransferIdentifier<T>): void {
    if (this.hasData(identifier)) {
      identifier.clearPayload();
      this.active = undefined;
    }
  }

  getData<T>(identifier: TransferIdentifier<T>): T[] | undefined {
    if (this.hasData(identifier)) {
      return identifier.readPayload();
    }

    return undefined;
  }

  setData<T>(data: T[], identifier: TransferIdentifier<T>): void {
    this.active?.clearPayload();

    identifier.writePayload(data);
    this.active = identifier;
  }
}
