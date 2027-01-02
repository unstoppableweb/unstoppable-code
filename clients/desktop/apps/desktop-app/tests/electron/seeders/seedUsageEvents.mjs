import path from 'node:path';
import { isoDay, writeJsonl } from './fsHelpers.mjs';

export function seedUsageEvents(options) {
  const { userDataDir, events, day } = options ?? {};

  if (!userDataDir) {
    throw new Error('seedUsageEvents requires userDataDir');
  }
  if (!Array.isArray(events) || events.length === 0) {
    throw new Error('seedUsageEvents requires a non-empty events array');
  }

  const resolvedDay = day ?? deriveDay(events);
  const filePath = path.join(
    userDataDir,
    'agent-observability',
    'usage-events',
    `${resolvedDay}.jsonl`,
  );

  writeJsonl(filePath, events);
  return { filePath, day: resolvedDay, events };
}

function deriveDay(events) {
  let latest = 0;
  for (const event of events) {
    const ms = Date.parse(event?.timestamp ?? '');
    if (Number.isFinite(ms) && ms > latest) {
      latest = ms;
    }
  }
  return isoDay(latest > 0 ? latest : Date.now());
}
