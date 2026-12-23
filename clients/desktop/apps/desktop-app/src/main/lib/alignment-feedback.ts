import { createRequire } from 'node:module';
import type { load } from 'koffi';

function hasLoader(value: unknown): value is { load: typeof load } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'load' in value &&
    typeof value.load === 'function'
  );
}

// AppKit is already loaded in Electron main. Bind only the two fixed
// selectors for alignment, never an address or selector from the renderer.
function bindAlignmentFeedback(): () => void {
  // Load on the first Mac drag only. Packaged main uses V8 bytecode and
  // can't dynamically import external modules.
  const binding: unknown = createRequire(__filename)('koffi');
  if (!hasLoader(binding)) throw new Error('Native library loader unavailable');
  const objc = binding.load('/usr/lib/libobjc.A.dylib');
  const getClass = objc.func('void *objc_getClass(const char *name)');
  const selector = objc.func('void *sel_registerName(const char *name)');
  const manager: unknown = getClass('NSHapticFeedbackManager');
  const defaultPerformer: unknown = selector('defaultPerformer');
  const perform: unknown = selector('performFeedbackPattern:performanceTime:');
  // objc_msgSend takes the exact signature of each method (including on arm64).
  const getPerformer = objc.func('objc_msgSend', 'void *', [
    'void *',
    'void *',
  ]);
  const feedback = objc.func('objc_msgSend', 'void', [
    'void *',
    'void *',
    'intptr_t',
    'uintptr_t',
  ]);
  const alignment = 1;
  const defaultDrawingTime = 0;
  return () => {
    // AppKit selects the current device and respects the user's settings.
    const performer: unknown = getPerformer(manager, defaultPerformer);
    if (performer) feedback(performer, perform, alignment, defaultDrawingTime);
  };
}

let perform: (() => void) | null | undefined;
let lastRequest = -Infinity;
const MIN_INTERVAL_MS = 80;

export function requestAlignmentFeedback(): void {
  // Don't queue a burst of ticks when crossing many tabs in one sweep.
  const now = performance.now();
  if (perform === null || now - lastRequest < MIN_INTERVAL_MS) return;
  lastRequest = now;
  try {
    perform ??= bindAlignmentFeedback();
    if (performance.now() - now < MIN_INTERVAL_MS) perform();
  } catch {
    // A missing binding disables only feedback, without retrying on each drag.
    perform = null;
  }
}
