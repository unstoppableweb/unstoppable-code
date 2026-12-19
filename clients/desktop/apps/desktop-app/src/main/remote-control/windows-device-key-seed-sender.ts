/**
 * CAN-5865 q-11 route B: whether Windows builds seal the Remote Control device
 * key into the daemon vault. Compiled off until L10c flips it for internal
 * builds after a signed-package run on the Windows runner. A bundled value,
 * never an environment variable. Its own module, so importers read `boolean`.
 */
export const WINDOWS_DEVICE_KEY_SEED_SENDER: boolean = false;
