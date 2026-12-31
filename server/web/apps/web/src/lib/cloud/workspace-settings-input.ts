import { isArchiveRetentionDays } from '@canopy/protocol/archive-retention';
import { parseEgressAllowedHosts } from './egress-allowed-hosts';
import {
  MAX_HOST_PORTS,
  MAX_HOST_PORT,
  MIN_HOST_PORT,
  parseHostPorts,
} from '@canopy/protocol/canopy-core/core';
import { MAX_WORKSPACE_DESCRIPTION_LENGTH as PROTOCOL_MAX_WORKSPACE_DESCRIPTION_LENGTH } from '@canopy/protocol';
import {
  MAX_DEFAULT_AGENT_INSTRUCTIONS_LENGTH,
  parsePluginSelectionsInput,
} from '@/lib/capabilities/cloud-chat-capabilities';
import type { CloudWorkspaceSettingsPatch } from '@/lib/cloud/cloud-service';
import { isProjectStartPage } from '@canopy/protocol/start-page';

export const MAX_WORKSPACE_NAME_LENGTH = 256;

export const MAX_WORKSPACE_DESCRIPTION_LENGTH =
  PROTOCOL_MAX_WORKSPACE_DESCRIPTION_LENGTH;

export const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

export {
  MAX_HOST_PORTS,
  MAX_HOST_PORT,
  MIN_HOST_PORT,
} from '@canopy/protocol/canopy-core/core';

export type ParsedWorkspaceSettingsPatch =
  | {
      ok: true;
      patch: CloudWorkspaceSettingsPatch;
      expectedDefaultPluginSelectionsRevision?: number;
    }
  | { ok: false; error: string };

function isExplicitNull(value: unknown): value is null {
  return value === null;
}

export function parseWorkspaceSettingsPatch(
  body: Record<string, unknown>,
): ParsedWorkspaceSettingsPatch {
  const patch: {
    deletionRetentionDays?: number;
    name?: string;
    description?: string | null;
    color?: string | null;
    defaultAgentInstructions?: string | null;
    defaultModelDefinitionId?: string | null;
    defaultPluginSelections?: CloudWorkspaceSettingsPatch['defaultPluginSelections'];
    startPage?: CloudWorkspaceSettingsPatch['startPage'];
    hostModeEnabled?: boolean;
    hostPorts?: number[];
    egressAllowedHosts?: string[];
  } = {};

  if (body.deletionRetentionDays !== undefined) {
    if (!isArchiveRetentionDays(body.deletionRetentionDays))
      return {
        ok: false,
        error: 'deletionRetentionDays must be an integer between 1 and 36500',
      };
    patch.deletionRetentionDays = body.deletionRetentionDays;
  }
  if (body.name !== undefined) {
    if (typeof body.name !== 'string')
      return { ok: false, error: 'invalid name' };
    const name = body.name.trim();
    if (name.length === 0) return { ok: false, error: 'name is required' };
    if (name.length > MAX_WORKSPACE_NAME_LENGTH) {
      return { ok: false, error: 'name too long' };
    }
    patch.name = name;
  }

  if (body.description !== undefined) {
    if (isExplicitNull(body.description)) {
      patch.description = null;
    } else if (typeof body.description !== 'string') {
      return { ok: false, error: 'invalid description' };
    } else {
      const description = body.description.trim();
      if (description.length > MAX_WORKSPACE_DESCRIPTION_LENGTH) {
        return { ok: false, error: 'description too long' };
      }
      patch.description = description.length === 0 ? null : description;
    }
  }

  if (body.color !== undefined) {
    if (isExplicitNull(body.color)) {
      patch.color = null;
    } else if (
      typeof body.color !== 'string' ||
      !HEX_COLOR_PATTERN.test(body.color)
    ) {
      return { ok: false, error: 'color must be a #RRGGBB hex string' };
    } else {
      patch.color = body.color;
    }
  }

  if (body.defaultModelDefinitionId !== undefined) {
    const model = body.defaultModelDefinitionId;
    if (
      model !== null &&
      (typeof model !== 'string' ||
        model.trim().length === 0 ||
        model.length > 256 ||
        model !== model.trim())
    ) {
      return { ok: false, error: 'invalid defaultModelDefinitionId' };
    }
    patch.defaultModelDefinitionId = model;
  }

  if (body.defaultAgentInstructions !== undefined) {
    if (isExplicitNull(body.defaultAgentInstructions)) {
      patch.defaultAgentInstructions = null;
    } else if (typeof body.defaultAgentInstructions !== 'string') {
      return { ok: false, error: 'invalid defaultAgentInstructions' };
    } else {
      const instructions = body.defaultAgentInstructions.trim();
      if (instructions.length > MAX_DEFAULT_AGENT_INSTRUCTIONS_LENGTH) {
        return { ok: false, error: 'defaultAgentInstructions too long' };
      }
      patch.defaultAgentInstructions =
        instructions.length === 0 ? null : instructions;
    }
  }

  if (body.defaultPluginSelections !== undefined) {
    if (isExplicitNull(body.defaultPluginSelections)) {
      patch.defaultPluginSelections = null;
    } else {
      const parsed = parsePluginSelectionsInput(body.defaultPluginSelections);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      patch.defaultPluginSelections = parsed.selections;
    }
  }

  if (body.startPage !== undefined) {
    if (isExplicitNull(body.startPage)) {
      patch.startPage = null;
    } else if (!isProjectStartPage(body.startPage)) {
      return { ok: false, error: 'invalid startPage' };
    } else {
      patch.startPage = body.startPage;
    }
  }

  if (body.hostModeEnabled !== undefined) {
    if (typeof body.hostModeEnabled !== 'boolean') {
      return { ok: false, error: 'invalid hostModeEnabled' };
    }
    patch.hostModeEnabled = body.hostModeEnabled;
  }

  if (body.hostPorts !== undefined) {
    if (isExplicitNull(body.hostPorts)) {
      patch.hostPorts = [];
    } else {
      const parsed = parseHostPorts(body.hostPorts);
      if (!parsed.ok) {
        return {
          ok: false,
          error:
            parsed.reason === 'too_many'
              ? `hostPorts allows at most ${MAX_HOST_PORTS} ports`
              : `hostPorts must be integers between ${MIN_HOST_PORT} and ${MAX_HOST_PORT}`,
        };
      }
      patch.hostPorts = parsed.ports;
    }
  }

  if (body.egressAllowedHosts !== undefined) {
    const parsed = parseEgressAllowedHosts(body.egressAllowedHosts);
    if (!parsed.ok) return parsed;
    patch.egressAllowedHosts = parsed.hosts;
  }

  const expectedRevision = body.expectedDefaultPluginSelectionsRevision;
  if (expectedRevision !== undefined) {
    if (
      typeof expectedRevision !== 'number' ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0
    ) {
      return {
        ok: false,
        error:
          'expectedDefaultPluginSelectionsRevision must be a non-negative integer',
      };
    }
    if (patch.defaultPluginSelections === undefined) {
      return {
        ok: false,
        error:
          'expectedDefaultPluginSelectionsRevision requires defaultPluginSelections',
      };
    }
  }

  if (Object.keys(patch).length === 0) {
    return { ok: false, error: 'no settings fields to update' };
  }
  return expectedRevision === undefined
    ? { ok: true, patch }
    : {
        ok: true,
        patch,
        expectedDefaultPluginSelectionsRevision: expectedRevision,
      };
}
