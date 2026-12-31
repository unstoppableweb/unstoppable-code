export interface CodeGraphHostChannel {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  once(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  exit(code: number): void;
}
