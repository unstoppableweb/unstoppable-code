import type { z } from 'zod';
import type { AgentActionBrand } from '../brand';
import type { AgentActionCatalogEntry } from '../catalog/types';
import type { AgentActionSearchResult } from '../catalog/search';
import type { AgentActionResponse, AgentJson } from '../response';
import type {
  AgentActionToolResult,
  AgentJsonSchema,
} from '../tools/definition';
import {
  findUiOnlyActionField,
  uiOnlyActionFieldMessage,
} from '../tools/dispatch-action';
import { agentActionIssueMessages } from '../tools/issue-messages';
import type { SearchActionsInput } from '../tools/search-actions';
import type { AgentActionHostCapabilities } from './capabilities';

export interface AgentActionPayload {
  type: string;
}

export type AgentActionScopeField = 'projectId' | 'worktreeId';

export interface AgentActionCallScope {
  workspaceId: string;
  worktreeId: string;
  chatId: string;
}

export interface AgentActionCall<H> {
  scope?: AgentActionCallScope;
  turnKey?: string;
  actorKey?: string;
  toolUseId?: string;
  toolUseIdStable?: boolean;
  signal?: AbortSignal;
  reportUnexpectedError?: (error: unknown) => void;
  host: H;
}

export type AgentActionDispatchOutput =
  | AgentActionResponse<string>
  | AgentActionToolResult;

export interface AgentActionFamilyJsonSchema {
  properties: AgentJsonSchema;
  allOf?: readonly AgentJson[];
}

export type AgentActionFamilyJsonSchemaSource =
  | AgentActionFamilyJsonSchema
  | ((
      capabilities?: AgentActionHostCapabilities,
    ) => AgentActionFamilyJsonSchema);

interface AgentActionFamilyBase<H> {
  readonly id: string;
  readonly types: readonly string[];
  catalog(
    brand: AgentActionBrand,
    capabilities?: AgentActionHostCapabilities,
  ): readonly AgentActionCatalogEntry[];
  supportedTypes(capabilities: AgentActionHostCapabilities): readonly string[];
  search?: (
    input: SearchActionsInput,
    call: AgentActionCall<H>,
    capabilities: AgentActionHostCapabilities,
  ) => AgentActionSearchResult;
  readonly hiddenFields?: readonly string[];
  readonly targetFields?: readonly AgentActionScopeField[];
  readonly jsonEnumOrder?: readonly string[];
  readonly dispatchJsonSchema?: AgentActionFamilyJsonSchemaSource;
}

export interface AgentActionFamilyDefinition<
  H,
  A extends AgentActionPayload,
> extends AgentActionFamilyBase<H> {
  ownsType?: (type: unknown) => boolean;
  actionSchema: z.ZodType<A>;
  findUiOnlyField?: (action: Record<string, unknown>) => string | null;
  dispatch(
    action: A,
    call: AgentActionCall<H>,
  ): Promise<AgentActionDispatchOutput>;
}

export type AgentActionFamilyParse<H> =
  | {
      ok: true;
      action: AgentActionPayload;
      dispatch(call: AgentActionCall<H>): Promise<AgentActionDispatchOutput>;
    }
  | { ok: false; issues: string[] };

export interface AgentActionFamily<H> extends AgentActionFamilyBase<H> {
  parse(raw: unknown): AgentActionFamilyParse<H> | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function defineAgentActionFamily<H, A extends AgentActionPayload>(
  definition: AgentActionFamilyDefinition<H, A>,
): AgentActionFamily<H> {
  const ownsType =
    definition.ownsType ??
    ((type: unknown): boolean =>
      typeof type === 'string' && definition.types.includes(type));
  const findUiOnlyField =
    definition.findUiOnlyField ??
    ((action: Record<string, unknown>): string | null =>
      findUiOnlyActionField(action));
  return {
    id: definition.id,
    types: definition.types,
    catalog: (brand, capabilities) => definition.catalog(brand, capabilities),
    supportedTypes: (capabilities) => definition.supportedTypes(capabilities),
    ...(definition.search ? { search: definition.search } : {}),
    ...(definition.hiddenFields
      ? { hiddenFields: definition.hiddenFields }
      : {}),
    ...(definition.targetFields
      ? { targetFields: definition.targetFields }
      : {}),
    ...(definition.jsonEnumOrder
      ? { jsonEnumOrder: definition.jsonEnumOrder }
      : {}),
    ...(definition.dispatchJsonSchema
      ? { dispatchJsonSchema: definition.dispatchJsonSchema }
      : {}),
    parse: (raw): AgentActionFamilyParse<H> | null => {
      if (!ownsType(isRecord(raw) ? raw.type : undefined)) return null;
      const field = isRecord(raw) ? findUiOnlyField(raw) : null;
      if (field)
        return { ok: false, issues: [uiOnlyActionFieldMessage(field)] };
      const parsed = definition.actionSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          issues: agentActionIssueMessages(parsed.error.issues),
        };
      }
      const action = parsed.data;
      return {
        ok: true,
        action,
        dispatch: (call) => definition.dispatch(action, call),
      };
    },
  };
}
