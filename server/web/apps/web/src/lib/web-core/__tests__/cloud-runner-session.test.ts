// CAN-6170 (cloud pipelines CP-20, ADR 31): the web core and a cloud runner
// hold an authenticated, encrypted session end to end, so the pipeline relay
// between them is trusted for availability only. The vectors pin the wire
// format the runner end (CP-11) must speak.
import vectors from '../../../../../../packages/protocol/src/pipeline-relay/fixtures/session-vectors.json';
import {
  PIPELINE_RELAY_MAX_MESSAGE_BYTES,
  PIPELINE_SESSION_MAX_PLAINTEXT_BYTES,
  PipelineSessionFrameSchema,
  checkPipelineRelayCoreMessage,
  checkPipelineRelayRunnerMessage,
} from '@canopy/protocol/pipeline-relay';
import {
  createCloudRunnerSession,
  deriveRunnerSessionKey,
  type CloudRunnerSession,
  type CloudRunnerSessionFailure,
} from '../cloud-runner-session';

const KEY = deriveRunnerSessionKey(
  'pipeline-runner-session-test-secret-0123456789',
  '7c9e6679-7425-40de-944b-e07fc1f90ae7',
);

interface End {
  readonly session: CloudRunnerSession;
  readonly received: string[];
  readonly failures: CloudRunnerSessionFailure[];
  ready: boolean;
}

/**
 * Two ends joined through a stand-in relay that records every frame and
 * checks it is one the real relay would forward.
 */
function pair(
  coreKey: Uint8Array = KEY,
  runnerKey: Uint8Array = KEY,
): {
  core: End;
  runner: End;
  wire: string[];
  flush(): void;
  /** Takes the oldest frame in flight without delivering it. */
  take(): string;
} {
  const wire: string[] = [];
  const inFlight: Array<{ text: string; deliver: () => void }> = [];
  const make = (
    role: 'core' | 'runner',
    key: Uint8Array,
    deliver: (text: string) => void,
  ): End => {
    const end: End = {
      received: [],
      failures: [],
      ready: false,
      session: createCloudRunnerSession({
        role,
        sessionKey: key,
        send: (text) => {
          wire.push(text);
          const check =
            role === 'core'
              ? checkPipelineRelayCoreMessage(text).kind
              : checkPipelineRelayRunnerMessage(text);
          if (check !== 'forward') throw new Error(`The relay refuses ${text}`);
          inFlight.push({ text, deliver: () => deliver(text) });
          return true;
        },
        onReady: () => {
          end.ready = true;
        },
        onMessage: (text) => end.received.push(text),
        onFailed: (reason) => end.failures.push(reason),
      }),
    };
    return end;
  };
  // eslint-disable-next-line prefer-const -- each end delivers to the other.
  let runner: End;
  const core = make('core', coreKey, (text) => runner.session.receive(text));
  runner = make('runner', runnerKey, (text) => core.session.receive(text));
  const flush = (): void => {
    while (inFlight.length > 0) inFlight.shift()?.deliver();
  };
  const take = (): string => {
    const next = inFlight.shift();
    if (!next) throw new Error('Nothing in flight.');
    return next.text;
  };
  return { core, runner, wire, flush, take };
}

describe('the runner session (CAN-6170, ADR 31)', () => {
  it('completes the handshake, then carries envelopes both ways in order', () => {
    const { core, runner, wire, flush } = pair();
    core.session.start();
    flush();
    expect(core.ready).toBe(true);
    expect(runner.ready).toBe(true);
    // Long, distinctive markers: random base64url never holds one by chance.
    const sent = [1, 2, 3].map(
      (n) => `plaintext-marker-6170-core-${String(n)}`,
    );
    for (const text of sent) core.session.send(text);
    const reply = 'plaintext-marker-6170-runner-reply';
    runner.session.send(reply);
    flush();
    expect(runner.received).toEqual(sent);
    expect(core.received).toEqual([reply]);
    // The relay saw only session frames, never a plaintext.
    for (const frame of wire) {
      expect(
        PipelineSessionFrameSchema.safeParse(JSON.parse(frame)).success,
      ).toBe(true);
      expect(frame).not.toContain('plaintext-marker-6170');
    }
  });

  it('sends nothing before the handshake finishes', () => {
    const { core, runner } = pair();
    expect(core.session.send('early')).toBe(false);
    expect(runner.session.send('early')).toBe(false);
  });

  it('drops a data frame from an earlier session that arrives before the handshake', () => {
    // The runner's output to a core that left can reach the core that came
    // back before the new hello does (CP-11).
    const earlier = pair();
    earlier.core.session.start();
    earlier.flush();
    earlier.runner.session.send('to the core that left');
    const stale = earlier.take();
    const { core, runner, flush } = pair();
    core.session.start();
    core.session.receive(stale);
    flush();
    expect(core.failures).toEqual([]);
    expect(core.ready && runner.ready).toBe(true);
    runner.session.send('to the core that came back');
    flush();
    expect(core.received).toEqual(['to the core that came back']);
  });

  it('refuses a runner that does not hold the incarnation’s key', () => {
    const other = deriveRunnerSessionKey(
      'pipeline-runner-session-test-secret-0123456789',
      '00000000-0000-4000-8000-000000000000',
    );
    const { core, runner, flush } = pair(KEY, other);
    core.session.start();
    flush();
    expect(core.failures).toEqual(['bad_confirmation']);
    expect(core.ready).toBe(false);
    expect(runner.ready).toBe(false);
    expect(core.session.send('secret')).toBe(false);
  });

  it('ends the session on a frame altered, replayed or out of order', () => {
    const altered = (text: string): string[] => {
      const frame = PipelineSessionFrameSchema.parse(JSON.parse(text));
      if (frame.t !== 'data') throw new Error('Expected a data frame.');
      // Flip one ciphertext byte: editing a base64 character could land on
      // bits the decoder ignores.
      const bytes = Buffer.from(frame.ct, 'base64url');
      bytes[0] = (bytes[0] ?? 0) ^ 0x01;
      return [JSON.stringify({ ...frame, ct: bytes.toString('base64url') })];
    };
    const reordered = (text: string): string[] => {
      const frame = PipelineSessionFrameSchema.parse(JSON.parse(text));
      if (frame.t !== 'data') throw new Error('Expected a data frame.');
      return [JSON.stringify({ ...frame, seq: frame.seq + 1 })];
    };
    const replayed = (text: string): string[] => [text, text];
    for (const tamper of [altered, reordered, replayed]) {
      const { core, runner, flush, take } = pair();
      core.session.start();
      flush();
      core.session.send('genuine');
      for (const text of tamper(take())) runner.session.receive(text);
      expect(runner.failures).toEqual(['bad_frame']);
      expect(runner.session.send('after')).toBe(false);
    }
  });

  it('ends the session on a frame that is not one of its own', () => {
    const { core, runner, flush } = pair();
    core.session.start();
    flush();
    runner.session.receive(
      '{"jsonrpc":"2.0","id":"x","method":"worker.pipeline.execution.get","params":{}}',
    );
    expect(runner.failures).toEqual(['malformed']);
    core.session.receive('{"v":1,"t":"ready","mac":"' + 'A'.repeat(43) + '"}');
    expect(core.failures).toEqual(['unexpected']);
  });

  it('keeps the largest envelope it sends within one relay message', () => {
    const { core, runner, wire, flush } = pair();
    core.session.start();
    flush();
    const largest = 'x'.repeat(PIPELINE_SESSION_MAX_PLAINTEXT_BYTES);
    expect(core.session.send(largest)).toBe(true);
    const sealed = wire.at(-1) ?? '';
    expect(Buffer.byteLength(sealed, 'utf8')).toBeLessThanOrEqual(
      PIPELINE_RELAY_MAX_MESSAGE_BYTES,
    );
    flush();
    expect(runner.received.at(-1)).toHaveLength(largest.length);
    // One byte more is never sealed: it ends the session instead.
    expect(core.session.send(`${largest}x`)).toBe(false);
    expect(core.failures).toEqual(['too_large']);
  });

  it('matches the shared vectors', () => {
    expect(
      deriveRunnerSessionKey(vectors.secret, vectors.credentialId).toString(
        'base64url',
      ),
    ).toBe(vectors.sessionKey);
    const key = Buffer.from(vectors.sessionKey, 'base64url');
    const sentByCore: string[] = [];
    const sentByRunner: string[] = [];
    const received: string[] = [];
    const core = createCloudRunnerSession({
      role: 'core',
      sessionKey: key,
      nonce: () => Buffer.from(vectors.coreNonce, 'base64url'),
      send: (text) => sentByCore.push(text) > 0,
      onReady: () => undefined,
      onMessage: (text) => received.push(text),
      onFailed: (reason) => {
        throw new Error(reason);
      },
    });
    const runner = createCloudRunnerSession({
      role: 'runner',
      sessionKey: key,
      nonce: () => Buffer.from(vectors.runnerNonce, 'base64url'),
      send: (text) => sentByRunner.push(text) > 0,
      onReady: () => undefined,
      onMessage: (text) => received.push(text),
      onFailed: (reason) => {
        throw new Error(reason);
      },
    });
    core.start();
    expect(JSON.parse(sentByCore[0] ?? '')).toEqual(vectors.coreHello);
    runner.receive(sentByCore[0] ?? '');
    expect(JSON.parse(sentByRunner[0] ?? '')).toEqual(vectors.runnerHello);
    core.receive(sentByRunner[0] ?? '');
    expect(JSON.parse(sentByCore[1] ?? '')).toEqual(vectors.coreReady);
    runner.receive(sentByCore[1] ?? '');
    const [coreData] = vectors.coreData;
    const [runnerData] = vectors.runnerData;
    core.send(coreData?.plaintext ?? '');
    runner.send(runnerData?.plaintext ?? '');
    expect(JSON.parse(sentByCore[2] ?? '')).toEqual(coreData?.frame);
    expect(JSON.parse(sentByRunner[1] ?? '')).toEqual(runnerData?.frame);
    runner.receive(sentByCore[2] ?? '');
    core.receive(sentByRunner[1] ?? '');
    expect(received).toEqual([coreData?.plaintext, runnerData?.plaintext]);
  });
});
