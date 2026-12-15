// ---------------------------------------------------------------------------
// Web core "All projects" accounts (CAN-7661).
//
// `core.integration.mcpAccount.claimScope` saves which of the caller's own
// accounts every project of a scope should use, and `releaseScope` ends that
// for new projects; `scopeProjects` is what the Projects editor shows of it
// (CAN-8553). Keyed, so a retry after a lost reply answers as the first
// call did. The desktop core does not serve them; the desktop's main window
// reaches them here through main's relay. Projects then take the account; the
// connections cron reaches the rest.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_INSTRUCTION_DEFINITIONS,
  CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core/core/integration/mcp-scope-claims';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  refuse,
  type WebCoreDomainOperation,
  type WebCoreError,
} from '@/lib/web-core/operations';
import type { McpScopeClaimError } from '@/lib/mcp-connections/scope-accounts';

const CLAIM = 'core.integration.mcpAccount.claimScope';
const claimDefinition =
  CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_INSTRUCTION_DEFINITIONS[CLAIM];
const RELEASE = 'core.integration.mcpAccount.releaseScope';
const releaseDefinition =
  CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_INSTRUCTION_DEFINITIONS[RELEASE];
const READ = 'core.integration.mcpAccount.scopeProjects';
const readDefinition =
  CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_QUERY_DEFINITIONS[READ];

/** A person's own choice: never an agent, a run or a guest acting for them. */
function chosenInPerson(session: WebCoreSession): boolean {
  return (
    !session.user.isAnonymous &&
    (session.auth.kind === 'browser' || session.auth.kind === 'desktop-key')
  );
}

function refusalOf(error: McpScopeClaimError): WebCoreError {
  switch (error.code) {
    case 'notFound':
      return refuse('not_found', 'That account was not found.', {
        code: 'core.integration.mcpAccount.notFound',
      });
    case 'accountUnusable':
      return refuse(
        'failed_precondition',
        'That account is turned off or signed out.',
        { code: 'core.integration.mcpAccount.accountUnusable' },
      );
    case 'scopeUnavailable':
      return refuse('permission_denied', 'That organization is unavailable.', {
        code: 'core.integration.mcpAccount.scopeUnavailable',
      });
    case 'projectNotInScope':
      return refuse(
        'failed_precondition',
        'A project to leave out is not in this scope.',
        { code: 'core.integration.mcpAccount.projectNotInScope' },
      );
    case 'scopeChanged':
      return refuse('conflict', 'The account for all projects changed.', {
        code: 'core.integration.mcpAccount.scopeChanged',
        details: { current: error.current && { ...error.current } },
      });
  }
}

export const WEB_CORE_MCP_SCOPE_ACCOUNT_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  [CLAIM]: defineWebCoreOperation(
    CLAIM,
    claimDefinition,
    async ({ session, params }) => {
      const [
        { claimMcpScopeAccount, McpScopeClaimError },
        { fillMcpScopeProjects },
        idempotency,
      ] = await Promise.all([
        import('@/lib/mcp-connections/scope-accounts'),
        import('@/lib/mcp-connections/scope-fill'),
        import('@/lib/web-core/idempotency'),
      ]);
      try {
        const claimed = await idempotency.withTransactionalIdempotency(
          session,
          { name: CLAIM, result: claimDefinition.result },
          params._meta.idempotencyKey,
          params,
          (tx) => claimMcpScopeAccount(tx, session.user.id, params),
        );
        await fillMcpScopeProjects({
          userId: session.user.id,
          claimId: claimed.claimId,
        });
        return claimed;
      } catch (error) {
        if (error instanceof McpScopeClaimError) throw refusalOf(error);
        throw error;
      }
    },
    chosenInPerson,
  ),
  [RELEASE]: defineWebCoreOperation(
    RELEASE,
    releaseDefinition,
    async ({ session, params }) => {
      const [{ releaseMcpScopeAccount, McpScopeClaimError }, idempotency] =
        await Promise.all([
          import('@/lib/mcp-connections/scope-accounts'),
          import('@/lib/web-core/idempotency'),
        ]);
      try {
        return await idempotency.withTransactionalIdempotency(
          session,
          { name: RELEASE, result: releaseDefinition.result },
          params._meta.idempotencyKey,
          params,
          (tx) => releaseMcpScopeAccount(tx, session.user.id, params),
        );
      } catch (error) {
        if (error instanceof McpScopeClaimError) throw refusalOf(error);
        throw error;
      }
    },
    chosenInPerson,
  ),
  [READ]: defineWebCoreOperation(
    READ,
    readDefinition,
    async ({ session, params }) => {
      const { readMcpScopeProjects, McpScopeClaimError } =
        await import('@/lib/mcp-connections/scope-accounts');
      try {
        return await readMcpScopeProjects(session.user.id, params);
      } catch (error) {
        if (error instanceof McpScopeClaimError) throw refusalOf(error);
        throw error;
      }
    },
    chosenInPerson,
  ),
};
