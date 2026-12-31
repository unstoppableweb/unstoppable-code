/* eslint-disable @typescript-eslint/no-explicit-any -- a schemaless fake of Prisma's dynamic delegate API */
import { randomUUID } from 'node:crypto';

type Row = Record<string, any>;

interface Tables {
  user: Row[];
  organization: Row[];
  organizationConfig: Row[];
  organizationUser: Row[];
  organizationTeam: Row[];
  organizationTeamUser: Row[];
  sharedArtifact: Row[];
  sharedArtifactRevision: Row[];
  sharedArtifactUpload: Row[];
  sharedArtifactRepublishGrant: Row[];
  sharedArtifactReport: Row[];
  sharedArtifactViewer: Row[];
  shareEvent: Row[];
  sharedArtifactObjectDeletion: Row[];
  sharedArtifactLiveSource: Row[];
  sharedArtifactLiveViewerSession: Row[];
  sharedArtifactGrant: Row[];
  sharedArtifactPendingInvite: Row[];
  liveShareInviteAttempt: Row[];
  userVerifiedEmail: Row[];
}

function emptyTables(): Tables {
  return {
    user: [],
    organization: [],
    organizationConfig: [],
    organizationUser: [],
    organizationTeam: [],
    organizationTeamUser: [],
    sharedArtifact: [],
    sharedArtifactRevision: [],
    sharedArtifactUpload: [],
    sharedArtifactRepublishGrant: [],
    sharedArtifactReport: [],
    sharedArtifactViewer: [],
    shareEvent: [],
    sharedArtifactObjectDeletion: [],
    sharedArtifactLiveSource: [],
    sharedArtifactLiveViewerSession: [],
    sharedArtifactGrant: [],
    sharedArtifactPendingInvite: [],
    liveShareInviteAttempt: [],
    userVerifiedEmail: [],
  };
}

export class FakeStore {
  t: Tables = emptyTables();
  private nextId = 1000;
  raw: string[] = [];
  failViewWrites = false;

  reset(): void {
    this.t = emptyTables();
    this.raw = [];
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
      id: input.id,
      externalId: uuidFor('u', input.id),
      name: input.name ?? `User ${input.id}`,
      email: input.email ?? `user${input.id}@example.com`,
      role: input.role ?? 'DEVELOPER',
      status: input.status ?? 'ACTIVE',
      isAnonymous: input.isAnonymous ?? false,
      isServiceAccount: input.isServiceAccount ?? false,
      artifactShareEmailsEnabled: input.artifactShareEmailsEnabled ?? true,
      emailVerified: input.emailVerified ?? true,
      image: null,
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
    const row = {
      id: input.id,
      externalId: uuidFor('o', input.id),
      name: `Org ${input.id}`,
      createdAt: new Date(0),
      updatedAt: new Date(1000),
      automaticPersonalProjectConversionExcluded: false,
      deletedAt: input.deletedAt ?? null,
      personalOwnerUserId: input.personalOwnerUserId ?? null,
    };
    this.t.organization.push(row);
    this.t.organizationConfig.push({
      organizationId: input.id,
      allowPublicArtifactSharing: input.allowPublic ?? false,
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
    const row = {
      id: input.id,
      externalId: uuidFor('t', input.id),
      name: `Team ${input.id}`,
      organizationId: input.organizationId,
    };
    this.t.organizationTeam.push(row);
    for (const userId of input.members)
      this.t.organizationTeamUser.push({
        organizationTeamId: input.id,
        userId,
      });
    return row;
  }

  private user(id: number | null): Row | null {
    return id === null ? null : (this.t.user.find((u) => u.id === id) ?? null);
  }

  private org(id: number | null): Row | null {
    if (id === null) return null;
    const org = this.t.organization.find((o) => o.id === id);
    if (!org) return null;
    const config =
      this.t.organizationConfig.find((c) => c.organizationId === id) ?? null;
    return { ...org, config: config ? { ...config } : null };
  }

  private team(id: number | null): Row | null {
    if (id === null) return null;
    const team = this.t.organizationTeam.find((x) => x.id === id);
    return team
      ? { ...team, organization: this.org(team.organizationId) }
      : null;
  }

  hydrate(model: keyof Tables, row: Row): Row {
    switch (model) {
      case 'user':
        return {
          ...row,
          organizationUsers: this.t.organizationUser
            .filter((m) => m.userId === row.id)
            .map((m) => ({ ...m, organization: this.org(m.organizationId) })),
          organizationTeamUsers: this.t.organizationTeamUser
            .filter((m) => m.userId === row.id)
            .map((m) => ({
              ...m,
              organizationTeam: this.team(m.organizationTeamId),
            })),
          verifiedEmails: this.t.userVerifiedEmail
            .filter((v) => v.userId === row.id)
            .map((v) => ({ ...v })),
        };
      case 'organization':
        return {
          ...(this.org(row.id) ?? row),
          _count: {
            users: this.t.organizationUser.filter(
              (m) => m.organizationId === row.id,
            ).length,
          },
        };
      case 'organizationUser':
        return { ...row, organization: this.org(row.organizationId) };
      case 'organizationTeam':
        return this.team(row.id) ?? row;
      case 'sharedArtifact': {
        const revisions = this.t.sharedArtifactRevision
          .filter((r) => r.artifactId === row.id)
          .sort((a, b) => b.revisionNumber - a.revisionNumber);
        return {
          ...row,
          createdByUser: this.user(row.createdByUserId),
          ownerUser: this.user(row.ownerUserId),
          ownerOrganizationTeam: this.team(row.ownerOrganizationTeamId),
          ownerOrganization: this.org(row.ownerOrganizationId),
          governingOrganization: this.org(row.governingOrganizationId),
          revisions: revisions
            .slice(0, 1)
            .map((r) => this.hydrate('sharedArtifactRevision', r)),
          _count: { revisions: revisions.length },
          liveSource:
            this.t.sharedArtifactLiveSource.find(
              (l) => l.artifactId === row.id,
            ) ?? null,
          peopleGrants: this.t.sharedArtifactGrant
            .filter((g) => g.artifactId === row.id)
            .map((g) => ({ ...g })),
          peopleInvites: this.t.sharedArtifactPendingInvite
            .filter((i) => i.artifactId === row.id)
            .map((i) => ({ ...i })),
        };
      }
      case 'sharedArtifactGrant':
      case 'sharedArtifactPendingInvite':
        return {
          ...row,
          invitedByUser: this.user(row.invitedByUserId),
          artifact:
            this.t.sharedArtifact.find((a) => a.id === row.artifactId) ?? null,
        };
      case 'sharedArtifactLiveSource':
      case 'sharedArtifactLiveViewerSession':
        return {
          ...row,
          artifact:
            this.t.sharedArtifact.find((a) => a.id === row.artifactId) ?? null,
        };
      case 'sharedArtifactRevision':
        return {
          ...row,
          authorUser: this.user(row.authorUserId),
          republishGrant:
            row.republishGrantId === null
              ? null
              : (this.t.sharedArtifactRepublishGrant.find(
                  (g) => g.id === row.republishGrantId,
                ) ?? null),
        };
      case 'sharedArtifactRepublishGrant':
        return {
          ...row,
          grantedByUser: this.hydrate(
            'user',
            this.user(row.grantedByUserId) ?? {},
          ),
          artifact:
            this.t.sharedArtifact.find((a) => a.id === row.artifactId) ?? null,
        };
      default:
        return { ...row };
    }
  }

  private matches(
    model: keyof Tables,
    row: Row,
    where: Row | undefined,
  ): boolean {
    if (!where) return true;
    const hydrated = this.hydrate(model, row);
    return matchObject(hydrated, where);
  }

  private enqueue(key: string | null): void {
    if (key === null) return;
    if (!this.t.sharedArtifactObjectDeletion.some((d) => d.objectKey === key))
      this.t.sharedArtifactObjectDeletion.push({
        id: this.id(),
        objectKey: key,
        status: 'PENDING',
      });
  }

  private deleteRows(model: keyof Tables, rows: Row[]): void {
    const set = new Set(rows);
    this.t[model] = this.t[model].filter((r) => !set.has(r));
    for (const row of rows) {
      if (model === 'sharedArtifactRevision') {
        this.enqueue(row.objectKey);
        this.enqueue(row.posterObjectKey ?? null);
      }
      if (model === 'sharedArtifactUpload' && row.status !== 'COMMITTED')
        this.enqueue(row.objectKey);
      if (model === 'sharedArtifactUpload')
        this.deleteRows(
          'sharedArtifactUpload',
          this.t.sharedArtifactUpload.filter(
            (u) => u.posterForUploadId === row.id,
          ),
        );
      if (model === 'sharedArtifact') {
        for (const child of [
          'sharedArtifactRevision',
          'sharedArtifactUpload',
          'sharedArtifactRepublishGrant',
          'sharedArtifactReport',
          'sharedArtifactViewer',
          'sharedArtifactLiveSource',
          'sharedArtifactLiveViewerSession',
          'sharedArtifactGrant',
          'sharedArtifactPendingInvite',
        ] as const)
          this.deleteRows(
            child,
            this.t[child].filter((c) => c.artifactId === row.id),
          );
      }
      if (model === 'sharedArtifactRepublishGrant') {
        for (const r of this.t.sharedArtifactRevision)
          if (r.republishGrantId === row.id) r.republishGrantId = null;
        for (const u of this.t.sharedArtifactUpload)
          if (u.republishGrantId === row.id) u.republishGrantId = null;
      }
    }
  }

  delegate(model: keyof Tables): Row {
    return {
      findUnique: async (args: Row) => this.findUnique(model, args.where),
      findFirst: async (args: Row = {}) =>
        this.findMany(model, { ...args, take: 1 })[0] ?? null,
      findMany: async (args: Row = {}) => this.findMany(model, args),
      count: async (args: Row = {}) =>
        this.t[model].filter((r) => this.matches(model, r, args.where)).length,
      create: async (args: Row) =>
        this.hydrate(model, this.create(model, args.data)),
      createMany: async (args: Row) => {
        for (const data of args.data) this.create(model, data);
        return { count: args.data.length };
      },
      update: async (args: Row) => {
        const row = this.findRaw(model, args.where);
        if (!row) throw new Error(`${model}.update: no row`);
        applyData(row, args.data);
        return this.hydrate(model, row);
      },
      upsert: async (args: Row) => {
        const row = this.findRaw(model, args.where);
        if (!row) return this.hydrate(model, this.create(model, args.create));
        applyData(row, args.update);
        return this.hydrate(model, row);
      },
      updateMany: async (args: Row) => {
        const rows = this.t[model].filter((r) =>
          this.matches(model, r, args.where),
        );
        for (const row of rows) applyData(row, args.data);
        return { count: rows.length };
      },
      deleteMany: async (args: Row = {}) => {
        const rows = this.t[model].filter((r) =>
          this.matches(model, r, args.where),
        );
        this.deleteRows(model, rows);
        return { count: rows.length };
      },
      aggregate: async (args: Row) => {
        const rows = this.t[model].filter((r) =>
          this.matches(model, r, args.where),
        );
        const sum: Row = {};
        for (const field of Object.keys(args._sum ?? {}))
          sum[field] =
            rows.length === 0
              ? null
              : rows.reduce((total, r) => total + Number(r[field]), 0);
        return { _sum: sum };
      },
    };
  }

  private findRaw(model: keyof Tables, where: Row): Row | undefined {
    const liveKey =
      where.hostUserId_deviceId_workspaceKind_workspaceId_taskId_port;
    if (liveKey) return this.t[model].find((r) => matchObject(r, liveKey));
    if (where.artifactId_revisionNumber) {
      const key = where.artifactId_revisionNumber;
      return this.t[model].find(
        (r) =>
          r.artifactId === key.artifactId &&
          r.revisionNumber === key.revisionNumber,
      );
    }
    return this.t[model].find((r) => matchObject(r, where));
  }

  private findUnique(model: keyof Tables, where: Row): Row | null {
    const row = this.findRaw(model, where);
    return row ? this.hydrate(model, row) : null;
  }

  private findMany(model: keyof Tables, args: Row): Row[] {
    let rows = this.t[model].filter((r) => this.matches(model, r, args.where));
    const orders: Row[] =
      args.orderBy === undefined
        ? []
        : Array.isArray(args.orderBy)
          ? args.orderBy
          : [args.orderBy];
    rows = [...rows].sort((a, b) => {
      for (const order of orders) {
        const [field, direction] = Object.entries(order)[0] as [
          string,
          'asc' | 'desc',
        ];
        const left = a[field] instanceof Date ? a[field].getTime() : a[field];
        const right = b[field] instanceof Date ? b[field].getTime() : b[field];
        if (left < right) return direction === 'asc' ? -1 : 1;
        if (left > right) return direction === 'asc' ? 1 : -1;
      }
      return 0;
    });
    if (args.distinct) {
      const seen = new Set();
      rows = rows.filter((r) => {
        const key = args.distinct.map((f: string) => r[f]).join('|');
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
    if (args.take !== undefined) rows = rows.slice(0, args.take);
    return rows.map((r) => this.hydrate(model, r));
  }

  private create(model: keyof Tables, data: Row): Row {
    const now = new Date();
    const { revisions, ...rest } = data;
    const defaultsByModel: Partial<Record<keyof Tables, Row>> = {
      sharedArtifact: {
        isPublic: false,
        publishedAt: null,
        unpublishedAt: null,
        publishedByUserId: null,
        takenDownAt: null,
        takedownReason: null,
        takedownNote: null,
        takenDownByUserId: null,
        takedownAuthority: null,
        viewCount: 0,
        uniqueViewCount: 0,
        ownerUserId: null,
        ownerOrganizationTeamId: null,
        ownerOrganizationId: null,
        governingOrganizationId: null,
        lastChangedAt: now,
      },
      sharedArtifactUpload: {
        status: 'OPEN',
        objectKey: null,
        encryptedDataKey: null,
        encryptionKeyVersion: null,
        uploadedAt: null,
        committedAt: null,
        artifactId: null,
        republishGrantId: null,
        posterForUploadId: null,
        sitePageCount: null,
      },
      sharedArtifactRevision: {
        authorUserId: null,
        republishGrantId: null,
        automationLabel: null,
        posterObjectKey: null,
        posterEncryptedDataKey: null,
        posterEncryptionKeyVersion: null,
        posterHash: null,
        posterByteLength: null,
        posterMediaType: null,
        pageCount: null,
      },
      sharedArtifactRepublishGrant: {
        lastUsedAt: null,
        revokedAt: null,
        revokedByUserId: null,
      },
      sharedArtifactReport: {
        reporterUserId: null,
        detail: null,
        status: 'OPEN',
      },
      sharedArtifactLiveSource: {
        connectionId: null,
        connectedAt: null,
        presenceSeenAt: null,
        lastConnectedAt: null,
        publicLinkOffForInactivityAt: null,
      },
      sharedArtifactLiveViewerSession: {
        viewerUserId: null,
        redeemedAt: null,
        lastCheckedAt: null,
        endedAt: null,
      },
      sharedArtifactGrant: {
        invitedByUserId: null,
        acceptedAt: null,
        lastNotifiedAt: null,
      },
      sharedArtifactPendingInvite: {
        invitedByUserId: null,
        lastNotifiedAt: null,
      },
      liveShareInviteAttempt: { surface: 'LIVE_SHARE', subjectId: null },
    };
    const defaults = defaultsByModel[model] ?? {};
    const row: Row = {
      ...defaults,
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

  async queryRaw(text: string, values: unknown[]): Promise<Row[]> {
    this.raw.push(text);
    if (text.includes('SUM(bytes_used)')) {
      const id = values[0];
      const rows = text.includes('governing_organization_id')
        ? this.t.sharedArtifact.filter((a) => a.governingOrganizationId === id)
        : this.t.sharedArtifact.filter(
            (a) => a.ownerType === 'USER' && a.ownerUserId === id,
          );
      return [
        {
          used:
            rows.length === 0
              ? null
              : rows.reduce((s, a) => s + BigInt(a.bytesUsed), BigInt(0)),
        },
      ];
    }
    return [];
  }

  async executeRaw(text: string, values: unknown[]): Promise<number> {
    this.raw.push(text);
    if (
      text.includes('shared_artifact_viewers') ||
      text.includes('UPDATE shared_artifacts')
    ) {
      if (this.failViewWrites) throw new Error('view write failed');
    }
    if (text.includes('INSERT INTO shared_artifact_viewers')) {
      const [artifactId, viewerKey] = values;
      if (
        this.t.sharedArtifactViewer.some(
          (v) => v.artifactId === artifactId && v.viewerKey === viewerKey,
        )
      )
        return 0;
      this.t.sharedArtifactViewer.push({ artifactId, viewerKey });
      return 1;
    }
    if (text.includes('UPDATE shared_artifacts')) {
      const [increment, id] = values;
      const row = this.t.sharedArtifact.find((a) => a.id === id);
      if (row) {
        row.viewCount += 1;
        row.uniqueViewCount += Number(increment);
      }
      return row ? 1 : 0;
    }
    if (text.includes('UPDATE "shared_artifact_grants"')) {
      const [artifactId, recipientUserId] = values;
      const rows = this.t.sharedArtifactGrant.filter(
        (g) =>
          g.artifactId === artifactId &&
          g.recipientUserId === recipientUserId &&
          g.acceptedAt === null,
      );
      for (const row of rows) row.acceptedAt = new Date();
      return rows.length;
    }
    if (text.includes('INSERT INTO shared_artifact_object_deletions')) {
      this.enqueue(String(values[0]));
      return 1;
    }
    return 0;
  }

  client(): any {
    const client: Row = {};
    for (const model of Object.keys(emptyTables()) as (keyof Tables)[])
      client[model] = this.delegate(model);
    client.$queryRaw = (first: any, ...rest: unknown[]) => {
      const { text, values } = rawParts(first, rest);
      return this.queryRaw(text, values);
    };
    client.$executeRaw = (first: any, ...rest: unknown[]) => {
      const { text, values } = rawParts(first, rest);
      return this.executeRaw(text, values);
    };
    client.$transaction = async (run: (tx: Row) => Promise<unknown>) => {
      const snapshot = structuredClone(this.t);
      try {
        return await run(client);
      } catch (error) {
        this.t = snapshot;
        throw error;
      }
    };
    return client;
  }
}

function rawParts(
  first: any,
  rest: unknown[],
): { text: string; values: unknown[] } {
  if (Array.isArray(first) && 'raw' in first)
    return { text: first.join('?'), values: rest };
  if (first && Array.isArray(first.strings))
    return { text: first.strings.join('?'), values: first.values };
  return { text: String(first), values: rest };
}

export function uuidFor(prefix: 'u' | 'o' | 't', id: number): string {
  const digit = { u: '1', o: '2', t: '3' }[prefix];
  return `${digit}0000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
}

function isOperatorObject(value: Row): boolean {
  return Object.keys(value).some((k) =>
    ['in', 'notIn', 'not', 'lt', 'lte', 'gt', 'gte', 'equals'].includes(k),
  );
}

function same(left: unknown, right: unknown): boolean {
  if (left instanceof Date && right instanceof Date)
    return left.getTime() === right.getTime();
  if (typeof left === 'bigint' || typeof right === 'bigint')
    return String(left) === String(right);
  return left === right;
}

function compare(left: any, right: any): number {
  const l = left instanceof Date ? left.getTime() : left;
  const r = right instanceof Date ? right.getTime() : right;
  return l < r ? -1 : l > r ? 1 : 0;
}

function matchValue(actual: any, expected: any): boolean {
  if (expected === null) return actual === null || actual === undefined;
  if (expected instanceof Date || typeof expected !== 'object')
    return same(actual, expected);
  if (Array.isArray(actual)) {
    if ('none' in expected)
      return !actual.some((item) => matchObject(item, expected.none));
    if ('some' in expected)
      return actual.some((item) => matchObject(item, expected.some));
    if ('every' in expected)
      return actual.every((item) => matchObject(item, expected.every));
  }
  if (isOperatorObject(expected)) {
    if ('in' in expected && !expected.in.some((v: unknown) => same(actual, v)))
      return false;
    if (
      'notIn' in expected &&
      expected.notIn.some((v: unknown) => same(actual, v))
    )
      return false;
    if ('not' in expected) {
      if (
        expected.not === null
          ? actual === null
          : actual === null || same(actual, expected.not)
      )
        return false;
    }
    if ('equals' in expected && !same(actual, expected.equals)) return false;
    if (
      'lt' in expected &&
      !(actual !== null && compare(actual, expected.lt) < 0)
    )
      return false;
    if (
      'lte' in expected &&
      !(actual !== null && compare(actual, expected.lte) <= 0)
    )
      return false;
    if (
      'gt' in expected &&
      !(actual !== null && compare(actual, expected.gt) > 0)
    )
      return false;
    if (
      'gte' in expected &&
      !(actual !== null && compare(actual, expected.gte) >= 0)
    )
      return false;
    return true;
  }
  if (actual === null || actual === undefined) return false;
  return matchObject(actual, expected);
}

export function matchObject(row: Row, where: Row): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (expected === undefined) continue;
    if (key === 'AND') {
      if (!(expected as Row[]).every((w) => matchObject(row, w))) return false;
    } else if (key === 'OR') {
      if (!(expected as Row[]).some((w) => matchObject(row, w))) return false;
    } else if (key === 'NOT') {
      const list = Array.isArray(expected) ? expected : [expected];
      if (list.some((w: Row) => matchObject(row, w))) return false;
    } else if (!matchValue(row[key], expected)) {
      return false;
    }
  }
  return true;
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
        // eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded lazily inside the fake
        const { Readable } = require('node:stream');
        const data = this.objects.get(key);
        if (!data) {
          return new Readable({
            read() {
              this.destroy(
                Object.assign(new Error('No such object'), { code: 404 }),
              );
            },
          });
        }
        return Readable.from([data]);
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
