import { mkdir, open, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import { PipelineHostRefusal } from '@canopy/execution-engine/pipelines/host-actions';
import { isMissingFileError } from '../lib/fs-utils';

const JOURNAL_FILE = 'browser-actions.jsonl';

const JournalEntrySchema = z.discriminatedUnion('event', [
  z.object({
    event: z.literal('step'),
    jobId: z.string(),
  }),
  z.object({
    event: z.literal('paused'),
    pauseId: z.string(),
  }),
  z.object({
    event: z.enum([
      'begin',
      'done',
      'not_executed',
      'unknown',
      'waiting',
      'answered',
      'withdrawn',
    ]),
    action: z.number().int().positive(),
    type: z.string(),
  }),
]);

export type BrowserStepJournalEntry = z.infer<typeof JournalEntrySchema>;

export interface StartedBrowserChange {
  readonly action: number;
  readonly type: string;
}

export async function appendBrowserStepJournal(
  dir: string,
  entry: BrowserStepJournalEntry,
): Promise<void> {
  await mkdir(dir, { recursive: true });
  const file = await open(path.join(dir, JOURNAL_FILE), 'a', 0o600);
  try {
    await file.writeFile(`${JSON.stringify(entry)}\n`);
    await file.datasync();
  } finally {
    await file.close();
  }
}

export async function readBrowserStepJournal(
  dir: string,
): Promise<BrowserStepJournalEntry[]> {
  let raw: string;
  try {
    raw = await readFile(path.join(dir, JOURNAL_FILE), 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw error;
  }
  const lines = raw.split('\n');
  const torn = lines.pop();
  const complete = torn === '' ? lines : [...lines, torn ?? ''];
  try {
    return complete.map((line) => JournalEntrySchema.parse(JSON.parse(line)));
  } catch (error) {
    reportMainAppError(error, { source: 'workflow_browser_step_journal' });
    throw new PipelineHostRefusal(
      'outcome_unknown',
      "The app can't read its record of an earlier try of this step, which may have changed the page. The step didn't start again, so nothing runs twice. Check the site, then start a new run if it's still needed.",
    );
  }
}

export function withdrawnUploads(
  entries: readonly BrowserStepJournalEntry[],
): number {
  return entries.filter((entry) => entry.event === 'withdrawn').length;
}

export function startedBrowserChanges(
  entries: readonly BrowserStepJournalEntry[],
): StartedBrowserChange[] {
  const started = new Map<number, StartedBrowserChange>();
  for (const entry of entries) {
    if (entry.event === 'step' || entry.event === 'paused') continue;
    if (
      entry.event === 'not_executed' ||
      entry.event === 'waiting' ||
      entry.event === 'withdrawn'
    )
      started.delete(entry.action);
    else started.set(entry.action, { action: entry.action, type: entry.type });
  }
  return [...started.values()];
}
