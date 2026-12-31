export type AgentAccessLevel = 'off' | 'read' | 'write';

export type AgentAccessPreset = 'read' | 'write' | 'custom';

export type AgentToolMarker =
  | 'spendsCredits'
  | 'sendsEmail'
  | 'publicEffect'
  | 'actsOnRemote';

export interface AgentAccessToolRow {
  readonly name: string;
  readonly title: string;
  readonly access: 'read' | 'write';
  readonly defaultOff: boolean;
  readonly markers: readonly AgentToolMarker[];
  readonly enabled: boolean;
  readonly available: boolean;
}

export interface AgentAccessGroupRow {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly level: AgentAccessLevel;
  readonly levels: readonly AgentAccessLevel[];
  readonly writeUnavailableReason?: string;
  readonly unavailableReason?: string;
  readonly destructive?: {
    readonly label: string;
    readonly description: string;
    readonly enabled: boolean;
    readonly warning?: string;
  };
  readonly tools: readonly AgentAccessToolRow[];
}

export interface AgentAccessToolCount {
  readonly enabled: number;
  readonly total: number;
  readonly max: number;
}
