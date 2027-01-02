import { webContents, type WebContents } from 'electron';

export function isElectronWebContents(value: unknown): value is WebContents {
  if (typeof value !== 'object' || value === null) return false;
  const id: unknown = Reflect.get(value, 'id');
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) return false;
  return webContents.fromId(id) === value;
}
