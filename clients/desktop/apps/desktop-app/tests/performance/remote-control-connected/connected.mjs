import {
  connectRemoteControlController,
  markRemoteControlCaptureEnd as markControllerCaptureEnd,
  markRemoteControlCaptureStart as markControllerCaptureStart,
  prepareRemoteControlController,
  remoteControlPartialEvidence as controllerPartialEvidence,
  teardownRemoteControlController,
  verifyRemoteControlCapture as verifyControllerCapture,
} from './controller.mjs';

export { REMOTE_CONTROL_ELECTRON_ARGS } from './controller.mjs';

const ROLES = Object.freeze({
  controller: {
    prepare: prepareRemoteControlController,
    connect: connectRemoteControlController,
    markCaptureStart: markControllerCaptureStart,
    markCaptureEnd: markControllerCaptureEnd,
    verify: verifyControllerCapture,
    partialEvidence: controllerPartialEvidence,
    teardown: teardownRemoteControlController,
  },
});

function hooks(session) {
  return ROLES[session.config.role];
}

export async function prepareRemoteControl({
  config,
  runtime,
  userDataDir,
  chatTurn = null,
}) {
  const role = ROLES[config.role];
  if (!role)
    throw new Error(`Unknown --remote-control role ${String(config.role)}`);
  if (runtime && runtime.role !== config.role)
    throw new Error(
      `The run's Remote Control runtime serves --remote-control ${String(runtime.role)}, not ${config.role}`,
    );
  return role.prepare({ config, runtime, userDataDir, chatTurn });
}

export function connectRemoteControl(session, { page, electronApp }) {
  return hooks(session).connect(session, { page, electronApp });
}

export function markRemoteControlCaptureStart(session) {
  return hooks(session).markCaptureStart(session);
}

export function markRemoteControlCaptureEnd(session) {
  return hooks(session).markCaptureEnd(session);
}

export function verifyRemoteControlCapture(session) {
  return hooks(session).verify(session);
}

export function remoteControlPartialEvidence(session) {
  return hooks(session).partialEvidence(session);
}

export function teardownRemoteControl(session) {
  return hooks(session).teardown(session);
}
