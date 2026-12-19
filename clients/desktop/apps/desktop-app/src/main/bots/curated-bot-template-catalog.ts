/**
 * CAN-10571 (CAN-10551 slice 4b): the templates New Bot creates from, read
 * from the curated catalog first and the bundled list last.
 *
 * - R11: an entry is used only when its content passes the catalog
 *   validator again and its SHA-256 over the canonical JSON equals its
 *   `contentHash`. The check runs on every read, the cached page included,
 *   so nothing is trusted from an earlier process; a failing entry is
 *   dropped and the rest still serve.
 * - R12: a template resolves only at the content version the person saw:
 *   the verified catalog entry at that version first, then the bundled one
 *   (the dialog still shows the bundled list until CAN-10551 slice 5, and a
 *   later change removes it), else it is refused.
 * - The page is cached per credential identity in
 *   `<data>/curated-bot-templates/pages.json` and refreshed at most every
 *   five minutes, one read at a time. An outage serves the cached page; a
 *   refusal (signed out, 4xx, an invalid page) hides it, leaving the
 *   bundled list. An account switch during the read refuses the template.
 */
import { createHash } from 'node:crypto';
import {
  validateBotTemplateContent,
  type CuratedBotTemplateSummary,
} from '@canopy/protocol/bots/bot-template-catalog';
import {
  BotTemplateKeySchema,
  botTemplateSnapshot,
  resolveBotTemplate,
  type BotTemplateProvenance,
  type BotTemplateRoutine,
} from '@canopy/protocol/bots/bot-templates';
import type { CanopyCloudCredentialContext } from '../canopy-cloud/client';
import {
  catalogOutage,
  curatedCatalogCredentialIdentity,
  CuratedCatalogPageCache,
} from '../canopy-cloud/curated-catalog-cache';

export const CURATED_BOT_TEMPLATE_CACHE_TTL_MS = 5 * 60_000;
const QUERY = 'limit=100';

/** What a Bot made from a template records, and the routines it adds. */
export interface ResolvedBotTemplate {
  readonly snapshot: BotTemplateProvenance;
  readonly routines: readonly BotTemplateRoutine[];
}

export type BotTemplateResolver = (ref: {
  readonly id: string;
  readonly version: number;
}) => Promise<ResolvedBotTemplate | undefined>;

/** A page as sent: its entries are checked on every read. */
interface StoredPage {
  version: 1;
  data: unknown[];
  nextCursor: string | null;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStoredPage(value: unknown): value is StoredPage {
  return (
    record(value) &&
    value.version === 1 &&
    Array.isArray(value.data) &&
    value.data.length <= 100 &&
    (value.nextCursor === null || typeof value.nextCursor === 'string')
  );
}

const integer = (value: unknown, min: number, max: number): value is number =>
  Number.isSafeInteger(value) &&
  typeof value === 'number' &&
  value >= min &&
  value <= max;

/** R11: the entry as the catalog validator reads it, or null. */
function verifiedEntry(row: unknown): CuratedBotTemplateSummary | null {
  if (
    !record(row) ||
    !BotTemplateKeySchema.safeParse(row.key).success ||
    typeof row.key !== 'string' ||
    typeof row.contentHash !== 'string' ||
    !integer(row.contentVersion, 1, 1_000_000) ||
    typeof row.popular !== 'boolean' ||
    !integer(row.sortOrder, -1_000_000, 1_000_000) ||
    !integer(row.revision, 1, Number.MAX_SAFE_INTEGER) ||
    typeof row.createdAt !== 'string' ||
    typeof row.updatedAt !== 'string'
  )
    return null;
  const checked = validateBotTemplateContent(row.content);
  if (
    !checked.ok ||
    createHash('sha256').update(checked.json).digest('hex') !== row.contentHash
  )
    return null;
  return {
    key: row.key,
    content: checked.content,
    contentHash: row.contentHash,
    contentVersion: row.contentVersion,
    popular: row.popular,
    sortOrder: row.sortOrder,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function verifiedEntries(page: StoredPage): CuratedBotTemplateSummary[] {
  return page.data.flatMap((row) => verifiedEntry(row) ?? []);
}

/** The bundled template `ref` names, as the resolver answers it. */
export function bundledBotTemplate(ref: {
  readonly id: string;
  readonly version: number;
}): ResolvedBotTemplate | undefined {
  const template = resolveBotTemplate(ref);
  return template === undefined
    ? undefined
    : { snapshot: botTemplateSnapshot(template), routines: template.routines };
}

function catalogTemplate(
  entry: CuratedBotTemplateSummary,
): ResolvedBotTemplate {
  const { name, suggestedTriggers, routines } = entry.content;
  const { linear, github, webhook } = suggestedTriggers;
  return {
    snapshot: {
      id: entry.key,
      version: entry.contentVersion,
      name,
      suggestedTriggers: {
        ...(linear === undefined ? {} : { linear: [...linear] }),
        ...(github === undefined ? {} : { github: [...github] }),
        ...(webhook === undefined ? {} : { webhook: [...webhook] }),
      },
    },
    routines,
  };
}

export interface CuratedBotTemplateCatalogDependencies {
  /** The account to read under; throws when there is none. */
  context: () => Promise<CanopyCloudCredentialContext>;
  /** One catalog page, as the cloud sent it. */
  fetchPage: (context: CanopyCloudCredentialContext) => Promise<unknown>;
  /** Throws when the account is no longer `context`'s. */
  assertCurrent: (context: CanopyCloudCredentialContext) => Promise<void>;
  filePath: () => string;
  now?: () => number;
}

export function createCuratedBotTemplateResolver(
  dependencies: CuratedBotTemplateCatalogDependencies,
): BotTemplateResolver {
  const now = dependencies.now ?? Date.now;
  const cache = new CuratedCatalogPageCache<StoredPage>({
    filePath: dependencies.filePath,
    isResponse: isStoredPage,
    projectResponse: (page): StoredPage => page,
  });
  const reads = new Map<string, Promise<CuratedBotTemplateSummary[]>>();

  async function read(
    context: CanopyCloudCredentialContext,
    cacheKey: string,
  ): Promise<CuratedBotTemplateSummary[]> {
    const cached = (await cache.read()).find((page) => page.query === cacheKey);
    if (
      cached &&
      now() - cached.fetchedAt < CURATED_BOT_TEMPLATE_CACHE_TTL_MS
    ) {
      await dependencies.assertCurrent(context);
      return verifiedEntries(cached.response);
    }
    let page: unknown;
    try {
      page = await dependencies.fetchPage(context);
    } catch (error) {
      await dependencies.assertCurrent(context);
      // A refusal hides the cached page until a read succeeds again.
      return cached && catalogOutage(error)
        ? verifiedEntries(cached.response)
        : [];
    }
    await dependencies.assertCurrent(context);
    if (!isStoredPage(page)) return [];
    await cache
      .write({ query: cacheKey, fetchedAt: now(), response: page })
      .catch(() => undefined);
    return verifiedEntries(page);
  }

  /** The verified entries, or null when the account changed mid-read. */
  async function entries(): Promise<CuratedBotTemplateSummary[] | null> {
    let context: CanopyCloudCredentialContext;
    try {
      context = await dependencies.context();
    } catch {
      return [];
    }
    const cacheKey = `${curatedCatalogCredentialIdentity(context)}:${QUERY}`;
    let pending = reads.get(cacheKey);
    if (!pending) {
      const operation = read(context, cacheKey);
      pending = operation;
      reads.set(cacheKey, operation);
      void operation
        .finally(() => {
          if (reads.get(cacheKey) === operation) reads.delete(cacheKey);
        })
        .catch(() => undefined);
    }
    try {
      const found = await pending;
      // A shared read answers for its own account only.
      await dependencies.assertCurrent(context);
      return found;
    } catch {
      return null;
    }
  }

  return async (ref) => {
    const found = await entries();
    if (found === null) return undefined;
    const entry = found.find(
      (candidate) =>
        candidate.key === ref.id && candidate.contentVersion === ref.version,
    );
    return entry === undefined
      ? bundledBotTemplate(ref)
      : catalogTemplate(entry);
  };
}
