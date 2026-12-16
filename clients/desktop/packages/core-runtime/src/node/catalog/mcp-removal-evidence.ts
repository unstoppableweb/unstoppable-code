import { randomUUID } from 'node:crypto';
import {
  MCP_REMOVAL_RECEIPT_MAX_BYTES,
  McpRemovalReceiptSchema,
  type McpRemovalReceipt,
  type McpRemovalSourceIdentity,
} from '@canopy/protocol/mcp-removal';

export { MCP_REMOVAL_RECEIPT_MAX_BYTES };
export type { McpRemovalReceipt };
export type McpRemovalLeafIdentity = McpRemovalSourceIdentity;
export const MCP_REMOVAL_MAX_RECEIPTS = 128;
const DEVICE_ID_RE = /^[a-f0-9-]{1,256}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type McpRemovalLeaf =
  | { kind: 'absent' }
  | { kind: 'file'; identity: McpRemovalLeafIdentity }
  | { kind: 'unexpected' };

/** Paths and all durability/permission decisions are supplied by the trusted host. */
export interface McpRemovalEvidenceHost {
  /** Exclusive, private operation directory, durably linked up to the data root. */
  createOperation(recoveryId: string): Promise<void>;
  /** Refuse symlinked/non-private operation directories; never chmod the source. */
  assertPrivateOperation(recoveryId: string): Promise<void>;
  source(serverId: string): Promise<McpRemovalLeaf>;
  evidence(recoveryId: string): Promise<McpRemovalLeaf>;
  /** Bounded UTF-8 read of the regular, non-symlinked receipt (at most 128 KiB). */
  readReceipt(recoveryId: string): Promise<string>;
  /** Durable private write; exclusive for prepare, atomic replacement thereafter. */
  writeReceipt(receipt: McpRemovalReceipt, exclusive: boolean): Promise<void>;
  /** Flush the receipt's folder without rewriting the receipt. */
  flushReceipt(recoveryId: string): Promise<void>;
  /** Rename only. Never unlink, copy-and-delete or replace an evidence leaf. */
  moveToEvidence(serverId: string, recoveryId: string): Promise<void>;
  /** Flush the private directory, and the source directory when a leaf moved. */
  flushCustody(
    serverId: string,
    recoveryId: string,
    sourceExisted: boolean,
  ): Promise<void>;
  /** Bounded scan; fail rather than truncating if the bound is exceeded. */
  listOperations(limit: number): Promise<string[]>;
}

export type McpRemovalEvidenceCode =
  | 'receipt_unusable'
  | 'receipt_limit'
  | 'source_changed'
  | 'evidence_conflict'
  | 'evidence_missing'
  | 'unexpected_leaf'
  | 'leaf_unreadable'
  | 'stage_order';

/** Deliberately excludes paths, raw documents and underlying parser diagnostics. */
export class McpRemovalEvidenceError extends Error {
  constructor(readonly code: McpRemovalEvidenceCode) {
    super(
      'Device MCP removal could not continue. Inspect the removal recovery before retrying.',
    );
    this.name = 'McpRemovalEvidenceError';
  }
}

export class McpRemovalPreparationError extends Error {
  constructor(readonly recoveryId: string) {
    super(
      'Device MCP removal preparation was not confirmed. Inspect recovery before retrying.',
    );
    this.name = 'McpRemovalPreparationError';
  }
}

function isAbsentError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

export function sameMcpRemovalLeaf(
  left: McpRemovalLeafIdentity | null,
  right: McpRemovalLeafIdentity | null,
): boolean {
  return left === null || right === null
    ? left === right
    : left.device === right.device &&
        left.inode === right.inode &&
        left.birth === right.birth &&
        left.modified === right.modified &&
        left.size === right.size;
}

export function mcpRemovalLeafIdentity(
  leaf: McpRemovalLeaf,
): McpRemovalLeafIdentity | null {
  if (leaf.kind === 'unexpected')
    throw new McpRemovalEvidenceError('unexpected_leaf');
  return leaf.kind === 'file' ? leaf.identity : null;
}

/**
 * Bounded removal-only custody, not general config/index publication recovery.
 * The repository must hold its server lease and a short disk-queue turn for
 * each call. Token cleanup and reference rewriting happen between calls.
 */
export class McpConfigRemovalEvidence {
  constructor(private readonly host: McpRemovalEvidenceHost) {}

  async read(serverId: string, id: string): Promise<McpRemovalReceipt> {
    if (!DEVICE_ID_RE.test(serverId) || !UUID_RE.test(id))
      throw new McpRemovalEvidenceError('receipt_unusable');
    await this.host.assertPrivateOperation(id);
    let receipt: McpRemovalReceipt;
    try {
      const text = await this.host.readReceipt(id);
      if (Buffer.byteLength(text, 'utf8') > MCP_REMOVAL_RECEIPT_MAX_BYTES)
        throw new McpRemovalEvidenceError('receipt_unusable');
      receipt = McpRemovalReceiptSchema.parse(JSON.parse(text));
    } catch {
      throw new McpRemovalEvidenceError('receipt_unusable');
    }
    if (receipt.serverId !== serverId || receipt.recoveryId !== id)
      throw new McpRemovalEvidenceError('receipt_unusable');
    return receipt;
  }

  async find(serverId: string): Promise<McpRemovalReceipt[]> {
    if (!DEVICE_ID_RE.test(serverId))
      throw new McpRemovalEvidenceError('receipt_unusable');
    return (await this.listReceipts()).filter(
      (receipt) => receipt.serverId === serverId,
    );
  }

  async listReceipts(): Promise<McpRemovalReceipt[]> {
    const ids = await this.host.listOperations(MCP_REMOVAL_MAX_RECEIPTS);
    if (ids.length > MCP_REMOVAL_MAX_RECEIPTS)
      throw new McpRemovalEvidenceError('receipt_limit');
    const receipts: McpRemovalReceipt[] = [];
    for (const id of ids) {
      // A damaged receipt cannot be treated as proof that no recovery exists.
      if (!UUID_RE.test(id))
        throw new McpRemovalEvidenceError('receipt_unusable');
      await this.host.assertPrivateOperation(id);
      let parsed: McpRemovalReceipt;
      try {
        const text = await this.host.readReceipt(id);
        if (Buffer.byteLength(text, 'utf8') > MCP_REMOVAL_RECEIPT_MAX_BYTES)
          throw new McpRemovalEvidenceError('receipt_unusable');
        parsed = McpRemovalReceiptSchema.parse(JSON.parse(text));
      } catch (error) {
        // A crash before the prepared receipt can leave an empty directory.
        // It is not a recovery and is never deleted automatically.
        if (
          isAbsentError(error) &&
          (await this.host.evidence(id)).kind === 'absent'
        )
          continue;
        throw new McpRemovalEvidenceError('receipt_unusable');
      }
      if (parsed.recoveryId !== id)
        throw new McpRemovalEvidenceError('receipt_unusable');
      receipts.push(parsed);
    }
    return receipts;
  }

  async prepare(options: {
    serverId: string;
    source: McpRemovalLeafIdentity | null;
    /** Null requires exact server-scoped cleanup by the OAuth owner. */
    configIds: string[] | null;
  }): Promise<McpRemovalReceipt> {
    const receipt = McpRemovalReceiptSchema.parse({
      version: 1,
      serverId: options.serverId,
      recoveryId: randomUUID(),
      source: options.source,
      configIds: options.configIds,
      custody: false,
      credentials: false,
      index: 'pending',
    });
    // Schema-valid config IDs can still exceed the bounded receipt reader.
    // Server-scoped OAuth cleanup does not require these optional identities.
    if (
      Buffer.byteLength(JSON.stringify(receipt), 'utf8') >
      MCP_REMOVAL_RECEIPT_MAX_BYTES
    )
      receipt.configIds = null;
    if (
      !sameMcpRemovalLeaf(
        receipt.source,
        mcpRemovalLeafIdentity(await this.host.source(receipt.serverId)),
      )
    )
      throw new McpRemovalEvidenceError('source_changed');
    // The bounded scan refuses a larger store, which would block inspection
    // and repair of every server, so refuse the new receipt instead.
    if (
      (await this.host.listOperations(MCP_REMOVAL_MAX_RECEIPTS)).length >=
      MCP_REMOVAL_MAX_RECEIPTS
    )
      throw new McpRemovalEvidenceError('receipt_limit');
    try {
      await this.host.createOperation(receipt.recoveryId);
      await this.host.assertPrivateOperation(receipt.recoveryId);
      await this.host.writeReceipt(receipt, true);
    } catch {
      throw new McpRemovalPreparationError(receipt.recoveryId);
    }
    return receipt;
  }

  private async readCustodyState(
    serverId: string,
    id: string,
  ): Promise<{
    receipt: McpRemovalReceipt;
    evidence: McpRemovalLeafIdentity | null;
  }> {
    const receipt = await this.read(serverId, id);
    const source = mcpRemovalLeafIdentity(await this.host.source(serverId));
    const evidence = mcpRemovalLeafIdentity(await this.host.evidence(id));
    if (evidence !== null) {
      if (
        receipt.source === null ||
        !sameMcpRemovalLeaf(receipt.source, evidence)
      )
        throw new McpRemovalEvidenceError('evidence_conflict');
      // Includes a same-ID replacement after the original rename. Never adopt it.
      if (source !== null) throw new McpRemovalEvidenceError('source_changed');
    } else if (receipt.source !== null) {
      if (receipt.custody || source === null)
        throw new McpRemovalEvidenceError('evidence_missing');
      if (!sameMcpRemovalLeaf(receipt.source, source))
        throw new McpRemovalEvidenceError('source_changed');
    } else if (source !== null) {
      throw new McpRemovalEvidenceError('source_changed');
    }
    return { receipt, evidence };
  }

  /** Read-only incarnation fence before binding a pending uninstall pointer. */
  async validateCustody(
    serverId: string,
    id: string,
  ): Promise<McpRemovalReceipt> {
    return (await this.readCustodyState(serverId, id)).receipt;
  }

  async takeCustody(serverId: string, id: string): Promise<McpRemovalReceipt> {
    const { receipt, evidence } = await this.readCustodyState(serverId, id);
    if (evidence === null && receipt.source !== null) {
      // The private exclusive directory and the repository's lock exclude
      // owned races. Another OS process inside private storage is not excluded.
      await this.host.moveToEvidence(serverId, id);
      if (
        !sameMcpRemovalLeaf(
          receipt.source,
          mcpRemovalLeafIdentity(await this.host.evidence(id)),
        )
      )
        throw new McpRemovalEvidenceError('evidence_conflict');
      if (mcpRemovalLeafIdentity(await this.host.source(serverId)) !== null)
        throw new McpRemovalEvidenceError('source_changed');
    }
    // Also re-flush on prepared-receipt replay after a crash just after rename.
    await this.host.flushCustody(serverId, id, receipt.source !== null);
    if (receipt.custody) return receipt;
    const next = { ...receipt, custody: true };
    await this.host.writeReceipt(next, false);
    return next;
  }

  /** The source must remain absent before later cleanup/reconciliation. */
  async assertRemoved(
    serverId: string,
    id: string,
  ): Promise<McpRemovalReceipt> {
    const receipt = await this.read(serverId, id);
    if (!receipt.custody) throw new McpRemovalEvidenceError('stage_order');
    if (mcpRemovalLeafIdentity(await this.host.source(serverId)) !== null)
      throw new McpRemovalEvidenceError('source_changed');
    const evidence = mcpRemovalLeafIdentity(await this.host.evidence(id));
    if (!sameMcpRemovalLeaf(receipt.source, evidence))
      throw new McpRemovalEvidenceError('evidence_missing');
    return receipt;
  }

  /**
   * Idempotent: a receipt that already records the stage is not rewritten,
   * only re-flushed, since its rename may have landed before a failed flush.
   */
  async confirmCredentials(
    serverId: string,
    id: string,
  ): Promise<McpRemovalReceipt> {
    const receipt = await this.assertRemoved(serverId, id);
    if (receipt.credentials) {
      await this.host.flushReceipt(id);
      return receipt;
    }
    const next = McpRemovalReceiptSchema.parse({
      ...receipt,
      credentials: true,
    });
    await this.host.writeReceipt(next, false);
    return next;
  }

  async confirmIndex(
    serverId: string,
    id: string,
    state: 'unresolved' | 'complete',
  ): Promise<McpRemovalReceipt> {
    const receipt = await this.assertRemoved(serverId, id);
    if (!receipt.credentials) throw new McpRemovalEvidenceError('stage_order');
    if (receipt.index === state) {
      await this.host.flushReceipt(id);
      return receipt;
    }
    const next = McpRemovalReceiptSchema.parse({ ...receipt, index: state });
    await this.host.writeReceipt(next, false);
    return next;
  }
}
