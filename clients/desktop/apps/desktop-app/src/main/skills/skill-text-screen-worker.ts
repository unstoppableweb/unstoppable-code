import { parentPort, workerData } from 'node:worker_threads';
import { screenSharedSkillBytes } from '@canopy/ui-shared/lib/skill-byte-screen';

const rawSkill: unknown = workerData;
if (typeof rawSkill !== 'string') throw new Error('Expected skill text');
parentPort?.postMessage(screenSharedSkillBytes(rawSkill));
