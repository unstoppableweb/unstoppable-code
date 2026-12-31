'use client';

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { MarkdownProps } from './markdown-render';
import { useSingleDollarMathEnabled } from './use-single-dollar-math';
import {
  useTextDrawingReport,
  type SmoothMarkdownTools,
} from './streaming-text';
import {
  STREAMING_SOURCE_QUIET_MS,
  STREAMING_WORD_FADE_MS,
  StreamingWordFade,
  useSmoothStreamingText,
} from './streaming-text-pacing';

export function SmoothMarkdown({
  children: source,
  options,
  streaming,
  tools,
  alreadyOnScreen,
}: MarkdownProps & {
  readonly tools: SmoothMarkdownTools;
  readonly alreadyOnScreen: boolean;
}): JSX.Element {
  const { compiler, prepareMarkdownRender, textRule } = tools;
  const children = useSmoothStreamingText(
    source,
    Boolean(streaming),
    true,
    alreadyOnScreen,
  );
  const [fade] = useState(() => new StreamingWordFade(alreadyOnScreen));
  const [settleRender, setSettleRender] = useState(0);
  const [growing, setGrowing] = useState(!alreadyOnScreen);
  const settledSource = useRef(alreadyOnScreen ? source : null);
  useEffect(() => {
    if (!streaming) {
      setGrowing(false);
      return;
    }
    if (source === settledSource.current) return;
    settledSource.current = null;
    setGrowing(true);
    const timer = window.setTimeout(
      () => setGrowing(false),
      STREAMING_SOURCE_QUIET_MS,
    );
    return (): void => window.clearTimeout(timer);
  }, [source, streaming]);
  const revealing = growing || children.length < source.length;
  const singleDollarMath = useSingleDollarMathEnabled();
  const rendered = useMemo(() => {
    const prepared = prepareMarkdownRender(children, options, revealing);
    const baseRule = prepared.options.renderRule;
    fade.beginRender(performance.now());
    return compiler(prepared.markdown, {
      ...prepared.options,
      optimizeForStreaming: revealing,
      renderRule(next, node, renderChildren, state): ReactNode {
        if (node.type !== textRule) {
          return baseRule
            ? baseRule(next, node, renderChildren, state)
            : next();
        }
        if (!baseRule) return fade.renderText(node.text);
        let deferred = false;
        const output = baseRule(
          () => {
            deferred = true;
            return fade.renderText(node.text);
          },
          node,
          renderChildren,
          state,
        );
        if (deferred) return output;
        if (typeof output === 'string') return fade.renderText(output);
        if (!Array.isArray(output)) return output;
        return output.map((piece: ReactNode) =>
          typeof piece === 'string' ? fade.renderText(piece) : piece,
        );
      },
    });
  }, [
    children,
    compiler,
    fade,
    options,
    prepareMarkdownRender,
    revealing,
    settleRender,
    singleDollarMath,
    textRule,
  ]);
  const reportDrawing = useTextDrawingReport();
  const shownAll = children.length >= source.length;
  useLayoutEffect(() => {
    fade.commit();
    reportDrawing(!shownAll || fade.fading);
    if (!fade.fading) return;
    const timer = window.setTimeout(
      () => setSettleRender((value) => value + 1),
      STREAMING_WORD_FADE_MS + 20,
    );
    return (): void => window.clearTimeout(timer);
  }, [fade, rendered, reportDrawing, shownAll]);
  return <>{rendered}</>;
}
