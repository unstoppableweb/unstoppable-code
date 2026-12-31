import {
  parseLocator,
  UNSUPPORTED_PLAYWRIGHT_LOCATOR_MESSAGE,
  type ParsedLocator,
} from '@canopy/desktop-shared/browser/locator-grammar';
import type { NodeIdentity } from './frame-registry';
import {
  evaluateLocator,
  framesForFrameSelector,
  isInvalidSelectorError,
  type LocatorEvaluationDeps,
} from './locators';
import type { BrowserPageModel, PageModelFrame } from './model-types';

export type LocatorMode = 'target' | 'wait';

export class LocatorRequestError extends Error {
  public constructor(
    public readonly kind: 'invalid_css' | 'unsupported',
    message: string,
  ) {
    super(message);
    this.name = 'LocatorRequestError';
  }
}

const FRAME_REF = /^f-[0-9a-f-]{36}-\d+$/;
const EMPTY_PLAYWRIGHT_LOCATOR = /^page\.locator\(\s*(['"])\s*\1\s*\)$/;

function invalidCss(locator: string): LocatorRequestError {
  return new LocatorRequestError(
    'invalid_css',
    /:(?:has-)?text(?:-is|-matches)?\(/.test(locator)
      ? `Invalid CSS locator ${JSON.stringify(locator)}: :has-text(), :text(), :text-is() and :text-matches() are Playwright-only. Use page.getByText('text', { exact: true }) or page.getByRole(role, { name: 'text' }).`
      : locator.includes('>>')
        ? `Invalid CSS locator ${JSON.stringify(locator)}: Playwright selector chains (>>) are not supported. Use one CSS selector (for example with :nth-of-type), a supported locator form, or a ref from browser.input_snapshot.`
        : `Invalid CSS locator ${JSON.stringify(locator)}: the selector could not be parsed. Use a CSS selector, a supported locator form, or a ref from browser.input_snapshot.`,
  );
}

export async function resolveFrameScope(
  model: BrowserPageModel,
  deps: LocatorEvaluationDeps,
  frame: string,
  options: { strict?: boolean } = {},
): Promise<PageModelFrame[] | undefined> {
  const trimmed = frame.trim();
  if (FRAME_REF.test(trimmed)) {
    const found = model.frames.find(
      (candidate) => candidate.frameRef === trimmed,
    );
    const current = found ? model.registry.getFrame(found.frameId) : undefined;
    return found &&
      current?.loaderId === found.loaderId &&
      current.sessionId === found.sessionId
      ? [found]
      : undefined;
  }
  if (!trimmed) return undefined;
  try {
    const frames = await framesForFrameSelector(
      model,
      deps,
      trimmed,
      model.frames,
      options.strict === true,
    );
    return frames.length > 0 ? frames : undefined;
  } catch (error) {
    if (isInvalidSelectorError(error) && options.strict !== true)
      return undefined;
    throw error;
  }
}

function innermost(parsed: ParsedLocator): ParsedLocator {
  let current = parsed;
  while (current.kind === 'frame') current = current.inner;
  return current;
}

function firstPerFrame(matches: NodeIdentity[]): NodeIdentity[] {
  const seen = new Set<string>();
  const firsts: NodeIdentity[] = [];
  for (const match of matches) {
    const frame = `${match.sessionId}\u0000${match.frameId}`;
    if (seen.has(frame)) continue;
    seen.add(frame);
    firsts.push(match);
  }
  return firsts;
}

export async function matchLocator(
  model: BrowserPageModel,
  deps: LocatorEvaluationDeps,
  locator: string,
  frames: PageModelFrame[],
  mode: LocatorMode,
): Promise<NodeIdentity[]> {
  const trimmed = locator.trim();
  if (!trimmed) return [];
  if (mode === 'wait' && EMPTY_PLAYWRIGHT_LOCATOR.test(trimmed)) return [];
  const parsed = parseLocator(trimmed);
  if (parsed.kind === 'invalid') {
    throw new LocatorRequestError('unsupported', parsed.message);
  }
  if (parsed.kind === 'css' && parsed.explicit && !parsed.selector.trim()) {
    return [];
  }
  let matches: NodeIdentity[];
  try {
    matches = await evaluateLocator(
      model,
      deps,
      parsed,
      { frames },
      { strictCss: true, existence: true },
    );
  } catch (error) {
    if (!isInvalidSelectorError(error)) throw error;
    if (mode === 'wait') throw invalidCss(trimmed);
    if (parsed.kind !== 'css') {
      throw new LocatorRequestError(
        'unsupported',
        `Invalid CSS locator ${JSON.stringify(trimmed)}: a selector could not be parsed.`,
      );
    }
    if (parsed.testIdFallback !== undefined) {
      return evaluateLocator(
        model,
        deps,
        { kind: 'testId', value: parsed.testIdFallback },
        { frames },
      );
    }
    if (trimmed.startsWith('page.')) {
      throw new LocatorRequestError(
        'unsupported',
        UNSUPPORTED_PLAYWRIGHT_LOCATOR_MESSAGE,
      );
    }
    throw invalidCss(trimmed);
  }
  const kind = innermost(parsed).kind;
  if (mode === 'target' && (kind === 'alt' || kind === 'label')) {
    return firstPerFrame(matches);
  }
  return matches;
}
