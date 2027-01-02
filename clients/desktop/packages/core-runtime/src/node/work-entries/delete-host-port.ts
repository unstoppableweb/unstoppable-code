import type {
  WorkEntryRemovalEntryView,
  WorkEntryRemovalHostPort,
  WorkEntryRemovalHostTypes,
  WorkEntryRemovalTarget,
} from './archive-host-port';

export interface WorkEntryDeleteHostPort<
  T extends WorkEntryRemovalHostTypes,
> extends WorkEntryRemovalHostPort<T> {
  readEntryStrict(target: WorkEntryRemovalTarget): Promise<
    | {
        handle: T['entry'];
        view: WorkEntryRemovalEntryView;
      }
    | undefined
  >;
  incarnationChanged(): Error;
  logError(message: string, error: unknown): void;
  commitBrowserRetirement(): Promise<boolean>;
  markRowRemoved(): void;
}
