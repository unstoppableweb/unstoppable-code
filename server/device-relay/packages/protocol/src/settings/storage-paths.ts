// URL paths a self-hosted server's storage routes are served on (CAN-7960).
// Kept free of imports so browser code, the web server, and the desktop main
// process can share them without bundling the settings barrel or storage
// config.

/** Path the server's storage relay serves uploads and downloads on. */
export const STORAGE_TRANSFER_PATH = '/api/v1/storage/transfers';
/** Path prefix the `public` store is served under on non-GCS backends. */
export const STORAGE_PUBLIC_PATH_PREFIX = '/api/v1/storage/public/';
