import { ControlButton } from '@canopy/ui-shared/components';
import { useLayoutEffect, useRef, useState, type JSX } from 'react';
import { Popover, Tooltip } from '@canopy/ui-shared';
import { ChipSimpleIcon } from '@canopy/ui-shared/icons/AppIcons';
import { closeSidebarPreviewAndRefocusToggle } from '@/lib/sidebar-preview-controller';
import { useResourceMonitorStore } from '@/stores/resourceMonitorStore';
import { ResourceDiagnosticsPopover } from './ResourceDiagnosticsPopover';
import {
  selectCompactResourceLayout,
  type CompactResourceLayout,
} from './compact-resource-layout';
import { formatCpuPercent } from './format';
import {
  sleepPausedExplanation,
  useSleepPausedHolderCount,
} from './sleep-paused';
import { TITLEBAR_CORNER_TRAILING_PX } from '../sidebar-layout';

export interface ResourceDiagnosticsPillProps {
  ready: boolean;
  concealed?: boolean;
}

type Tone = 'ok' | 'warning' | 'critical' | 'loading' | 'error';

function formatMemoryGigabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0.0 GB';
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function ResourceDiagnosticsControl({
  ready,
  concealed = false,
}: ResourceDiagnosticsPillProps): JSX.Element {
  const snapshot = useResourceMonitorStore((s) => s.snapshot);
  const error = useResourceMonitorStore((s) => s.error);
  const sleepPausedCount = useSleepPausedHolderCount();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const iconRef = useRef<HTMLSpanElement | null>(null);
  const cpuSegmentRef = useRef<HTMLSpanElement | null>(null);
  const memoryRef = useRef<HTMLSpanElement | null>(null);
  const measureRef = useRef<(() => void) | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [layout, setLayout] = useState<CompactResourceLayout>('icon');

  const isLoading = !ready;
  const cpuText =
    snapshot === null ? null : `${formatCpuPercent(snapshot.cpuPercent)}%`;
  const memoryText =
    snapshot === null ? null : formatMemoryGigabytes(snapshot.memoryRssBytes);

  let tone: Tone;
  let primaryText: string;
  let title: string;

  if (isLoading) {
    tone = 'loading';
    primaryText = 'Measuring resources…';
    title = 'Measuring resources…';
  } else if (snapshot === null) {
    tone = 'error';
    primaryText = 'Resource metrics unavailable';
    title = 'Resource metrics unavailable';
  } else if (error !== null) {
    tone = 'error';
    const cpu = formatCpuPercent(snapshot.cpuPercent);
    const mem = formatMemoryGigabytes(snapshot.memoryRssBytes);
    primaryText = 'Resource metrics unavailable';
    title = `Resource metrics unavailable — last reading CPU ${cpu}%, Memory ${mem}`;
  } else {
    const pressureLevel = snapshot.pressure?.level ?? 'ok';
    if (pressureLevel === 'critical') {
      tone = 'critical';
    } else if (pressureLevel === 'warning') {
      tone = 'warning';
    } else {
      tone = 'ok';
    }
    const cpu = formatCpuPercent(snapshot.cpuPercent);
    const mem = formatMemoryGigabytes(snapshot.memoryRssBytes);
    primaryText = `${cpu}% · ${mem}`;
    title = `CPU ${cpu}%, memory ${mem}`;
  }

  const sleepPaused =
    sleepPausedCount > 0 ? sleepPausedExplanation(sleepPausedCount) : undefined;

  const hasMetrics =
    !isLoading && error === null && cpuText !== null && memoryText !== null;

  useLayoutEffect((): (() => void) | void => {
    const button = buttonRef.current;
    const icon = iconRef.current;
    const cpuSegment = cpuSegmentRef.current;
    const memory = memoryRef.current;
    const host = rootRef.current?.parentElement;
    if (!button || !icon || !cpuSegment || !memory || !host) {
      setLayout('icon');
      return;
    }

    const measure = (): void => {
      const buttonStyle = window.getComputedStyle(button);
      const paddingRight = Number.parseFloat(buttonStyle.paddingRight) || 0;
      const controlGap =
        Number.parseFloat(buttonStyle.columnGap || buttonStyle.gap) || 0;
      setLayout(
        selectCompactResourceLayout({
          buttonRight: button.getBoundingClientRect().right,
          forwardRight:
            host.getBoundingClientRect().left - TITLEBAR_CORNER_TRAILING_PX,
          paddingRight,
          iconWidth: icon.getBoundingClientRect().width,
          controlGap,
          cpuSegmentWidth: cpuSegment.getBoundingClientRect().width,
          memoryWidth: memory.getBoundingClientRect().width,
        }),
      );
    };

    measureRef.current = measure;
    measure();
    if (typeof ResizeObserver === 'undefined') {
      return (): void => {
        if (measureRef.current === measure) {
          measureRef.current = null;
        }
      };
    }

    const observer = new ResizeObserver(measure);
    observer.observe(host);
    observer.observe(cpuSegment);
    observer.observe(memory);
    return (): void => {
      observer.disconnect();
      if (measureRef.current === measure) {
        measureRef.current = null;
      }
    };
  }, []);

  useLayoutEffect((): void => {
    measureRef.current?.();
  }, [cpuText, memoryText, error, isLoading, primaryText]);

  useLayoutEffect((): void => {
    if (!concealed || !open) return;
    const heldFocus = panelRef.current
      ?.closest('[role="dialog"]')
      ?.contains(document.activeElement);
    setOpen(false);
    if (heldFocus) closeSidebarPreviewAndRefocusToggle();
  }, [concealed, open]);

  useLayoutEffect((): void => {
    if (!open || sleepPausedCount > 0) return;
    if (document.activeElement !== document.body) return;
    panelRef.current?.focus({ preventScroll: true });
  }, [open, sleepPausedCount]);

  return (
    <div ref={rootRef} className="shrink-0">
      <Tooltip label={title} description={sleepPaused} suppressed={open}>
        <ControlButton
          ref={buttonRef}
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-label={sleepPaused ? `${title}. ${sleepPaused}` : title}
          aria-haspopup="dialog"
          aria-expanded={open}
          data-testid="sidebar-resource-diagnostics-pill"
          data-tone={tone}
          data-compact-layout={layout}
          presentation="bar-picker"
          appearance={{ extent: 'fixed' }}
        >
          <span
            ref={iconRef}
            className="order-2 inline-flex h-4 w-4 shrink-0 items-center justify-center"
          >
            <ChipSimpleIcon size={16} />
          </span>
          <span
            aria-hidden={layout === 'icon' ? true : undefined}
            className={`order-1 shrink-0 whitespace-nowrap text-left tabular-nums ${
              layout === 'icon'
                ? 'pointer-events-none absolute right-0 invisible w-max'
                : 'inline-flex'
            }`}
          >
            <span
              ref={cpuSegmentRef}
              className={
                !hasMetrics
                  ? 'hidden'
                  : layout === 'memory'
                    ? 'pointer-events-none absolute right-0 invisible w-max'
                    : undefined
              }
              data-testid={
                hasMetrics ? 'sidebar-resource-diagnostics-cpu' : undefined
              }
            >
              {hasMetrics && (
                <>
                  {cpuText}
                  {'\u00a0·\u00a0'}
                </>
              )}
            </span>
            <span
              ref={memoryRef}
              data-testid={
                hasMetrics ? 'sidebar-resource-diagnostics-memory' : undefined
              }
            >
              {hasMetrics ? memoryText : primaryText}
            </span>
          </span>
        </ControlButton>
      </Tooltip>
      <Popover
        open={open}
        onOpenChange={setOpen}
        anchorRef={rootRef}
        returnFocusRef={buttonRef}
        initialFocusRef={panelRef}
        width="xl"
        inset="flush"
        aria-label="Resources"
        data-testid="resource-diagnostics-popover"
      >
        <div ref={panelRef} tabIndex={-1} className="outline-none">
          <ResourceDiagnosticsPopover
            snapshot={snapshot}
            error={error}
            onClose={() => setOpen(false)}
            loading={snapshot === null ? isLoading : false}
            sleepPausedCount={sleepPausedCount}
          />
        </div>
      </Popover>
    </div>
  );
}
