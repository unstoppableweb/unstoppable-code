import { DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES } from '../device-relay';

/** Controller windows supported by the desktop bridge. */
export const REMOTE_SURFACES = ['main', 'app-advisor'] as const;
export type RemoteSurface = (typeof REMOTE_SURFACES)[number];
export const ACCOUNT_PROXY_SIGN_IN_STATE_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Bytes sealing adds around a fragment's body: its flags byte, the session
 * envelope header (type and session id), the channel's send counter and the
 * authentication tag.
 */
export const SEALED_FRAGMENT_OVERHEAD_BYTES = 1 + 17 + 8 + 16;

/**
 * Wire limits shared by Node and portable codecs. A full fragment, sealed,
 * fills one relay data frame exactly (CAN-10429): 65,470 bytes.
 */
export const MAX_FRAGMENT_BYTES =
  DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES - SEALED_FRAGMENT_OVERHEAD_BYTES;
export const MAX_MESSAGE_BYTES = 256 * 1024 * 1024;
export const COMPRESSION_THRESHOLD_BYTES = 8 * 1024;
