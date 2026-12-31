export const AGENT_VISUAL_MODIFIER_KEYS: ReadonlySet<string> = new Set([
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'CapsLock',
]);

interface PointerPosition {
  x: number;
  y: number;
}
interface HostPointerRecord {
  event: Event | null;
  at: PointerPosition | null;
  before: PointerPosition | null;
}

const hostKeys = new WeakMap<Document, { at: number }>();
const hostPointers = new WeakMap<Document, HostPointerRecord>();
const visualsNeedingClick = new Set<string>();
const needsClickListeners = new Set<() => void>();

function hostKeyRecord(ownerDocument: Document): { at: number } {
  const existing = hostKeys.get(ownerDocument);
  if (existing) return existing;
  const record = { at: 0 };
  ownerDocument.addEventListener(
    'keydown',
    (event): void => {
      if (!AGENT_VISUAL_MODIFIER_KEYS.has(event.key)) record.at = Date.now();
    },
    true,
  );
  hostKeys.set(ownerDocument, record);
  return record;
}

export function watchHostTyping(ownerDocument: Document): void {
  hostKeyRecord(ownerDocument);
}

export function lastHostTypingAt(ownerDocument: Document): number {
  return hostKeyRecord(ownerDocument).at;
}

function hostPointerRecord(ownerDocument: Document): HostPointerRecord {
  const existing = hostPointers.get(ownerDocument);
  if (existing) return existing;
  const record: HostPointerRecord = { event: null, at: null, before: null };
  ownerDocument.addEventListener(
    'pointermove',
    (event): void => {
      if (event.pointerType === 'touch') return;
      record.event = event;
      record.before = record.at;
      record.at = { x: event.clientX, y: event.clientY };
    },
    true,
  );
  hostPointers.set(ownerDocument, record);
  return record;
}

export function watchHostPointer(ownerDocument: Document): void {
  hostPointerRecord(ownerDocument);
}

export function hostPointerBefore(
  ownerDocument: Document,
  event: Event,
): PointerPosition | null {
  const record = hostPointerRecord(ownerDocument);
  return record.event === event ? record.before : record.at;
}

export function rememberAgentVisualNeedsClick(document: string): void {
  if (visualsNeedingClick.has(document)) return;
  visualsNeedingClick.add(document);
  for (const listener of [...needsClickListeners]) listener();
}

export function agentVisualNeedsClick(document: string): boolean {
  return visualsNeedingClick.has(document);
}

export function subscribeAgentVisualNeedsClick(
  listener: () => void,
): () => void {
  needsClickListeners.add(listener);
  return (): void => {
    needsClickListeners.delete(listener);
  };
}
