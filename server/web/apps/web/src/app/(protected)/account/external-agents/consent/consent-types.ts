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

/** Plain, client-safe shapes shared by the consent page and its server actions. */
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
  /** The metadata document host, or the curated domain; null when neither. */
  from: string | null;
  /** The callback's host (and port when present). */
  returnsTo: string;
  /** The callback is `127.0.0.1` or `localhost`. */
  loopback: boolean;
};

/** Everything the client form needs; computed on the server. */
export type ConsentViewModel = {
  /** The sealed consent snapshot; the only request data the form posts. */
  snapshot: string;
  server: ConsentServer;
  /** Brand display name from the web brand helpers; never a literal. */
  productName: string;
  client: ConsentClientView;
  signedInAs: string;
  /** Groups of this server, in catalog order; only these are offered. */
  groups: ConsentGroupView[];
  /** Each preset's levels for the AVAILABLE groups (unavailable ones stay off). */
  presets: {
    read: Partial<Record<ConsentGroupId, 'read' | 'write'>>;
    write: Partial<Record<ConsentGroupId, 'read' | 'write'>>;
  };
  /** Where the form starts: from the requested scopes, else Read only. */
  initial: {
    preset: 'read' | 'write' | 'custom';
    levels: Partial<Record<ConsentGroupId, ConsentLevel>>;
    /** The client's default: on only for clients that read just the text. */
    textContentCompatibility: boolean;
  };
  /** The person's memberships (Account server only; empty on Tasks). */
  organizations: ConsentOrganizationView[];
  remoteControlEnabled: boolean;
  /** Paired desktops available to Tasks consent when Remote Control is on. */
  desktops: DesktopListState;
  /** `MAX_TOOLS_PER_CONNECTION`. */
  maxTools: number;
};

/** Why the page or an action shows an error state instead of the form. */
export type ConsentRequestErrorReason =
  | 'invalid_client'
  | 'invalid_redirect_uri'
  | 'invalid_request';

/** What `approveConsent` / `cancelConsent` return when they do not redirect. */
export type ConsentActionState =
  | { status: 'idle' }
  /** Snapshot tampered, expired, malformed, or bound to another user/session. */
  | { status: 'expired' }
  /** The decision field did not parse against `consentDecisionSchema`. */
  | { status: 'invalid_decision' }
  /** The server policy check refused the choice (e.g. the 80-tool ceiling). */
  | { status: 'invalid_policy' }
  /** Storage conflict or failure; nothing was connected. */
  | { status: 'conflict' }
  /** Re-validation produced a page error; never redirect. */
  | { status: 'request_error'; reason: ConsentRequestErrorReason }
  /** The pre-authentication budget refused the request. */
  | { status: 'unavailable'; retryAfterSeconds: number };

export const CONSENT_PATH = '/account/external-agents/consent';

/** Each server's name and one-line reach, as the consent header shows them. */
export const CONSENT_SERVER_COPY: typeof EXTERNAL_AGENT_SERVER_COPY =
  EXTERNAL_AGENT_SERVER_COPY;
