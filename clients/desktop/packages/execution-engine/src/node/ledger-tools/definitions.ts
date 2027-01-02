import { BRAND } from '@canopy/brand/current';
import {
  ADD_LEDGER_ENTRY_TOOL_JSON_SCHEMA,
  SEARCH_LEDGER_ENTRIES_TOOL_DESCRIPTION,
  SEARCH_LEDGER_ENTRIES_TOOL_JSON_SCHEMA,
  UPDATE_LEDGER_ENTRY_TOOL_JSON_SCHEMA,
  addLedgerEntryToolDescription,
  updateLedgerEntryToolDescription,
} from '@canopy/protocol/canopy-core';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '../../lib/canopy-injected-tools';
import type { JsonValue } from '../codex-runtime/generated/serde_json/JsonValue';
import type { DynamicToolSpec } from '../codex-runtime/generated/v2/DynamicToolSpec';

const appName = BRAND.displayName;

const ledgerToolDescriptionNames = {
  appName,
  searchCodexToolName:
    CANOPY_INJECTED_TOOL_REGISTRY.search_ledger_entries.codexToolName,
};

export const ADD_LEDGER_ENTRY_DESCRIPTION = addLedgerEntryToolDescription(
  ledgerToolDescriptionNames,
);

export const SEARCH_LEDGER_ENTRIES_DESCRIPTION =
  SEARCH_LEDGER_ENTRIES_TOOL_DESCRIPTION;

export const UPDATE_LEDGER_ENTRY_DESCRIPTION = updateLedgerEntryToolDescription(
  ledgerToolDescriptionNames,
);

export const addLedgerEntryJsonSchema: JsonValue =
  ADD_LEDGER_ENTRY_TOOL_JSON_SCHEMA;

export const searchLedgerEntriesJsonSchema: JsonValue =
  SEARCH_LEDGER_ENTRIES_TOOL_JSON_SCHEMA;

export const updateLedgerEntryJsonSchema: JsonValue =
  UPDATE_LEDGER_ENTRY_TOOL_JSON_SCHEMA;

export function buildLedgerCodexDynamicToolSpecs(): DynamicToolSpec[] {
  return [
    {
      type: 'function',
      name: CANOPY_INJECTED_TOOL_REGISTRY.add_ledger_entry.codexToolName,
      description: ADD_LEDGER_ENTRY_DESCRIPTION,
      inputSchema: addLedgerEntryJsonSchema,
    },
    {
      type: 'function',
      name: CANOPY_INJECTED_TOOL_REGISTRY.search_ledger_entries.codexToolName,
      description: SEARCH_LEDGER_ENTRIES_DESCRIPTION,
      inputSchema: searchLedgerEntriesJsonSchema,
    },
    {
      type: 'function',
      name: CANOPY_INJECTED_TOOL_REGISTRY.update_ledger_entry.codexToolName,
      description: UPDATE_LEDGER_ENTRY_DESCRIPTION,
      inputSchema: updateLedgerEntryJsonSchema,
    },
  ];
}
