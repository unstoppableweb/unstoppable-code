/**
 * CAN-10549 (WF-1b): whether macOS and Linux builds seal the workflow data
 * keys into the daemon vault. Compiled off until the epoch off Windows is
 * confirmed; turning it on also needs main to ask a spawned daemon for its
 * server proof there. Windows follows the device key's sender instead. A
 * bundled value, never an environment variable. Its own module, so importers
 * read `boolean`.
 */
export const WORKFLOW_VAULT_KEY_SEED_SENDER: boolean = false;
