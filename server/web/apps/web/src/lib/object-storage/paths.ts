// URL paths the self-host storage routes are served on (CAN-7960). The values
// live in `@canopy/protocol/settings/storage-paths` so the desktop client can
// match the same relay route. This file has that one leaf import, so browser
// code (the web settings client and image adapter) can share the constants
// with the server without bundling storage config.

export {
  STORAGE_PUBLIC_PATH_PREFIX,
  STORAGE_TRANSFER_PATH,
} from '@canopy/protocol/settings/storage-paths';
