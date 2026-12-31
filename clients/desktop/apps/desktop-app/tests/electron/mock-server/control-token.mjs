import { createHmac, timingSafeEqual } from 'node:crypto';

export const MOCK_CONTROL_TOKEN_ENV = 'CANOPY_E2E_MOCK_CONTROL_TOKEN';
const MOCK_CONTROL_TOKEN_HEADER = 'x-canopy-mock-control-token';

function derive(purpose, value, env) {
  const token = env[MOCK_CONTROL_TOKEN_ENV];
  return token
    ? createHmac('sha256', token).update(`${purpose}:${value}`).digest('hex')
    : null;
}

const controlKey = (env) => derive('control', '', env);

export function mockControlHeaders(env = process.env) {
  const key = controlKey(env);
  return key ? { [MOCK_CONTROL_TOKEN_HEADER]: key } : {};
}

function sameText(actual, expected) {
  const left = Buffer.from(String(actual ?? ''));
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function mayUpdateMockScenarios(request, env = process.env) {
  const key = controlKey(env);
  return !key || sameText(request.headers[MOCK_CONTROL_TOKEN_HEADER], key);
}

export function mockServerProof(challenge, env = process.env) {
  return challenge ? derive('proof', challenge, env) : null;
}

export function provesMockServer(proof, challenge, env = process.env) {
  const expected = mockServerProof(challenge, env);
  return expected !== null && sameText(proof, expected);
}
