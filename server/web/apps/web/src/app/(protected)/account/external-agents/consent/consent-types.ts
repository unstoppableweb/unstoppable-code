import type {
  ExternalAgentAccessGroup,
  ExternalAgentAccessTool,
  ExternalAgentOrganization,
  ExternalAgentServer,
  ExternalAgentToolGroup,
  ExternalAgentToolMarkers,
} from '@canopy/protocol/external-agents';
import type { DesktopListState } from '@canopy/ui-app/external-agents/external-agents-parts';
import { EXTERNAL_AGENT_SERVER_COPY } from '@canopy/ui-app/external-agents/display';

export type ConsentServer = ExternalAgentServer;

export type ConsentGroupId = ExternalAgentToolGroup;

export type ConsentLevel = 'off' | 'read' | 'write';

export type ConsentToolMarkers = ExternalAgentToolMarkers;

export type ConsentToolView = ExternalAgentAccessTool;

export type ConsentGroupView = ExternalAgentAccessGroup;

export type ConsentOrganizationView = ExternalAgentOrganization;

export type ConsentClientView = {
  name: string;
  verified: boolean;
  from: string | null;
  returnsTo: string;
  loopback: boolean;
};

export type ConsentViewModel = {
  snapshot: string;
  server: ConsentServer;
  productName: string;
  client: ConsentClientView;
  signedInAs: string;
  groups: ConsentGroupView[];
  presets: {
    read: Partial<Record<ConsentGroupId, 'read' | 'write'>>;
    write: Partial<Record<ConsentGroupId, 'read' | 'write'>>;
  };
  initial: {
    preset: 'read' | 'write' | 'custom';
    levels: Partial<Record<ConsentGroupId, ConsentLevel>>;
    textContentCompatibility: boolean;
  };
  organizations: ConsentOrganizationView[];
  remoteControlEnabled: boolean;
  desktops: DesktopListState;
  maxTools: number;
};

export type ConsentRequestErrorReason =
  | 'invalid_client'
  | 'invalid_redirect_uri'
  | 'invalid_request';

export type ConsentActionState =
  | { status: 'idle' }
  | { status: 'expired' }
  | { status: 'invalid_decision' }
  | { status: 'invalid_policy' }
  | { status: 'conflict' }
  | { status: 'request_error'; reason: ConsentRequestErrorReason }
  | { status: 'unavailable'; retryAfterSeconds: number };

export const CONSENT_PATH = '/account/external-agents/consent';

export const CONSENT_SERVER_COPY: typeof EXTERNAL_AGENT_SERVER_COPY =
  EXTERNAL_AGENT_SERVER_COPY;
