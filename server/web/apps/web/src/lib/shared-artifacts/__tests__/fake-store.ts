/* eslint-disable @typescript-eslint/no-explicit-any -- a schemaless fake of Prisma's dynamic delegate API */
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

type Row = Record<string, any>;

const ARTIFACT_CHILDREN = [
  'sharedArtifactRevision',
  'sharedArtifactUpload',
  'sharedArtifactRepublishGrant',
  'sharedArtifactReport',
  'sharedArtifactViewer',
  'sharedArtifactLiveSource',
  'sharedArtifactLiveViewerSession',
  'sharedArtifactGrant',
  'sharedArtifactPendingInvite',
] as const;
const MODELS = [
  ...ARTIFACT_CHILDREN,
  'sharedArtifact',
  'sharedArtifactObjectDeletion',
  'user',
  'organization',
  'organizationConfig',
  'organizationUser',
  'organizationTeam',
  'organizationTeamUser',
  'shareEvent',
  'liveShareInviteAttempt',
  'userVerifiedEmail',
] as const;
type Model = (typeof MODELS)[number];
type Tables = Record<Model, Row[]>;

const NULLABLE: Partial<Record<Model, string>> = {
  sharedArtifact:
    'publishedAt unpublishedAt publishedByUserId takenDownAt takedownReason takedownNote takenDownByUserId takedownAuthority ownerUserId ownerOrganizationTeamId ownerOrganizationId governingOrganizationId',
  sharedArtifactUpload:
    'objectKey encryptedDataKey encryptionKeyVersion uploadedAt committedAt artifactId republishGrantId posterForUploadId sitePageCount',
  sharedArtifactRevision:
    'authorUserId republishGrantId automationLabel posterObjectKey posterEncryptedDataKey posterEncryptionKeyVersion posterHash posterByteLength posterMediaType pageCount',
  sharedArtifactRepublishGrant: 'lastUsedAt revokedAt revokedByUserId',
  sharedArtifactReport: 'reporterUserId detail',
  sharedArtifactLiveSource:
    'connectionId connectedAt presenceSeenAt lastConnectedAt publicLinkOffForInactivityAt',
  sharedArtifactLiveViewerSession:
    'viewerUserId redeemedAt lastCheckedAt endedAt',
  sharedArtifactGrant: 'invitedByUserId acceptedAt lastNotifiedAt',
  sharedArtifactPendingInvite: 'invitedByUserId lastNotifiedAt',
  liveShareInviteAttempt: 'subjectId',
};
const DEFAULTS: Partial<Record<Model, Row>> = {
  sharedArtifact: { isPublic: false, viewCount: 0, uniqueViewCount: 0 },
  sharedArtifactUpload: { status: 'OPEN' },
  sharedArtifactReport: { status: 'OPEN' },
  liveShareInviteAttempt: { surface: 'LIVE_SHARE' },
};

function emptyTables(): Tables {
  const tables: any = {};
  for (const model of MODELS) tables[model] = [];
  return tables;
}

export class FakeStore {
  t = emptyTables();
  private nextId = 1000;
  failViewWrites = false;

  reset(): void {
    this.t = emptyTables();
    this.failViewWrites = false;
  }

  id(): number {
    return this.nextId++;
  }

  addUser(input: {
    id: number;
    role?: string;
    status?: string;
    isAnonymous?: boolean;
    name?: string;
    email?: string;
    isServiceAccount?: boolean;
    artifactShareEmailsEnabled?: boolean;
    emailVerified?: boolean;
  }): Row {
    const row = {
      externalId: uuidFor('u', input.id),
      name: `User ${input.id}`,
      email: `user${input.id}@example.com`,
      role: 'DEVELOPER',
      status: 'ACTIVE',
      isAnonymous: false,
      isServiceAccount: false,
      artifactShareEmailsEnabled: true,
      emailVerified: true,
      image: null,
      ...input,
    };
    this.t.user.push(row);
    return row;
  }

  addOrganization(input: {
    id: number;
    personalOwnerUserId?: number;
    allowPublic?: boolean;
    deletedAt?: Date;
  }): Row {
    const { id, allowPublic = false, ...rest } = input;
    const row = {
      id,
      externalId: uuidFor('o', id),
      name: `Org ${id}`,
      createdAt: new Date(0),
      updatedAt: new Date(1000),
      deletedAt: null,
      personalOwnerUserId: null,
      ...rest,
    };
    this.t.organization.push(row);
    this.t.organizationConfig.push({
      organizationId: id,
      allowPublicArtifactSharing: allowPublic,
    });
    return row;
  }

  addVerifiedEmail(userId: number, email: string): void {
    this.t.userVerifiedEmail.push({ id: this.id(), userId, email });
  }

  addMember(organizationId: number, userId: number, role = 'MEMBER'): void {
    this.t.organizationUser.push({ organizationId, userId, role });
  }

  addTeam(input: {
    id: number;
    organizationId: number;
    members: number[];
  }): Row {
    const { id, organizationId, members } = input;
    const row = {
      id,
      externalId: uuidFor('t', id),
      name: `Team ${id}`,
      organizationId,
    };
    this.t.organizationTeam.push(row);
    for (const userId of members)
      this.t.organizationTeamUser.push({ organizationTeamId: id, userId });
    return row;
  }

  private one(model: Model, id: number | null, field = 'id'): Row | null {
    return id === null
      ? null
      : (this.t[model].find((row) => row[field] === id) ?? null);
  }

  private many(model: Model, field: string, id: number): Row[] {
    return this.t[model]
      .filter((row) => row[field] === id)
      .map((row) => ({ ...row }));
  }

  private org(id: number | null): Row | null {
    const org = this.one('organization', id);
    return (
      org && {
        ...org,
        config: this.one('organizationConfig', id, 'organizationId'),
      }
    );
  }

  private team(id: number | null): Row | null {
    const team = this.one('organizationTeam', id);
    return team && { ...team, organization: this.org(team.organizationId) };
  }

  hydrate(model: Model, row: Row): Row {
    const artifact = () => this.one('sharedArtifact', row.artifactId);
    switch (model) {
      case 'user':
        return {
          ...row,
          organizationUsers: this.many(
            'organizationUser',
            'userId',
            row.id,
          ).map((m) => ({ ...m, organization: this.org(m.organizationId) })),
          organizationTeamUsers: this.many(
            'organizationTeamUser',
            'userId',
            row.id,
          ).map((m) => ({
            ...m,
            organizationTeam: this.team(m.organizationTeamId),
          })),
          verifiedEmails: this.many('userVerifiedEmail', 'userId', row.id),
        };
      case 'organization':
        return {
          ...(this.org(row.id) ?? row),
          _count: {
            users: this.many('organizationUser', 'organizationId', row.id)
              .length,
          },
        };
      case 'organizationUser':
        return { ...row, organization: this.org(row.organizationId) };
      case 'organizationTeam':
        return this.team(row.id) ?? row;
      case 'sharedArtifact': {
        const revisions = this.many(
          'sharedArtifactRevision',
          'artifactId',
          row.id,
        ).sort((a, b) => b.revisionNumber - a.revisionNumber);
        return {
          ...row,
          createdByUser: this.one('user', row.createdByUserId),
          ownerUser: this.one('user', row.ownerUserId),
          ownerOrganizationTeam: this.team(row.ownerOrganizationTeamId),
          ownerOrganization: this.org(row.ownerOrganizationId),
          governingOrganization: this.org(row.governingOrganizationId),
          revisions: revisions
            .slice(0, 1)
            .map((r) => this.hydrate('sharedArtifactRevision', r)),
          _count: { revisions: revisions.length },
          liveSource: this.one(
            'sharedArtifactLiveSource',
            row.id,
            'artifactId',
          ),
          peopleGrants: this.many('sharedArtifactGrant', 'artifactId', row.id),
          peopleInvites: this.many(
            'sharedArtifactPendingInvite',
            'artifactId',
            row.id,
          ),
        };
      }
      case 'sharedArtifactGrant':
      case 'sharedArtifactPendingInvite':
        return {
          ...row,
          invitedByUser: this.one('user', row.invitedByUserId),
          artifact: artifact(),
        };
      case 'sharedArtifactLiveSource':
      case 'sharedArtifactLiveViewerSession':
        return { ...row, artifact: artifact() };
      case 'sharedArtifactRevision':
        return {
          ...row,
          authorUser: this.one('user', row.authorUserId),
          republishGrant: this.one(
            'sharedArtifactRepublishGrant',
            row.republishGrantId,
          ),
        };
      case 'sharedArtifactRepublishGrant':
        return {
          ...row,
          grantedByUser: this.hydrate(
            'user',
            this.one('user', row.grantedByUserId) ?? {},
          ),
          artifact: artifact(),
        };
      default:
        return { ...row };
    }
  }

  private select(model: Model, where: Row = {}): Row[] {
    return this.t[model].filter((row) =>
      matchObject(this.hydrate(model, row), where),
    );
  }

  private enqueue(objectKey: string | null): void {
    const queue = this.t.sharedArtifactObjectDeletion;
    if (objectKey !== null && !queue.some((d) => d.objectKey === objectKey))
      queue.push({ id: this.id(), objectKey, status: 'PENDING' });
  }

  private deleteRows(model: Model, rows: Row[]): void {
    const gone = new Set(rows);
    this.t[model] = this.t[model].filter((row) => !gone.has(row));
    for (const row of rows) {
      const cascade = (child: Model, field: string) =>
        this.deleteRows(
          child,
          this.t[child].filter((c) => c[field] === row.id),
        );
      if (model === 'sharedArtifactRevision') {
        this.enqueue(row.objectKey);
        this.enqueue(row.posterObjectKey ?? null);
      }
      if (model === 'sharedArtifactUpload') {
        if (row.status !== 'COMMITTED') this.enqueue(row.objectKey);
        cascade('sharedArtifactUpload', 'posterForUploadId');
      }
      if (model === 'sharedArtifact')
        for (const child of ARTIFACT_CHILDREN) cascade(child, 'artifactId');
      if (model === 'sharedArtifactRepublishGrant')
        for (const user of [
          ...this.t.sharedArtifactRevision,
          ...this.t.sharedArtifactUpload,
        ])
          if (user.republishGrantId === row.id) user.republishGrantId = null;
    }
  }

  delegate(model: Model): Row {
    const shown = (row: Row | undefined) =>
      row ? this.hydrate(model, row) : null;
    const update = (row: Row, data: Row) => {
      applyData(row, data);
      return shown(row);
    };
    return {
      findUnique: async ({ where }: Row) => shown(this.findRaw(model, where)),
      findFirst: async (args: Row = {}) =>
        this.findMany(model, { ...args, take: 1 })[0] ?? null,
      findMany: async (args: Row = {}) => this.findMany(model, args),
      count: async ({ where }: Row = {}) => this.select(model, where).length,
      create: async ({ data }: Row) => shown(this.create(model, data)),
      createMany: async ({ data }: Row) => {
        for (const row of data) this.create(model, row);
        return { count: data.length };
      },
      update: async ({ where, data }: Row) => {
        const row = this.findRaw(model, where);
        if (!row) throw new Error(`${model}.update: no row`);
        return update(row, data);
      },
      upsert: async (args: Row) => {
        const row = this.findRaw(model, args.where);
        return row
          ? update(row, args.update)
          : shown(this.create(model, args.create));
      },
      updateMany: async ({ where, data }: Row) => {
        const rows = this.select(model, where);
        for (const row of rows) applyData(row, data);
        return { count: rows.length };
      },
      deleteMany: async ({ where }: Row = {}) => {
        const rows = this.select(model, where);
        this.deleteRows(model, rows);
        return { count: rows.length };
      },
      aggregate: async ({ where, _sum = {} }: Row) => {
        const rows = this.select(model, where);
        const sum = (field: string) =>
          rows.length === 0
            ? null
            : rows.reduce((total, row) => total + Number(row[field]), 0);
        return {
          _sum: Object.fromEntries(
            Object.keys(_sum).map((field) => [field, sum(field)]),
          ),
        };
      },
    };
  }

  private findRaw(model: Model, where: Row): Row | undefined {
    const fields: Row = {};
    for (const [key, value] of Object.entries(where))
      if (key.includes('_')) Object.assign(fields, value);
      else fields[key] = value;
    return this.t[model].find((row) => matchObject(row, fields));
  }

  private findMany(
    model: Model,
    { where, orderBy = [], distinct, take }: Row,
  ): Row[] {
    const orders: [string, string][] = [orderBy]
      .flat()
      .flatMap((order: Row) => Object.entries(order).slice(0, 1));
    let rows = this.select(model, where).sort((a, b) => {
      for (const [field, direction] of orders) {
        const order = compare(a[field], b[field]);
        if (order !== 0) return direction === 'asc' ? order : -order;
      }
      return 0;
    });
    if (distinct) {
      const key = (row: Row) => distinct.map((f: string) => row[f]).join('|');
      const keys = rows.map(key);
      rows = rows.filter((row, index) => keys.indexOf(key(row)) === index);
    }
    return rows.slice(0, take).map((row) => this.hydrate(model, row));
  }

  private create(model: Model, data: Row): Row {
    const now = new Date();
    const { revisions, ...rest } = data;
    const row: Row = {
      ...Object.fromEntries(
        (NULLABLE[model]?.split(' ') ?? []).map((field) => [field, null]),
      ),
      ...DEFAULTS[model],
      ...(model === 'sharedArtifact' && { lastChangedAt: now }),
      id: this.id(),
      externalId: randomUUID(),
      createdAt: now,
      updatedAt: now,
      ...rest,
    };
    this.t[model].push(row);
    if (model === 'sharedArtifact' && revisions?.create)
      this.create('sharedArtifactRevision', {
        ...revisions.create,
        artifactId: row.id,
      });
    return row;
  }

  async queryRaw(text: string, [id]: unknown[]): Promise<Row[]> {
    if (!text.includes('SUM(bytes_used)')) return [];
    const rows = this.t.sharedArtifact.filter((a) =>
      text.includes('governing_organization_id')
        ? a.governingOrganizationId === id
        : a.ownerType === 'USER' && a.ownerUserId === id,
    );
    const sum = (total: bigint, a: Row) => total + BigInt(a.bytesUsed);
    return [{ used: rows.length === 0 ? null : rows.reduce(sum, BigInt(0)) }];
  }

  async executeRaw(text: string, values: unknown[]): Promise<number> {
    const [first, second] = values;
    if (
      this.failViewWrites &&
      /shared_artifact_viewers|UPDATE shared_artifacts/.test(text)
    )
      throw new Error('view write failed');
    if (text.includes('INSERT INTO shared_artifact_viewers')) {
      const viewer = { artifactId: first, viewerKey: second };
      const viewers = this.t.sharedArtifactViewer;
      if (viewers.some((row) => matchObject(row, viewer))) return 0;
      viewers.push(viewer);
      return 1;
    }
    if (text.includes('UPDATE shared_artifacts')) {
      const row = this.t.sharedArtifact.find((a) => a.id === second);
      if (!row) return 0;
      row.viewCount += 1;
      row.uniqueViewCount += Number(first);
      return 1;
    }
    if (text.includes('UPDATE "shared_artifact_grants"')) {
      const rows = this.t.sharedArtifactGrant.filter(
        (g) =>
          g.artifactId === first &&
          g.recipientUserId === second &&
          g.acceptedAt === null,
      );
      for (const row of rows) row.acceptedAt = new Date();
      return rows.length;
    }
    if (text.includes('INSERT INTO shared_artifact_object_deletions')) {
      this.enqueue(String(first));
      return 1;
    }
    return 0;
  }

  client(): any {
    const client: Row = {
      $queryRaw: (first: any, ...rest: unknown[]) =>
        this.queryRaw(...rawParts(first, rest)),
      $executeRaw: (first: any, ...rest: unknown[]) =>
        this.executeRaw(...rawParts(first, rest)),
      $transaction: async (run: (tx: Row) => Promise<unknown>) => {
        const snapshot = structuredClone(this.t);
        try {
          return await run(client);
        } catch (error) {
          this.t = snapshot;
          throw error;
        }
      },
    };
    for (const model of MODELS) client[model] = this.delegate(model);
    return client;
  }
}

function rawParts(
  first: any,
  rest: unknown[],
): [text: string, values: unknown[]] {
  return Array.isArray(first)
    ? [first.join('?'), rest]
    : [first.strings.join('?'), first.values];
}

export function uuidFor(prefix: 'u' | 'o' | 't', id: number): string {
  const digit = { u: '1', o: '2', t: '3' }[prefix];
  return `${digit}0000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
}

function same(left: unknown, right: unknown): boolean {
  if (left instanceof Date && right instanceof Date)
    return left.getTime() === right.getTime();
  return typeof left === 'bigint' || typeof right === 'bigint'
    ? String(left) === String(right)
    : left === right;
}

function compare(left: any, right: any): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

const listed = (actual: any, list: unknown[]) =>
  list.some((value) => same(actual, value));
const OPERATORS: Record<string, (actual: any, expected: any) => boolean> = {
  in: listed,
  notIn: (actual, list) => !listed(actual, list),
  not: (actual, value) => actual !== null && !same(actual, value),
  equals: same,
  lt: (actual, value) => actual !== null && compare(actual, value) < 0,
  lte: (actual, value) => actual !== null && compare(actual, value) <= 0,
  gt: (actual, value) => actual !== null && compare(actual, value) > 0,
  gte: (actual, value) => actual !== null && compare(actual, value) >= 0,
};

function matchValue(actual: any, expected: any): boolean {
  if (expected === null) return actual === null || actual === undefined;
  if (expected instanceof Date || typeof expected !== 'object')
    return same(actual, expected);
  if (Array.isArray(actual)) {
    const { none, some, every } = expected;
    if (none) return !actual.some((item) => matchObject(item, none));
    if (some) return actual.some((item) => matchObject(item, some));
    if (every) return actual.every((item) => matchObject(item, every));
  }
  const checks = Object.entries(expected).flatMap(([name, value]) => {
    const operator = OPERATORS[name];
    return operator ? [operator(actual, value)] : [];
  });
  if (checks.length > 0) return checks.every(Boolean);
  if (actual === null || actual === undefined) return false;
  return matchObject(actual, expected);
}

export function matchObject(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (expected === undefined) return true;
    const matches = (part: Row) => matchObject(row, part);
    if (key === 'AND') return expected.every(matches);
    if (key === 'OR') return expected.some(matches);
    if (key === 'NOT') return ![expected].flat().some(matches);
    return matchValue(row[key], expected);
  });
}

function applyData(row: Row, data: Row): void {
  for (const [key, value] of Object.entries(data)) {
    if (value !== null && typeof value === 'object' && 'increment' in value)
      row[key] += value.increment;
    else row[key] = value;
  }
  row.updatedAt = new Date();
}

export class FakeBucket {
  objects = new Map<string, Buffer>();
  saves = 0;
  reads = 0;
  file(key: string) {
    return {
      save: async (data: Buffer, options: Row) => {
        if (
          options?.preconditionOpts?.ifGenerationMatch === 0 &&
          this.objects.has(key)
        )
          throw Object.assign(new Error('precondition'), { code: 412 });
        this.saves += 1;
        this.objects.set(key, Buffer.from(data));
      },
      createReadStream: () => {
        this.reads += 1;
        const data = this.objects.get(key);
        const missing = Object.assign(new Error('No such object'), {
          code: 404,
        });
        return data
          ? Readable.from([data])
          : new Readable({
              read() {
                this.destroy(missing);
              },
            });
      },
      delete: async () => {
        this.objects.delete(key);
      },
    };
  }
}

export const fakeStore = new FakeStore();
export const fakeBucket = new FakeBucket();
export const fakePrisma = fakeStore.client();
