import type { ItemHarnessInstalls } from '@canopy/protocol/plugins';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { StagedPlugin } from './harness-installs';
import { createPluginStandInStore, servedStandIns } from './stand-ins';

const links = createPluginStandInStore();

export async function withServedStandIns(
  records: Readonly<Record<string, ItemHarnessInstalls>>,
  staged: ReadonlyMap<string, StagedPlugin>,
): Promise<Record<string, ItemHarnessInstalls>> {
  const served: Record<string, ItemHarnessInstalls> = { ...records };
  let read: Awaited<ReturnType<typeof links.read>>;
  try {
    read = await links.read();
  } catch (error) {
    logMainProcessWarn(
      '[plugin-stand-ins]',
      `Could not read the stand-in records: ${error instanceof Error ? error.message : String(error)}`,
    );
    return served;
  }
  for (const [key, link] of Object.entries(read)) {
    const record = Object.prototype.hasOwnProperty.call(records, key)
      ? records[key]
      : undefined;
    if (record === undefined) continue;
    const standIns = servedStandIns(record, link, staged.get(key));
    if (Object.keys(standIns).length > 0) served[key] = { ...record, standIns };
  }
  return served;
}
