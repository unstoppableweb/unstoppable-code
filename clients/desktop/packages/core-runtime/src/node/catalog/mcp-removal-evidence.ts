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

export interface McpRemovalEvidenceHost {
  createOperation(recoveryId: string): Promise<void>;
  assertPrivateOperation(recoveryId: string): Promise<void>;
  source(serverId: string): Promise<McpRemovalLeaf>;
  evidence(recoveryId: string): Promise<McpRemovalLeaf>;
  readReceipt(recoveryId: string): Promise<string>;
  writeReceipt(receipt: McpRemovalReceipt, exclusive: boolean): Promise<void>;
  flushReceipt(recoveryId: string): Promise<void>;
  moveToEvidence(serverId: string, recoveryId: string): Promise<void>;
  flushCustody(
    serverId: string,
    recoveryId: string,
    sourceExisted: boolean,
  ): Promise<void>;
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

  async validateCustody(
    serverId: string,
    id: string,
  ): Promise<McpRemovalReceipt> {
    return (await this.readCustodyState(serverId, id)).receipt;
  }

  async takeCustody(serverId: string, id: string): Promise<McpRemovalReceipt> {
    const { receipt, evidence } = await this.readCustodyState(serverId, id);
    if (evidence === null && receipt.source !== null) {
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
    await this.host.flushCustody(serverId, id, receipt.source !== null);
    if (receipt.custody) return receipt;
    const next = { ...receipt, custody: true };
    await this.host.writeReceipt(next, false);
    return next;
  }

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
