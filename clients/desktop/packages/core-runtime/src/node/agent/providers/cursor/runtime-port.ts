import { createPortSlot } from '../port-slot';

export interface CursorMcpCapabilities {
  readonly http?: boolean;
  readonly sse?: boolean;
}

export interface CursorRuntimePort {
  readonly cursorMcpCapabilities: () => CursorMcpCapabilities;
}

export class CursorRuntimeNotConfiguredError extends Error {
  constructor() {
    super('No agent host has configured its CursorRuntimePort.');
    this.name = 'CursorRuntimeNotConfiguredError';
  }
}

export class CursorRuntimeAlreadyConfiguredError extends Error {
  constructor() {
    super('Another agent host already configured its CursorRuntimePort.');
    this.name = 'CursorRuntimeAlreadyConfiguredError';
  }
}

declare global {
  var __canopyCursorRuntimeTestResolver: (() => CursorRuntimePort) | undefined;
}

const slot = createPortSlot<CursorRuntimePort>({
  readGlobalTestResolver: () => globalThis.__canopyCursorRuntimeTestResolver,
  writeGlobalTestResolver: (resolver) => {
    globalThis.__canopyCursorRuntimeTestResolver = resolver;
  },
  createNotConfiguredError: () => new CursorRuntimeNotConfiguredError(),
  createAlreadyConfiguredError: () => new CursorRuntimeAlreadyConfiguredError(),
});

export const configureCursorRuntime = (runtime: CursorRuntimePort): void =>
  slot.configure(runtime);
export const hasCursorRuntime = (): boolean => slot.has();
export const cursorRuntime = (): CursorRuntimePort => slot.get();
export const setCursorRuntimeTestResolver = (
  resolver: (() => CursorRuntimePort) | undefined,
): void => slot.setTestResolver(resolver);
export const resetCursorRuntimeForTests = (): void => slot.resetForTests();

export const cursorMcpCapabilities: CursorRuntimePort['cursorMcpCapabilities'] =
  () => cursorRuntime().cursorMcpCapabilities();
