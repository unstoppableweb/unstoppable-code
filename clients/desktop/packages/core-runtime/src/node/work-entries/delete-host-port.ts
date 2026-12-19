/*
 * The host side of the manual Work Entry Delete and Archive in core
 * (CAN-10574): the shared removal members plus what only the delete needs.
 * The host owns the browser retirement and its single-use token, so the
 * retirement's operation is closed over, never passed to core. Members are
 * append-only.
 */

import type {
  WorkEntryRemovalEntryView,
  WorkEntryRemovalHostPort,
  WorkEntryRemovalHostTypes,
  WorkEntryRemovalTarget,
} from './archive-host-port';

export interface WorkEntryDeleteHostPort<
  T extends WorkEntryRemovalHostTypes,
> extends WorkEntryRemovalHostPort<T> {
  /** A strict registry read: an unreadable registry rejects. */
  readEntryStrict(target: WorkEntryRemovalTarget): Promise<
    | {
        handle: T['entry'];
        view: WorkEntryRemovalEntryView;
      }
    | undefined
  >;
  /** The refusal callers match by its exact message. */
  incarnationChanged(): Error;
  logError(message: string, error: unknown): void;
  /** Settles the prepared browser retirement; resolves to whether cleanup is pending. */
  commitBrowserRetirement(): Promise<boolean>;
  /** Tells the retirement the commit point passed. */
  markRowRemoved(): void;
}
