import { parentPort, workerData } from 'node:worker_threads';
import { claudePluginsLeftOut } from '@canopy/execution-engine/node/agent-host/daemon-host/claude-project-settings';

const field = (value: unknown, name: string): unknown =>
  typeof value === 'object' && value !== null
    ? Reflect.get(value, name)
    : undefined;

function text(value: unknown, name: string): string {
  const read = field(value, name);
  if (typeof read !== 'string') throw new Error('Invalid plugin check.');
  return read;
}

const admissions = field(workerData, 'admissions');
if (!Array.isArray(admissions)) throw new Error('Invalid plugin check.');

parentPort?.postMessage(
  claudePluginsLeftOut(
    text(workerData, 'folder'),
    text(workerData, 'configDir'),
    {
      modsDisabled: field(workerData, 'modsDisabled') !== false,
      admissions: admissions.map((each) => ({
        pluginId: text(each, 'pluginId'),
        contentDigest: text(each, 'contentDigest'),
        admittedAt: text(each, 'admittedAt'),
      })),
    },
  ),
);
