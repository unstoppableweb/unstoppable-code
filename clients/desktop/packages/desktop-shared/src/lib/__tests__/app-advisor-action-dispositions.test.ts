import {
  CHAT_HISTORY_ACTION_TYPES,
  EXPERIMENT_ACTION_TYPES,
  INSTALLED_ITEM_ACTION_TYPES,
  INVENTORY_SYNC_ACTION_TYPES,
  PIPELINES_ACTION_TYPES,
  REMOTE_CONTROL_ACTION_TYPES,
  SETTINGS_ACTION_TYPES,
  TRANSCRIPT_READ_ACTION_TYPES,
} from '@canopy/agent-actions';
import { SLACK_THREAD_ACTION_TYPES } from '@canopy/agent-actions/families/slack-thread/actions';
import { CONVERSATION_ACTION_TYPES } from '@canopy/agent-actions/families/conversation/actions';
import { CanopyGrantNameSchema } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_ACTION_DISPOSITIONS,
  APP_ADVISOR_ACTION_GRANTS,
  APP_ADVISOR_PRESENTATION_ACTION_TYPES,
  type AppAdvisorActionDisposition,
} from '../app-advisor-action-dispositions';
import { APP_ADVISOR_ACTION_CATALOG } from '../app-advisor-actions';

/** Every type DispatchAction accepts: the catalog, transcript reads and the shared-engine families. */
const DISPATCH_ACTION_TYPES = [
  ...new Set([
    ...APP_ADVISOR_ACTION_CATALOG.map((entry) => entry.type),
    ...TRANSCRIPT_READ_ACTION_TYPES,
    ...CHAT_HISTORY_ACTION_TYPES,
    ...INSTALLED_ITEM_ACTION_TYPES,
    ...EXPERIMENT_ACTION_TYPES,
    ...INVENTORY_SYNC_ACTION_TYPES,
    ...REMOTE_CONTROL_ACTION_TYPES,
    ...SETTINGS_ACTION_TYPES,
    ...PIPELINES_ACTION_TYPES,
    // CAN-7749: main-only Orchestrator reads, accepted by DispatchAction but
    // kept out of the renderer's catalog.
    ...SLACK_THREAD_ACTION_TYPES,
    // CAN-9004: the other messaging channels' conversation read, on the same
    // terms.
    ...CONVERSATION_ACTION_TYPES,
  ]),
].sort();

const entries = Object.entries(APP_ADVISOR_ACTION_DISPOSITIONS);

function count(
  predicate: (disposition: AppAdvisorActionDisposition) => boolean,
): number {
  return entries.filter(([, disposition]) => predicate(disposition)).length;
}

function writeGrants(
  disposition: AppAdvisorActionDisposition,
): readonly string[] {
  if (disposition.kind === 'core' && disposition.access === 'write')
    return disposition.grants;
  if (disposition.kind === 'legacy' && disposition.access === 'write')
    return disposition.grants;
  return [];
}

describe('App Advisor action dispositions (CAN-4133)', () => {
  it('every App Advisor action type has exactly one disposition', () => {
    expect(Object.keys(APP_ADVISOR_ACTION_DISPOSITIONS).sort()).toEqual(
      DISPATCH_ACTION_TYPES,
    );
  });

  it('the totals match the specification', () => {
    expect({
      coreWrites: count((d) => d.kind === 'core' && d.access === 'write'),
      coreReads: count((d) => d.kind === 'core' && d.access === 'read'),
      hostPresentation: count((d) => d.kind === 'host_presentation'),
      presentation: count((d) => d.kind === 'presentation'),
      legacyWrites: count((d) => d.kind === 'legacy' && d.access === 'write'),
      legacyReads: count((d) => d.kind === 'legacy' && d.access === 'read'),
    }).toEqual({
      coreWrites: 183,
      coreReads: 127,
      hostPresentation: 5,
      presentation: 87,
      legacyWrites: 36,
      legacyReads: 9,
    });
  });

  it('device MCP discovery is read-only and forced removal stays a shared-engine catalog write', () => {
    for (const type of [
      'installed_items.list_mcp_removals',
      'installed_items.inspect_mcp_removal',
    ] as const)
      expect(APP_ADVISOR_ACTION_DISPOSITIONS[type]).toEqual({
        kind: 'core',
        access: 'read',
        executor: 'shared-engine',
      });
    expect(
      APP_ADVISOR_ACTION_DISPOSITIONS['installed_items.force_mcp_removal'],
    ).toEqual({
      kind: 'core',
      access: 'write',
      executor: 'shared-engine',
      grants: ['core.catalog.write'],
      revision: 'none',
    });
  });

  // CAN-7298: the Remote Control dialog actions run in main through the
  // shared engine, never as renderer presentation.
  it('the Remote Control dialog actions run through the shared engine', () => {
    for (const type of REMOTE_CONTROL_ACTION_TYPES)
      expect(APP_ADVISOR_ACTION_DISPOSITIONS[type]).toEqual({
        kind: 'host_presentation',
        executor: 'shared-engine',
      });
  });

  // CAN-7345: the Portal-era aliases are gone from every list.
  it('no canopy_portal action has a disposition or a catalog entry', () => {
    const removed: readonly string[] = [
      'canopy_portal.open',
      'canopy_portal.close',
      'canopy_portal.open_account_settings',
      'canopy_portal.start',
      'canopy_portal.stop',
    ];
    expect(
      Object.keys(APP_ADVISOR_ACTION_DISPOSITIONS).filter((type) =>
        type.startsWith('canopy_portal.'),
      ),
    ).toEqual([]);
    expect(
      APP_ADVISOR_ACTION_CATALOG.map((entry) => entry.type).filter((type) =>
        type.startsWith('canopy_portal.'),
      ),
    ).toEqual([]);
    for (const name of removed)
      expect({
        name,
        present: Object.hasOwn(APP_ADVISOR_ACTION_DISPOSITIONS, name),
      }).toEqual({ name, present: false });
  });

  it("the grant set is exactly the union of the writes' grants", () => {
    const union = [
      ...new Set(
        entries.flatMap(([, disposition]) => writeGrants(disposition)),
      ),
    ].sort();
    expect(union).toEqual([...APP_ADVISOR_ACTION_GRANTS]);
    for (const grant of APP_ADVISOR_ACTION_GRANTS)
      expect(CanopyGrantNameSchema.safeParse(grant).success).toBe(true);
  });

  it('no write names an approval, vault, client or workspace-record grant', () => {
    const forbidden = [
      'core.approval.',
      'core.vault.',
      'core.client.',
      'core.workspaceRecords.',
    ];
    const grants = entries.flatMap(([, disposition]) =>
      writeGrants(disposition),
    );
    expect(
      grants.filter((grant) =>
        forbidden.some((prefix) => grant.startsWith(prefix)),
      ),
    ).toEqual([]);
  });

  it('the presentation set equals the presentation dispositions', () => {
    expect([...APP_ADVISOR_PRESENTATION_ACTION_TYPES].sort()).toEqual(
      entries
        .filter(([, disposition]) => disposition.kind === 'presentation')
        .map(([type]) => type)
        .sort(),
    );
  });

  // These act on a visible surface but change hosted connections, so a move of
  // that surface must not turn them into presentation (CAN-5765).
  it('the account MCP actions stay integration writes, not presentation', () => {
    for (const type of [
      'mcp.account_connect',
      'mcp.account_reconnect',
      'mcp.account_disconnect',
      'mcp.account_promote',
      'mcp.account_edit',
    ] as const)
      // CAN-6008 B1: main hands them to the surface, keyed, with the lease bound.
      expect(APP_ADVISOR_ACTION_DISPOSITIONS[type]).toEqual({
        kind: 'core',
        access: 'write',
        executor: 'settings-surface',
        grants: ['core.integration.write'],
        revision: 'none',
        requiresInterface: true,
      });
  });

  it('only the two composite types are composite, and only open_tab is presentation with a chatId', () => {
    const composite = entries
      .filter(
        ([, d]) => d.kind === 'core' && d.access === 'write' && d.composite,
      )
      .map(([type]) => type)
      .sort();
    const presentationWhenChatId = entries
      .filter(
        ([, d]) =>
          d.kind === 'core' && d.access === 'write' && d.presentationWhenChatId,
      )
      .map(([type]) => type);
    expect(composite).toEqual([
      'standalone-chat.create_chat',
      'worktree-chat.open_tab',
    ]);
    expect(presentationWhenChatId).toEqual(['worktree-chat.open_tab']);
  });
});
