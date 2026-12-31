import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStepLogFile } from '@canopy/execution-engine/node/pipelines/executor/__tests__/fixtures/step-log-file';
import { STEP_LOG_OMITTED_LINE } from '@canopy/execution-engine/pipelines/step-log-tail';
import type {
  IPCResult,
  NormalizedStep,
  StepLogReadResult,
  StepOutputEvent,
} from '@canopy/execution-engine/types/pipeline';
import { routeStepOutputEvents } from '@/stores/pipelineStepLogStore';
import { PipelineStepDetail } from '../PipelineStepDetail';

const STEP: NormalizedStep = {
  id: 'compile',
  run: 'make',
  shell: 'bash',
  continue_on_error: false,
  timeout_minutes: 60,
  skip_on_missing_action: false,
};
const READ_LIMIT = 64;

// CAN-9912: a step log over the read limit loads as its end, and output that
// arrives around that read still joins it exactly once. A log that can't be
// read says so instead of looking empty. Registered from a jsdom golden that
// hosts suites: the jest golden layer is at its cap.
export function registerLiveStepLogSuite(): void {
  describe('a live step log over the read limit, or that fails to load (CAN-9912)', () => {
    let root: Root;
    let container: HTMLDivElement;
    let previousPipelines: PropertyDescriptor | undefined;
    let executionId = '';
    let runs = 0;
    const readStepLog = jest.fn<
      Promise<IPCResult<StepLogReadResult>>,
      [unknown, unknown]
    >();

    beforeEach(() => {
      runs += 1;
      executionId = `exec-log-${String(runs)}`;
      readStepLog.mockReset();
      previousPipelines = Object.getOwnPropertyDescriptor(window, 'pipelines');
      Object.defineProperty(window, 'pipelines', {
        configurable: true,
        value: { readStepLog },
      });
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });
    afterEach(() => {
      act(() => root.unmount());
      container.remove();
      if (previousPipelines)
        Object.defineProperty(window, 'pipelines', previousPipelines);
      else Reflect.deleteProperty(window, 'pipelines');
    });

    const show = (status: 'running' | 'success' = 'running'): Promise<void> =>
      act(async () => {
        root.render(
          <PipelineStepDetail
            executionId={executionId}
            jobId="build"
            stepDef={STEP}
            stepResult={{ status, outputs: {}, dynamic_env: {} }}
            attempt={1}
            iteration={1}
            source="current"
          />,
        );
        await Promise.resolve();
      });
    const output = (): string =>
      container.querySelector(
        '[data-testid="pipeline-step-log-output-compile"]',
      )?.textContent ?? '';
    const event = (
      data: string,
      logPosition?: StepOutputEvent['logPosition'],
    ): StepOutputEvent => ({
      executionId,
      jobId: 'build',
      jobName: 'Build',
      stepId: 'compile',
      stepName: 'Compile',
      attempt: 1,
      stream: 'stdout',
      data,
      logPosition,
    });
    const tryAgain = (): HTMLButtonElement => {
      const button = Array.from(container.querySelectorAll('button')).find(
        ({ textContent }) => textContent?.includes('Try again'),
      );
      if (!button) throw new Error('No Try again button');
      return button;
    };

    it('joins output around a shortened read once each, and says earlier output was left out', async () => {
      const log = await createStepLogFile(
        Array.from(
          { length: 30 },
          (_, index) => `old ${String(index)} \u6f22\n`,
        ).join(''),
      );
      try {
        let finishRead = (): void => undefined;
        readStepLog.mockImplementation(async () => {
          await new Promise<void>((resolve) => {
            finishRead = resolve;
          });
          return {
            success: true,
            data: await log.read(READ_LIMIT),
          };
        });
        await show();

        // On disk and in the window before the read: it must not repeat.
        const whole = 'whole \u2713\n';
        const wholePosition = log.claim(whole);
        await log.append(whole);
        // Only half on disk, cut inside a character: the rest must not be lost.
        const split = 'split \u{1f600} end\n';
        const splitPosition = log.claim(split);
        await log.append(split, 8);
        await act(async () => {
          routeStepOutputEvents([
            event(whole, wholePosition),
            event(split, splitPosition),
          ]);
          finishRead();
          for (let tries = 0; tries < 200 && output().includes('Loading'); )
            await new Promise((resolve) => {
              tries += 1;
              setTimeout(resolve, 20);
            });
        });
        const later = 'later \u6f22\n';
        await act(async () => {
          routeStepOutputEvents([event(later, log.claim(later))]);
          await Promise.resolve();
        });

        const text = output();
        expect(text.startsWith(STEP_LOG_OMITTED_LINE)).toBe(true);
        expect(text).not.toContain('old 1 ');
        expect(text).toContain('old 29 \u6f22');
        expect(text).toContain('whole \u2713split \u{1f600} endlater \u6f22');
        expect(text.split('whole')).toHaveLength(2);
        expect(text).not.toContain('\ufffd');
        // The view opens at its end, so the panel says it below the log too.
        expect(text.endsWith(STEP_LOG_OMITTED_LINE.slice(1, -1))).toBe(true);
      } finally {
        await log.remove();
      }
    });

    it.each<[string, () => Promise<IPCResult<StepLogReadResult>>]>([
      ['rejects', (): Promise<never> => Promise.reject(new Error('gone'))],
      [
        'answers with an error',
        (): Promise<IPCResult<StepLogReadResult>> =>
          Promise.resolve({ success: false, error: 'EACCES' }),
      ],
    ])(
      'shows an error with Try again when the first read %s, then the log',
      async (_name, fail) => {
        readStepLog.mockImplementationOnce(fail);
        await show();
        expect(output()).toContain("Couldn't load this log.");
        expect(output()).not.toContain('No output available.');
        expect(output()).not.toContain('EACCES');

        // Output from now on shows, and the error stays: the rest is missing.
        await act(async () => {
          routeStepOutputEvents([event('live line\n')]);
          await Promise.resolve();
        });
        expect(output()).toContain("Couldn't load this log.");
        expect(output()).toContain('live line');

        readStepLog.mockResolvedValueOnce({
          success: true,
          data: {
            lines: [],
            text: 'first line\nlive line\n',
            byteLength: 21,
          },
        });
        await act(async () => {
          tryAgain().click();
          await Promise.resolve();
        });
        expect(output()).toBe('first linelive line');
      },
    );

    it('keeps the log it has when a later read fails, and shows an empty log as empty', async () => {
      readStepLog
        .mockResolvedValueOnce({
          success: true,
          data: { lines: [], text: 'kept\n', byteLength: 5 },
        })
        .mockRejectedValueOnce(new Error('gone'));
      await show('running');
      expect(output()).toBe('kept');
      await show('success');
      expect(readStepLog).toHaveBeenCalledTimes(2);
      expect(output()).toBe('kept');

      executionId = `${executionId}-empty`;
      readStepLog.mockResolvedValueOnce({
        success: true,
        data: { lines: [], text: '', byteLength: 0 },
      });
      await show('success');
      expect(output()).toBe('No output available.');
    });
  });
}
