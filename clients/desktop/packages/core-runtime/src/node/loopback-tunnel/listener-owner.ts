export interface DialedConnection {
  address: string;
  port: number;
  peerAddress: string;
  peerPort: number;
}

export type LoopbackListenerOwner =
  | 'canopy'
  | 'other'
  | 'unknown'
  | 'unavailable';
