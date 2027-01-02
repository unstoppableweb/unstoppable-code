import {
  decodeFrameOwnerBackendNodeId,
  isCDPRecord,
  readCDPArray,
} from '../frames/cdp-decode';
import type { RegisteredFrame } from '../frames/frame-registry';
import type { HostSend } from '../frames/host-cdp';

export const PRINT_BINDING = '__canopyPrintRequested';

export const PRINT_REQUEST_LIFETIME_MS = 10 * 60_000;

export const NATIVE_PRINT_WORLD = '__canopy_native_print';

export const NATIVE_PRINT_EXPRESSION = '/* canopy native print */ print()';

const MARK = '__canopyPrintIntercepted';

export function printBridgeScript(): string {
  const binding = JSON.stringify(PRINT_BINDING);
  const mark = JSON.stringify(MARK);
  return `(() => {
  const root = globalThis;
  if (root.print && root.print[${mark}] === true) return;
  const ask = root[${binding}];
  if (typeof ask !== 'function') return;
  try { delete root[${binding}]; } catch {}
  const print = function print() { ask(''); };
  Object.defineProperty(print, ${mark}, { value: true });
  root.print = print;
})()`;
}

const MAX_FRAME_DEPTH = 32;

export async function printBlockedBySandbox(
  deps: {
    getFrame: (frameId: string) => RegisteredFrame | undefined;
    send: HostSend;
  },
  frameId: string,
): Promise<boolean> {
  let frame = deps.getFrame(frameId);
  for (let depth = 0; depth < MAX_FRAME_DEPTH; depth += 1) {
    if (!frame) return true;
    if (frame.parentId === undefined) return false;
    const parent = deps.getFrame(frame.parentId);
    if (!parent) return true;
    const owner = decodeFrameOwnerBackendNodeId(
      await deps
        .send(
          'DOM.getFrameOwner',
          { frameId: frame.frameId },
          parent.sessionId || undefined,
        )
        .catch(() => undefined),
    );
    if (owner === undefined) return true;
    const described = await deps
      .send(
        'DOM.describeNode',
        { backendNodeId: owner },
        parent.sessionId || undefined,
      )
      .catch(() => undefined);
    const node =
      isCDPRecord(described) && isCDPRecord(described.node)
        ? described.node
        : undefined;
    if (!node) return true;
    const attributes = readCDPArray(node.attributes) ?? [];
    for (let index = 0; index + 1 < attributes.length; index += 2) {
      const name = attributes[index];
      const value = attributes[index + 1];
      if (typeof name !== 'string' || name.toLowerCase() !== 'sandbox')
        continue;
      const tokens =
        typeof value === 'string' ? value.toLowerCase().split(/\s+/) : [];
      if (!tokens.includes('allow-modals')) return true;
    }
    frame = parent;
  }
  return true;
}
