/**
 * The daemon owner session's client instance (CAN-5771): its commits'
 * `publishedBy`. Apart from `electron-daemon-owner`, so the preference store
 * names it without loading Electron's daemon modules.
 */
export const DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID =
  'electron-main:pipeline-owner';

/** The client instance main's definition calls lease as. */
export const DESKTOP_PIPELINE_DEFINITIONS_CLIENT_INSTANCE_ID =
  'electron-main:pipeline-definitions';
