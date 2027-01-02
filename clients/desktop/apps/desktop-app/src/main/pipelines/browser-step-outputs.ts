import { z } from 'zod';
import { emptyBrowserActionsOutputs } from '@canopy/execution-engine/pipelines/host-browser-actions';

const OUTPUT_MAX = 20_000;
const ADDRESS_MAX = 4_000;
export const TITLE_MAX = 500;
const REMOVED_QUERY = '?removed-query';

const ReadContentSchema = z.looseObject({
  text: z.string().optional(),
  textTruncated: z.boolean().optional(),
  attributes: z.record(z.string(), z.string()).optional(),
  attributesTruncated: z.array(z.string()).optional(),
});

type BrowserStepReadContent = z.infer<typeof ReadContentSchema>;

const ReadItemsSchema = z.array(
  ReadContentSchema.extend({
    text: z.string(),
    fields: z.record(z.string(), ReadContentSchema).optional(),
    baseUrl: z.string().optional(),
    baseQueryRemoved: z.boolean().optional(),
  }),
);

type BrowserStepReadItems = z.infer<typeof ReadItemsSchema>;

export function browserStepReadItems(value: unknown): BrowserStepReadItems {
  return ReadItemsSchema.parse(value ?? []);
}

export interface BrowserStepReport {
  readonly action: number;
  readonly type: string;
  readonly status: 'done' | 'failed' | 'unknown';
  readonly detail?: Record<string, unknown>;
}

export interface BrowserStepReadBack {
  readonly url: string;
  readonly queryRemoved: boolean;
  readonly title: string;
  readonly offset: number;
  readonly total: number;
  readonly items: BrowserStepReadItems;
}

export function shorten(value: string, max: number): string {
  return value.length <= max ? value : `${cut(value, max)}…`;
}

function cut(value: string, max: number): string {
  return value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
}

function wholeOrEmpty(address: string): string {
  return address.length <= OUTPUT_MAX ? address : '';
}

function shortenContent<Content extends BrowserStepReadContent>(
  content: Content,
  max: number,
): Content {
  const { text, attributes } = content;
  const long = Object.entries(attributes ?? {})
    .filter(([, value]) => value.length > max)
    .map(([name]) => name);
  return {
    ...content,
    ...(text !== undefined && text.length > max
      ? { text: cut(text, max), textTruncated: true }
      : {}),
    ...(attributes !== undefined && long.length > 0
      ? {
          attributes: Object.fromEntries(
            Object.entries(attributes).map(([name, value]) => [
              name,
              cut(value, max),
            ]),
          ),
          attributesTruncated: [
            ...new Set([...(content.attributesTruncated ?? []), ...long]),
          ],
        }
      : {}),
  };
}

function shortenItem(
  item: BrowserStepReadItems[number],
  max: number,
): BrowserStepReadItems[number] {
  const { fields, ...own } = shortenContent(item, max);
  return {
    ...own,
    ...(fields === undefined
      ? {}
      : {
          fields: Object.fromEntries(
            Object.entries(fields).map(([name, field]) => [
              name,
              shortenContent(field, max),
            ]),
          ),
        }),
  };
}

function reportsJson(reports: readonly BrowserStepReport[]): string {
  const rows = reports.map(({ detail, ...report }) => ({
    ...report,
    ...detail,
  }));
  for (let bare = 0; bare <= rows.length; bare++) {
    const json = JSON.stringify(
      rows.map((row, index) =>
        index < bare
          ? {
              action: row.action,
              type: row.type,
              status: row.status,
              truncated: true,
            }
          : row,
      ),
    );
    if (json.length <= OUTPUT_MAX) return json;
  }
  return '[]';
}

function readBackJson(readBack: BrowserStepReadBack): string {
  const withItems = (items: BrowserStepReadItems): string => {
    const next = readBack.offset + items.length;
    const truncated = next < readBack.total;
    return JSON.stringify({
      url: readBack.url.length <= ADDRESS_MAX ? readBack.url : '',
      title: shorten(readBack.title, TITLE_MAX),
      total: readBack.total,
      ...(truncated ? { truncated } : {}),
      ...(truncated && items.length > 0 ? { nextOffset: next } : {}),
      items,
    });
  };
  for (let kept = readBack.items.length; kept > 0; kept--) {
    const json = withItems(readBack.items.slice(0, kept));
    if (json.length <= OUTPUT_MAX) return json;
  }
  const [first] = readBack.items;
  if (first === undefined) return withItems([]);
  const { baseUrl, ...rest } = first;
  const item =
    baseUrl !== undefined && baseUrl.length > ADDRESS_MAX ? rest : first;
  let [fits, over] = [0, OUTPUT_MAX];
  while (over - fits > 1) {
    const max = Math.floor((fits + over) / 2);
    if (withItems([shortenItem(item, max)]).length <= OUTPUT_MAX) fits = max;
    else over = max;
  }
  return withItems([shortenItem(item, fits)]);
}

function linkOf(
  item: BrowserStepReadItems[number] | undefined,
  page: Pick<BrowserStepReadBack, 'url' | 'queryRemoved'>,
): string {
  const href = item?.attributes?.href;
  if (href === undefined || item?.attributesTruncated?.includes('href'))
    return '';
  const base = item?.baseUrl ?? page.url;
  if (!URL.canParse(href, base)) return '';
  const queryRemoved =
    item?.baseUrl === undefined
      ? page.queryRemoved
      : item.baseQueryRemoved === true;
  if (queryRemoved) {
    const probe = new URL(base);
    probe.search = REMOVED_QUERY;
    if (new URL(href, probe).search === REMOVED_QUERY) return '';
  }
  return new URL(href, base).href;
}

export function browserStepOutputs(input: {
  readonly reports: readonly BrowserStepReport[];
  readonly readBack: BrowserStepReadBack | null;
  readonly finalUrl: string;
  readonly screenshotsDir: string;
}): Record<string, string> {
  const first = input.readBack?.items[0];
  return {
    ...emptyBrowserActionsOutputs(),
    results: reportsJson(input.reports),
    final_url: wholeOrEmpty(input.finalUrl),
    screenshots_dir: input.screenshotsDir,
    ...(input.readBack === null
      ? {}
      : {
          read_back: readBackJson(input.readBack),
          read_text: (first?.text ?? '').slice(0, OUTPUT_MAX),
          read_link: wholeOrEmpty(linkOf(first, input.readBack)),
        }),
  };
}
