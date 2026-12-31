import { parseLocator } from '@canopy/desktop-shared/browser/locator-grammar';
import type { BrowserLocatorCandidate } from '@canopy/execution-engine/types/browser';
import { locatorMatchesOnlyInModel } from './locators';
import {
  attributeForNode,
  domPathSelector,
  generateLocatorCandidates,
  quote,
  uniqueCssSelector,
} from './model-semantics';
import type {
  BrowserPageModel,
  PageModelFrame,
  PageModelNode,
} from './model-types';

const PAGE_PREFIX = 'page.';
const TEST_ID_ATTRIBUTES = ['data-testid', 'data-test', 'data-cy'];
const prefixes = new WeakMap<BrowserPageModel, Map<string, string | null>>();

export function isSingleScopeModel(model: BrowserPageModel): boolean {
  const [main, ...others] = model.frames;
  return others.length === 0 && (main?.queryRootNodeIds.length ?? 1) <= 1;
}

export function resolvesToNode(
  model: BrowserPageModel,
  locator: string,
  node: PageModelNode,
): boolean {
  const parsed = parseLocator(locator);
  if (parsed.kind === 'invalid') return false;
  return locatorMatchesOnlyInModel(model, parsed, node.identity);
}

function frameChain(
  model: BrowserPageModel,
  frame: PageModelFrame,
): PageModelFrame[] | undefined {
  const byId = new Map(model.frames.map((entry) => [entry.frameId, entry]));
  const chain: PageModelFrame[] = [];
  let current: PageModelFrame | undefined = frame;
  while (current?.parentFrameId !== undefined) {
    if (chain.includes(current)) return undefined;
    chain.unshift(current);
    current = byId.get(current.parentFrameId);
  }
  return current ? chain : undefined;
}

function ownerTestIdSelector(owner: PageModelNode): string | undefined {
  for (const name of TEST_ID_ATTRIBUTES) {
    const value = attributeForNode(owner, name)?.trim();
    if (!value) continue;
    return /["\\\r\n\f]/.test(value)
      ? undefined
      : `${owner.tagName}[${name}="${value}"]`;
  }
  return undefined;
}

function framePrefix(
  model: BrowserPageModel,
  frameRef: string,
): string | undefined {
  let cache = prefixes.get(model);
  if (!cache) {
    cache = new Map();
    prefixes.set(model, cache);
  }
  const cached = cache.get(frameRef);
  if (cached !== undefined) return cached ?? undefined;
  const frame = model.frames.find((entry) => entry.frameRef === frameRef);
  const chain = frame ? frameChain(model, frame) : undefined;
  let prefix: string | undefined = chain ? 'page' : undefined;
  for (const child of chain ?? []) {
    const owner =
      child.ownerNodeIndex === undefined
        ? undefined
        : model.nodes[child.ownerNodeIndex];
    if (!owner || prefix === undefined) {
      prefix = undefined;
      break;
    }
    const scope = prefix;
    const testIdSelector = ownerTestIdSelector(owner);
    const options = Array.from(
      new Set([
        uniqueCssSelector(model, owner),
        ...(testIdSelector === undefined ? [] : [testIdSelector]),
        domPathSelector(model, owner),
      ]),
    );
    prefix = undefined;
    for (const selector of options) {
      const candidate = `${scope}.frameLocator(${quote(selector)})`;
      if (frameLocatorReaches(model, candidate, child)) {
        prefix = candidate;
        break;
      }
    }
  }
  cache.set(frameRef, prefix ?? null);
  return prefix;
}

function frameLocatorReaches(
  model: BrowserPageModel,
  prefix: string,
  frame: PageModelFrame,
): boolean {
  const root = model.nodes.find(
    (node) =>
      node.nodeType === 1 &&
      node.tagName === 'html' &&
      node.frameRef === frame.frameRef &&
      node.parentIndex !== undefined &&
      model.nodes[node.parentIndex]?.nodeType === 9,
  );
  const parsed = parseLocator(`${prefix}.locator('html')`);
  return (
    root !== undefined &&
    parsed.kind !== 'invalid' &&
    locatorMatchesOnlyInModel(model, parsed, root.identity)
  );
}

export function locatorCandidatesFor(
  model: BrowserPageModel,
  node: PageModelNode,
  options: { first?: boolean; candidates?: BrowserLocatorCandidate[] } = {},
): BrowserLocatorCandidate[] {
  const memo =
    options.candidates === undefined
      ? options.first
        ? firstCandidates
        : allCandidates
      : undefined;
  const cached = memo?.get(node);
  if (cached) return cached;
  const result = computeLocatorCandidates(model, node, options);
  memo?.set(node, result);
  return result;
}

const firstCandidates = new WeakMap<PageModelNode, BrowserLocatorCandidate[]>();
const allCandidates = new WeakMap<PageModelNode, BrowserLocatorCandidate[]>();

function computeLocatorCandidates(
  model: BrowserPageModel,
  node: PageModelNode,
  options: { first?: boolean; candidates?: BrowserLocatorCandidate[] },
): BrowserLocatorCandidate[] {
  const generated =
    options.candidates ?? generateLocatorCandidates(model, node);
  if (isSingleScopeModel(model)) return generated;
  const prefix = framePrefix(model, node.frameRef);
  if (prefix === undefined) return [];
  const verified: BrowserLocatorCandidate[] = [];
  for (const candidate of generated) {
    const playwright = candidate.playwright;
    if (!playwright?.startsWith(PAGE_PREFIX)) continue;
    const scoped =
      prefix === 'page'
        ? playwright
        : `${prefix}.${playwright.slice(PAGE_PREFIX.length)}`;
    if (!resolvesToNode(model, scoped, node)) continue;
    verified.push({
      ...candidate,
      playwright: scoped,
      unique: true,
      confidence:
        candidate.kind === 'testId' || candidate.kind === 'css'
          ? 'high'
          : candidate.confidence,
    });
    if (options.first) break;
  }
  return verified;
}
