import 'server-only';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';

const ISSUER = 'https://token.actions.githubusercontent.com';
const keys = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks`), {
  timeoutDuration: 3_000,
});

interface ReleaseNotesWorkflowConfig {
  readonly audience: string;
  /** `owner/name` of the repository whose workflows may write notes. */
  readonly repository: string;
  readonly repositoryId: string;
  readonly repositoryOwnerId: string;
}

/**
 * The trusted release workflow (CAN-7958): the OIDC audience and the
 * repository, read from the environment with no code default. Helm sets
 * them; unset means no workflow is trusted and every write answers 401.
 */
function releaseNotesWorkflowConfig(): ReleaseNotesWorkflowConfig {
  const audience = process.env.CANOPY_RELEASE_NOTES_OIDC_AUDIENCE?.trim();
  const repository = process.env.CANOPY_RELEASE_NOTES_REPOSITORY?.trim();
  const repositoryId = process.env.CANOPY_RELEASE_NOTES_REPOSITORY_ID?.trim();
  const repositoryOwnerId =
    process.env.CANOPY_RELEASE_NOTES_REPOSITORY_OWNER_ID?.trim();
  if (!audience || !repository || !repositoryId || !repositoryOwnerId) {
    throw new Error('Release notes workflow identity is not configured');
  }
  return { audience, repository, repositoryId, repositoryOwnerId };
}

export function releaseNotesWorkflowIdentity(
  payload: JWTPayload,
  operation: 'approve' | 'release' | 'draft',
): string {
  const { repository, repositoryId, repositoryOwnerId } =
    releaseNotesWorkflowConfig();
  const workflowMatches = (name: string, ref: string) =>
    payload.ref === ref &&
    payload.workflow_ref === `${repository}/.github/workflows/${name}@${ref}`;
  const standalone = (name: string) =>
    workflowMatches(name, 'refs/heads/main') &&
    (payload.job_workflow_ref === undefined ||
      payload.job_workflow_ref === payload.workflow_ref);
  const trustedWorkflow =
    operation === 'draft'
      ? standalone('draft-release-notes.yml') ||
        (workflowMatches(
          'create-release-candidate.yml',
          'refs/heads/develop',
        ) &&
          payload.job_workflow_ref ===
            `${repository}/.github/workflows/draft-release-notes.yml@refs/heads/develop`)
      : standalone(
          operation === 'approve' ? 'publish-release-notes.yml' : 'release.yml',
        );
  if (
    payload.repository_id !== repositoryId ||
    payload.repository_owner_id !== repositoryOwnerId ||
    payload.repository !== repository ||
    payload.event_name !== 'workflow_dispatch' ||
    !trustedWorkflow ||
    typeof payload.run_id !== 'string' ||
    !/^\d+$/.test(payload.run_id) ||
    typeof payload.run_attempt !== 'string' ||
    !/^\d+$/.test(payload.run_attempt)
  ) {
    throw new Error('Unauthorized release workflow');
  }
  return `${payload.run_id}/${payload.run_attempt}`;
}

export async function authorizeReleaseNotes(
  request: Request,
  operation: 'approve' | 'release' | 'draft',
): Promise<string> {
  const header = request.headers.get('authorization');
  if (!header?.startsWith('Bearer ') || header.length > 16_384)
    throw new Error('Missing workflow identity');
  const { audience } = releaseNotesWorkflowConfig();
  const { payload } = await jwtVerify(header.slice(7), keys, {
    issuer: ISSUER,
    audience,
    algorithms: ['RS256'],
    requiredClaims: ['exp', 'iat', 'nbf', 'sub'],
    maxTokenAge: '10m',
  });
  return releaseNotesWorkflowIdentity(payload, operation);
}
