import {
  parseCloudWorktreeCreateRequest,
  readCloudWorktreeErrorDetails,
} from '@/lib/cloud/cloud-worktree-contracts';
import {
  CloudWorktreeError,
  readCloudWorktreeErrorBody,
  toCloudWorktreeErrorBody,
} from '@/lib/cloud/cloud-worktree-errors';
import { cloudWorktreeErrorResponse } from '@/lib/cloud/cloud-worktree-responses';

jest.mock('@/lib/observability/instrumented-route', () => ({
  INSTRUMENTED_ERROR_CODE_HEADER: 'X-Test-Error-Code',
}));

const WORKTREE = '10000000-0000-4000-8000-000000000001';

describe('existing-branch request and refusal wire contract', () => {
  it('accepts an existing branch with no new-branch options', () => {
    const request = {
      externalId: WORKTREE,
      checkout: { kind: 'existing-branch', branchName: 'feature/kept' },
    };
    expect(parseCloudWorktreeCreateRequest(request)).toEqual({
      ok: true,
      value: request,
    });
  });

  it.each(['', '-invalid', 'a..b', 'a b', 'refs@{bad'])(
    'validates existing branch name %j with the git branch validator',
    (branchName) => {
      expect(
        parseCloudWorktreeCreateRequest({
          externalId: WORKTREE,
          checkout: { kind: 'existing-branch', branchName },
        }),
      ).toMatchObject({ ok: false, code: 'cloud-worktree-branch-invalid' });
    },
  );

  it('keeps the strict existing shape distinct from new-branch options', () => {
    for (const checkout of [
      { kind: 'existing-branch' },
      { kind: 'existing-branch', branchName: 'kept', baseBranch: 'main' },
      { kind: 'existing-branch', branchName: 'kept', newBranch: 'other' },
    ]) {
      expect(
        parseCloudWorktreeCreateRequest({ externalId: WORKTREE, checkout }),
      ).toMatchObject({ ok: false, code: 'cloud-worktree-request-invalid' });
    }
  });

  it('preserves the normalized legacy new-branch shape', () => {
    expect(
      parseCloudWorktreeCreateRequest({
        externalId: WORKTREE,
        label: '  Task  ',
        checkout: {
          kind: 'new-branch',
          branchName: 'fresh',
          baseBranch: 'main',
        },
      }),
    ).toEqual({
      ok: true,
      value: {
        externalId: WORKTREE,
        label: 'Task',
        checkout: {
          kind: 'new-branch',
          branchName: 'fresh',
          baseBranch: 'main',
        },
      },
    });
  });

  it('round-trips a holding worktree ID through construction and response parsing', () => {
    const error = new CloudWorktreeError('cloud-worktree-branch-checked-out', {
      details: { existingWorktreeId: WORKTREE },
    });
    expect(error.status).toBe(409);
    expect(error.retryable).toBe(false);
    expect(error.message).not.toMatch(/cloud/i);
    expect(error.details).toEqual({ existingWorktreeId: WORKTREE });
    const body = JSON.parse(JSON.stringify(toCloudWorktreeErrorBody(error)));
    expect(readCloudWorktreeErrorBody(body, 409)).toEqual({
      code: 'cloud-worktree-branch-checked-out',
      retryable: false,
      details: { existingWorktreeId: WORKTREE },
    });
    expect(readCloudWorktreeErrorBody(body, 400)).toBeNull();
  });

  it('serializes the holding ID in the real HTTP refusal response', async () => {
    const response = cloudWorktreeErrorResponse(
      new CloudWorktreeError('cloud-worktree-branch-checked-out', {
        details: { existingWorktreeId: WORKTREE },
      }),
    );
    expect(response.status).toBe(409);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('X-Test-Error-Code')).toBe(
      'cloud-worktree-branch-checked-out',
    );
    expect(readCloudWorktreeErrorBody(await response.json(), 409)).toEqual({
      code: 'cloud-worktree-branch-checked-out',
      retryable: false,
      details: { existingWorktreeId: WORKTREE },
    });
  });

  it.each(['bad-id', '10000000-0000-4000-8000-00000000000A', 4, null])(
    'drops malformed holding worktree ID %j',
    (existingWorktreeId) => {
      expect(readCloudWorktreeErrorDetails({ existingWorktreeId })).toBeNull();
      expect(
        readCloudWorktreeErrorDetails({ existingWorktreeId, reason: 'held' }),
      ).toEqual({ reason: 'held' });
    },
  );

  it('drops a malformed holding ID at construction and serialization boundaries', () => {
    const error = new CloudWorktreeError('cloud-worktree-branch-checked-out', {
      details: { existingWorktreeId: 'not-a-uuid' },
    });
    expect(error.details).toBeNull();
    expect(toCloudWorktreeErrorBody(error)).not.toHaveProperty('error.details');
    expect(
      readCloudWorktreeErrorBody({
        error: {
          code: 'cloud-worktree-branch-checked-out',
          details: { existingWorktreeId: 'not-a-uuid' },
        },
      }),
    ).toMatchObject({ details: null });
  });
});
