import type {
  AuthenticateRequest,
  AuthenticateResponse,
  CloseSessionResponse,
  ForkSessionRequest,
  ForkSessionResponse,
  DeleteSessionResponse,
  Implementation,
  InitializeResponse,
  JsonRpcId,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  PromptSuggestion,
  RequestPermissionRequest,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionNotification,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
} from '@agentclientprotocol/sdk/unstable';
import type {
  ReadableStream as NodeReadableStream,
  WritableStream as NodeWritableStream,
} from 'node:stream/web';

export interface AcpTransport {
  input: ReadableStream<Uint8Array> | NodeReadableStream<Uint8Array>;
  output: WritableStream<Uint8Array> | NodeWritableStream<Uint8Array>;
  close(): void;
}

export interface AcpPermissionRequest {
  requestId: JsonRpcId;
  resourceGeneration: number;
  request: RequestPermissionRequest;
  signal: AbortSignal;
}

export interface AcpClientOptions {
  transport: AcpTransport;
  clientInfo: Implementation;
  clientCapabilityMeta?: Record<string, unknown>;
  resourceGeneration: number;
  onUpdate(
    update: SessionNotification,
    resourceGeneration: number,
  ): void | Promise<void>;
  onPromptSuggestions?: (
    sessionId: string,
    suggestions: PromptSuggestion[],
    resourceGeneration: number,
  ) => void;
  onPermission?: (request: AcpPermissionRequest) => Promise<'allow' | 'deny'>;
  timeouts?: {
    initializeMs?: number;
    requestMs?: number;
    promptMs?: number | null;
    permissionMs?: number;
    cancelMs?: number;
    turnCancelMs?: number;
  };
  maxMessageBytes?: number;
  maxPendingUpdates?: number;
}

export type AcpResumeSessionRequest = ResumeSessionRequest &
  Pick<NewSessionRequest, 'mcpServers'>;

export type AcpForkSessionRequest = ForkSessionRequest &
  Pick<NewSessionRequest, 'mcpServers'>;

export interface AcpClient {
  readonly closed: Promise<void>;
  getInitialization(): InitializeResponse;
  supportsAdditionalDirectories(): boolean;
  authenticate(
    params: AuthenticateRequest,
    signal?: AbortSignal,
  ): Promise<AuthenticateResponse>;
  newSession(params: NewSessionRequest): Promise<NewSessionResponse>;
  forkSession(
    params: AcpForkSessionRequest,
    signal?: AbortSignal,
  ): Promise<ForkSessionResponse>;
  loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse>;
  resumeSession(
    params: AcpResumeSessionRequest,
  ): Promise<ResumeSessionResponse>;
  listSessions(
    params?: ListSessionsRequest,
    signal?: AbortSignal,
  ): Promise<ListSessionsResponse>;
  closeSession(sessionId: string): Promise<CloseSessionResponse>;
  deleteSession(sessionId: string): Promise<DeleteSessionResponse>;
  setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
    signal?: AbortSignal,
  ): Promise<SetSessionConfigOptionResponse>;
  prompt(
    params: PromptRequest,
    resourceGeneration: number,
    signal?: AbortSignal,
  ): Promise<PromptResponse>;
  cancel(sessionId: string): Promise<void>;
  extMethod(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<unknown>;
  invalidate(): void;
  close(): void;
}
