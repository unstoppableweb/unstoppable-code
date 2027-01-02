export interface CanopyRuntimeDescriptor {
  readonly version: 1;
  readonly pid: number;
  readonly startIdentity: string;
  readonly endpoint: {
    readonly kind: 'socket' | 'pipe';
    readonly path: string;
  };
  readonly protocolRange: { readonly min: number; readonly max: number };
  readonly buildVersion: string;
  readonly secureStorageLayout?: string;
  readonly tokenRef: string;
  readonly lifetime?: 'service';
}

export interface CanopyRuntimeDescriptorSource {
  read(signal: AbortSignal): Promise<unknown>;
  readToken(tokenRef: string, signal: AbortSignal): Promise<string | null>;
}

export interface CanopyDaemonProcessInspector {
  inspectProcess(
    pid: number,
    signal: AbortSignal,
  ): Promise<{ readonly startIdentity: string } | null>;
}
