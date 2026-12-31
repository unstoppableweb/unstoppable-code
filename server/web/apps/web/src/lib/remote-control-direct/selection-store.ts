import { z } from 'zod';
import { reportWebAppError } from '@/lib/web-app-error';
import type { DirectSelection } from './remote-control-mode';

const SELECTION_KEY_PREFIX = 'canopy.remote_control_direct_selection:';
const CLOSED_KEY_PREFIX = 'canopy.remote_control_direct_closed:';
const MAX_CLOSED = 64;

const DeviceIdSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);

const SelectionSchema = z.object({
  deviceId: DeviceIdSchema,
  name: z.string().max(120),
});

const ClosedSchema = z.array(DeviceIdSchema).max(MAX_CLOSED);

const NONE_CLOSED: readonly string[] = [];

const listeners = new Set<() => void>();
const selections = new Map<string, DirectSelection | null>();
const closedComputers = new Map<string, readonly string[]>();

function readStored<T>(
  key: string,
  schema: z.ZodType<T>,
  whenUnreadable: T | null = null,
): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = schema.safeParse(raw ? JSON.parse(raw) : null);
    return parsed.success ? parsed.data : null;
  } catch (error) {
    reportWebAppError(error, { surface: 'window' });
    return whenUnreadable;
  }
}

function writeStored(key: string, value: unknown): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    reportWebAppError(error, { surface: 'window' });
  }
}

function storeSelection(
  accountKey: string,
  selection: DirectSelection | null,
): void {
  selections.set(accountKey, selection);
  writeStored(`${SELECTION_KEY_PREFIX}${accountKey}`, selection);
}

function forgetSelection(accountKey: string, deviceId: string): void {
  const stored = readStored(
    `${SELECTION_KEY_PREFIX}${accountKey}`,
    SelectionSchema,
  );
  if (stored === null || stored.deviceId === deviceId)
    storeSelection(accountKey, null);
  else selections.set(accountKey, null);
}

function changeClosed(
  accountKey: string,
  change: (closed: readonly string[]) => readonly string[],
): void {
  const key = `${CLOSED_KEY_PREFIX}${accountKey}`;
  const known = readClosedDirectComputers(accountKey);
  const stored = change(readStored(key, ClosedSchema, known) ?? NONE_CLOSED);
  closedComputers.set(accountKey, change(known));
  writeStored(key, stored.length === 0 ? null : stored);
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

export function readDirectSelection(
  accountKey: string,
): DirectSelection | null {
  const known = selections.get(accountKey);
  if (known !== undefined) return known;
  const selection = readStored(
    `${SELECTION_KEY_PREFIX}${accountKey}`,
    SelectionSchema,
  );
  selections.set(accountKey, selection);
  return selection;
}

export function readClosedDirectComputers(
  accountKey: string,
): readonly string[] {
  const known = closedComputers.get(accountKey);
  if (known !== undefined) return known;
  const closed =
    readStored(`${CLOSED_KEY_PREFIX}${accountKey}`, ClosedSchema) ??
    NONE_CLOSED;
  closedComputers.set(accountKey, closed);
  return closed;
}

export function writeDirectSelection(
  accountKey: string,
  selection: DirectSelection | null,
): void {
  storeSelection(accountKey, selection);
  if (selection !== null)
    changeClosed(accountKey, (closed) =>
      closed.filter((deviceId) => deviceId !== selection.deviceId),
    );
  notify();
}

export function forgetDirectSelection(
  accountKey: string,
  deviceId: string,
): void {
  forgetSelection(accountKey, deviceId);
  notify();
}

export function closeDirectComputer(
  accountKey: string,
  deviceId: string,
): void {
  forgetSelection(accountKey, deviceId);
  changeClosed(accountKey, (closed) =>
    [deviceId, ...closed.filter((other) => other !== deviceId)].slice(
      0,
      MAX_CLOSED,
    ),
  );
  notify();
}

export function subscribeDirectSelection(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
