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

/**
 * Request-shape validation for the workspace settings PATCH (REG-2847). Pure
 * and transport-free so the matrix is unit-testable without constructing a
 * `Request`, and so the route stays the thin adapter the web service-layer
 * standard asks for.
 *
 * Every field is optional, and the three-way distinction is the contract:
 * ABSENT leaves the column alone, `null` clears it, a value sets it. `name`
 * is the exception — a workspace always has one, so it cannot be cleared.
 */

/** Longest workspace name, mirroring the create route. */
export const MAX_WORKSPACE_NAME_LENGTH = 256;

/** Longest workspace description. */
export const MAX_WORKSPACE_DESCRIPTION_LENGTH =
  PROTOCOL_MAX_WORKSPACE_DESCRIPTION_LENGTH;

/**
 * Accepted color format. Full six-digit hex only: shorthand and named colors
 * would each need their own normalization before anything could compare two
 * stored values.
 *
 * FORMAT, not membership — a deliberate REG-2846 decision, not an oversight.
 * Which colors are OFFERED is the picker's business, and pinning the server to
 * the swatch list would cost more than it buys:
 *
 * - The only shared palette constant (`WORKSPACE_COLOR_PALETTE`) is declared
 *   in a `'use client'` React component module in `@canopy/ui-shared`, so
 *   importing it here would drag the component graph into a Node route
 *   handler. Copying the swatches into `apps/web` instead would make a second
 *   source of truth that drifts the moment the palette is re-themed.
 * - Membership is not a stable predicate. Re-theming the palette would
 *   retroactively make every stored color invalid, so a workspace could no
 *   longer be renamed without also being recolored.
 *
 * A color outside the palette renders fine (it is a CSS value, not an enum);
 * it just is not pre-selected in the picker. If server-side membership is ever
 * wanted, promote the swatch list into `@canopy/protocol` first and validate
 * against that — do not re-import the component module or fork the list.
 */
export const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

// The host-port limits (REG-2859 contract §1) and their parser are shared with
// the settings dialogs and the desktop relay (CAN-7053): counted after
// deduplication, so repeating a port cannot burn a slot.
export {
  MAX_HOST_PORTS,
  MAX_HOST_PORT,
  MIN_HOST_PORT,
} from '@canopy/protocol/canopy-core/core';

/**
 * `expectedDefaultPluginSelectionsRevision` (REG-3015) is a precondition, not
 * a setting, so it rides beside the patch: the defaults write is refused
 * unless the stored revision still matches. It guards only
 * `defaultPluginSelections` and is rejected without it. Omitted, the defaults
 * write replaces whatever is stored.
 */
export type ParsedWorkspaceSettingsPatch =
  | {
      ok: true;
      patch: CloudWorkspaceSettingsPatch;
      expectedDefaultPluginSelectionsRevision?: number;
    }
  | { ok: false; error: string };

/** True for a value the caller sent as an explicit JSON null. */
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
      // Trim BEFORE the cap, like `name` above: the trimmed value is what gets
      // stored, so measuring the raw one rejected a padded description that
      // fits — and turned a long whitespace-only string, which means "clear
      // this", into a length error.
      const description = body.description.trim();
      if (description.length > MAX_WORKSPACE_DESCRIPTION_LENGTH) {
        return { ok: false, error: 'description too long' };
      }
      // A description trimmed to nothing is the same intent as clearing it, so
      // it is stored as NULL rather than as an empty string the reader would
      // then have to treat as "unset" anyway.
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
      // Trimmed before the cap, for the same reason as `description`: the cap
      // has to measure the block that actually reaches the bundle.
      const instructions = body.defaultAgentInstructions.trim();
      if (instructions.length > MAX_DEFAULT_AGENT_INSTRUCTIONS_LENGTH) {
        return { ok: false, error: 'defaultAgentInstructions too long' };
      }
      // Whitespace-only means "no instructions": the producer would drop it to
      // an empty block anyway, so storing NULL keeps the read side honest
      // about whether the workspace has instructions at all.
      patch.defaultAgentInstructions =
        instructions.length === 0 ? null : instructions;
    }
  }

  if (body.defaultPluginSelections !== undefined) {
    if (isExplicitNull(body.defaultPluginSelections)) {
      patch.defaultPluginSelections = null;
    } else {
      // The same validator the chat-create route applies to its request-body
      // selections: one schema, so a default can never be stored in a shape a
      // create would have rejected.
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
    // Booleans have no clearing form: absent leaves the toggle alone, and the
    // stored default is already `false`, so `null` would be a client bug.
    if (typeof body.hostModeEnabled !== 'boolean') {
      return { ok: false, error: 'invalid hostModeEnabled' };
    }
    patch.hostModeEnabled = body.hostModeEnabled;
  }

  if (body.hostPorts !== undefined) {
    if (isExplicitNull(body.hostPorts)) {
      // The column is a non-nullable list, so the empty list IS the cleared
      // state — `null` and `[]` express the same intent.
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

  // Nothing recognizable was sent. Answering 200 here would report a
  // successful save for a body whose fields all went into the void — most
  // likely a client typo or a newer field this deployment does not know.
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
