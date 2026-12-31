import type {
  SkillHostReply,
  SkillHostRequest,
} from '@canopy/protocol/canopy-core';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import * as sharedItems from '../canopy-cloud/shared-item-subscriptions';
import * as cloudCopy from './installed-skill-cloud-copy';
import * as lanes from './resource-lanes';
import * as installContext from './skill-install-context';
import * as proto from './skill-host-responder-protocol';
import * as adm from './skill-remove-admissions';

/* CAN-9911 (S2c): Context, uninstall, and receipt responder handlers (S2a+S2b). */
export interface SkillHostContextDeps {
  readonly lanes?: Partial<typeof lanes>;
  readonly installContext?: Partial<typeof installContext>;
  readonly sharedItems?: Partial<typeof sharedItems>;
  readonly cloudCopy?: Partial<typeof cloudCopy>;
}

function admitCtx(
  req: WorkspaceContext | undefined,
  snap: adm.SkillRemoveAdmissionSnapshot | undefined,
): WorkspaceContext | undefined {
  if (!snap) return req;
  const b = snap.context;
  const same =
    b !== undefined &&
    (req?.kind === 'organization'
      ? b.kind === 'organization' && req.organizationId === b.organizationId
      : b.kind === 'personal');
  if (req && !same) throw new adm.SkillRemoveAdmissionChangedError();
  return b;
}

const refuse = (r: proto.SkillHostRefusalReason): never => {
  throw new proto.ResponderRefusedError(r);
};

export async function handleSkillHostContextRequest(
  req: SkillHostRequest,
  signal: AbortSignal,
  isExpired: () => boolean,
  deps: SkillHostContextDeps = {},
): Promise<SkillHostReply | undefined> {
  const lp = { ...lanes, ...deps.lanes };
  const ic = { ...installContext, ...deps.installContext };
  const si = { ...sharedItems, ...deps.sharedItems };
  const cc = { ...cloudCopy, ...deps.cloudCopy };
  const { parentId, requestId } = req;
  const h = { parentId, requestId, ok: true as const };
  const live = (): void => {
    if (isExpired() || signal.aborted) refuse('expired');
  };
  switch (req.method) {
    case 'skillResourceContextEnabled': {
      live();
      const result = lp.skillResourceContextEnabled();
      return { ...h, method: req.method, result };
    }
    case 'skillContextSnapshot': {
      live();
      const raw = await lp.skillContextSnapshot();
      live();
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        refuse('invalid');
      }
      if (!proto.isSnapshotTuple(parsed))
        throw new proto.ResponderRefusedError('invalid');
      return proto.parseWireReply({ ...h, method: req.method, result: parsed });
    }
    case 'assertSkillContextSnapshot': {
      live();
      const { snapshot } = req.params;
      if (!proto.isSnapshotTuple(snapshot)) refuse('invalid');
      await lp.assertSkillContextSnapshot(JSON.stringify(snapshot));
      live();
      return { ...h, method: req.method, result: {} };
    }
    case 'assertStoredSkillContext': {
      live();
      const { localId, projectId, context } = req.params;
      const snap = adm.snapshotSkillRemoveAdmission(localId, parentId);
      const ctx = admitCtx(context, snap);
      await ic.assertStoredSkillContext(
        localId,
        projectId,
        isExpired,
        ctx,
        signal,
      );
      live();
      if (snap) {
        await snap.revalidate();
        snap.assertActive();
      }
      live();
      return { ...h, method: req.method, result: {} };
    }
    case 'getSharedSkillInstallIds': {
      live();
      const { remoteId, primaryOnly } = req.params;
      const ids = await ic.getSharedSkillInstallIds(remoteId, primaryOnly);
      live();
      const result = { localIds: [...ids] };
      return proto.parseWireReply({ ...h, method: req.method, result });
    }
    case 'prepareSkillUninstall': {
      live();
      const { localId, context, admission } = req.params;
      // Proven-peer daemon assigns parentId server-side for the serialized remove.
      const snap = adm.bindSkillRemoveAdmissionParent(
        localId,
        parentId,
        admission,
      );
      const ctx = admitCtx(context, snap);
      const b = await ic.prepareSkillUninstall(localId, ctx);
      live();
      await snap.revalidate();
      snap.assertActive();
      live();
      const receipt = b && proto.projectUninstallReceipt(b.receipt, localId);
      const result = b && receipt ? { accountId: b.accountId, receipt } : null;
      return proto.parseWireReply({ ...h, method: req.method, result });
    }
    case 'recordSkillRemoval': {
      live();
      const { binding: b, localId } = req.params;
      const receipt = proto.narrowSkillReceipt(b.receipt);
      if (receipt.localResourceIds?.includes(localId) !== true)
        refuse('invalid');
      await ic.recordSkillRemoval({ accountId: b.accountId, receipt }, localId);
      return { ...h, method: req.method, result: {} };
    }
    case 'hasSkillInstallReceipt': {
      live();
      const result = await ic.hasSkillInstallReceipt(req.params.localId);
      live();
      return { ...h, method: req.method, result };
    }
    case 'recordSharedItemLocalUninstallDurably': {
      live();
      const { localId } = req.params;
      await si.recordSharedItemLocalUninstallDurably({
        kind: 'skill',
        localId,
      });
      return { ...h, method: req.method, result: {} };
    }
    case 'isInstalledSkillSourceId': {
      live();
      const result = cc.isInstalledSkillSourceId(req.params.sourceId);
      return { ...h, method: req.method, result };
    }
    default:
      return undefined;
  }
}
