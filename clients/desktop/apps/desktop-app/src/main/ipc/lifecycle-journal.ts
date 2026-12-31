import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  inspectLifecycleJournal,
  lifecycleJournalLocationLabel,
  type LifecycleJournalLocationProjector,
  portableLifecycleJournalLocationLabel,
  quarantineLifecycleJournalEntry,
} from '../lib/w5-lifecycle-journal-review';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { registerIpcHandler } from './register';

const localLabel = (path: string): string =>
  lifecycleJournalLocationLabel(path);

const portableLabel = (path: string): string =>
  portableLifecycleJournalLocationLabel(path);

function labelFor(sender: { id: number }): LifecycleJournalLocationProjector {
  return resolveRemoteBridgeSender(sender) === null
    ? localLabel
    : portableLabel;
}

export function registerLifecycleJournalHandlers(): void {
  registerIpcHandler(IPC_CHANNELS.lifecycleJournalInspect, (event) =>
    inspectLifecycleJournal(labelFor(event.sender)),
  );
  registerIpcHandler(
    IPC_CHANNELS.lifecycleJournalQuarantine,
    (event, request: unknown) =>
      quarantineLifecycleJournalEntry(request, labelFor(event.sender)),
  );
}
