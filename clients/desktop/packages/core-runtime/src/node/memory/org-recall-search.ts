import type {
  MemoryDeliveredRequest,
  MemoryDeliveredResponse,
  MemoryDeliveryOutcome,
  MemoryDropReason,
  MemorySearchDiagnostics,
  MemorySearchFact,
  MemorySearchRequest,
  MemorySearchResponse,
} from '@canopy/protocol/memory';

export const CLIENT_FETCH_TIMEOUT_MS = 4_000;

const ACK_TIMEOUT_MS = 4_000;

export interface OrgMemoryFetchResult {
  organizationExternalId: string;
  searchId?: string;
  renderedBlock: string;
  facts: MemorySearchFact[];
}

export interface OrgMemoryFetchAttempt {
  result: OrgMemoryFetchResult | null;
  factCount: number;
  diagnostics?: MemorySearchDiagnostics;
  responseReceived: boolean;
}

export const MEMORY_BREAKER_THRESHOLD = 3;
export const MEMORY_BREAKER_COOLDOWN_MS = 5 * 60_000;

const BREAKER_SHORT_CIRCUIT: OrgMemoryFetchAttempt = {
  result: null,
  factCount: 0,
  responseReceived: false,
};

export const ACK_RETRY_BASE_DELAY_MS = 30_000;
export const ACK_RETRY_JITTER_MS = 5_000;

export interface OrgMemoryDeliveryAckDetails {
  outcome?: MemoryDeliveryOutcome;
  dropReason?: MemoryDropReason;
  clientElapsedMs?: number;
  clientChatId?: string;
}

export interface OrgMemorySearchPorts {
  isAllowed(organizationExternalId: string): Promise<boolean>;
  postSearch(
    body: MemorySearchRequest,
    timeoutMs: number,
  ): Promise<MemorySearchResponse>;
  postDelivered(
    body: MemoryDeliveredRequest,
    timeoutMs: number,
  ): Promise<MemoryDeliveredResponse>;
  later(work: () => void, delayMs: number): void;
  onFailure(error: unknown): void;
}

export interface OrgMemorySearchClient {
  readonly search: (
    organizationExternalId: string,
    queryText: string,
    debug: boolean,
    lexicalQuery?: string,
  ) => Promise<OrgMemoryFetchAttempt>;
  readonly acknowledge: (
    organizationExternalId: string,
    searchId: string,
    details?: OrgMemoryDeliveryAckDetails,
  ) => Promise<void>;
}

export function createOrgMemorySearchClient(
  ports: OrgMemorySearchPorts,
): OrgMemorySearchClient {
  let breakerConsecutiveFailures = 0;
  let breakerOpenedAt: number | null = null;
  let breakerProbeInFlight = false;

  function noteBreakerNetworkSuccess(): void {
    breakerConsecutiveFailures = 0;
    breakerOpenedAt = null;
  }

  function noteBreakerNetworkFailure(probing: boolean): void {
    if (probing) {
      breakerOpenedAt = Date.now();
      return;
    }
    breakerConsecutiveFailures += 1;
    if (breakerConsecutiveFailures >= MEMORY_BREAKER_THRESHOLD) {
      breakerConsecutiveFailures = 0;
      breakerOpenedAt = Date.now();
    }
  }

  async function search(
    organizationExternalId: string,
    queryText: string,
    debug: boolean,
    lexicalQuery?: string,
  ): Promise<OrgMemoryFetchAttempt> {
    let probing = false;
    if (breakerOpenedAt !== null) {
      const coolingDown =
        Date.now() - breakerOpenedAt < MEMORY_BREAKER_COOLDOWN_MS;
      if (coolingDown || breakerProbeInFlight) {
        return { ...BREAKER_SHORT_CIRCUIT };
      }
      probing = true;
      breakerProbeInFlight = true;
    }
    let networkAttempted = false;
    try {
      if (!(await ports.isAllowed(organizationExternalId))) {
        return { result: null, factCount: 0, responseReceived: false };
      }

      const trimmedLexicalQuery = lexicalQuery?.trim() ?? '';
      const request: MemorySearchRequest = {
        organizationExternalId,
        query: queryText,
        ...(trimmedLexicalQuery.length > 0
          ? { lexicalQuery: trimmedLexicalQuery }
          : {}),
        ...(debug ? { debug: true } : {}),
      };
      networkAttempted = true;
      const response = await ports.postSearch(request, CLIENT_FETCH_TIMEOUT_MS);
      noteBreakerNetworkSuccess();
      const renderedBlock = response.renderedBlock;
      const facts = Array.isArray(response.facts) ? response.facts : [];
      return {
        result:
          renderedBlock && renderedBlock.trim().length > 0
            ? {
                organizationExternalId,
                ...(typeof response.searchId === 'string'
                  ? { searchId: response.searchId }
                  : {}),
                renderedBlock,
                facts,
              }
            : null,
        factCount: facts.length,
        ...(response.diagnostics ? { diagnostics: response.diagnostics } : {}),
        responseReceived: true,
      };
    } catch (error) {
      ports.onFailure(error);
      if (networkAttempted) {
        noteBreakerNetworkFailure(probing);
      }
      return { result: null, factCount: 0, responseReceived: false };
    } finally {
      if (probing) {
        breakerProbeInFlight = false;
      }
    }
  }

  async function acknowledge(
    organizationExternalId: string,
    searchId: string,
    details?: OrgMemoryDeliveryAckDetails,
  ): Promise<void> {
    await sendAck(organizationExternalId, searchId, details, true);
  }

  async function sendAck(
    organizationExternalId: string,
    searchId: string,
    details: OrgMemoryDeliveryAckDetails | undefined,
    allowRetry: boolean,
  ): Promise<void> {
    let networkAttempted = false;
    try {
      if (!(await ports.isAllowed(organizationExternalId))) {
        return;
      }
      const body: MemoryDeliveredRequest = {
        organizationExternalId,
        searchId,
        ...(details?.outcome !== undefined ? { outcome: details.outcome } : {}),
        ...(details?.dropReason !== undefined
          ? { dropReason: details.dropReason }
          : {}),
        ...(details?.clientElapsedMs !== undefined
          ? { clientElapsedMs: details.clientElapsedMs }
          : {}),
        ...(details?.clientChatId !== undefined
          ? { clientChatId: details.clientChatId }
          : {}),
      };
      networkAttempted = true;
      await ports.postDelivered(body, ACK_TIMEOUT_MS);
    } catch (error) {
      ports.onFailure(error);
      if (allowRetry && networkAttempted) {
        const delay =
          ACK_RETRY_BASE_DELAY_MS +
          Math.floor(Math.random() * ACK_RETRY_JITTER_MS);
        ports.later(() => {
          void sendAck(organizationExternalId, searchId, details, false);
        }, delay);
      }
    }
  }

  return { search, acknowledge };
}

export const MEMORY_RACE_FLOOR_MS = 500;

export const MEMORY_SLOW_ANSWERS_BEFORE_SHORT_WAIT = 3;

let slowAnswersInARow = 0;

export function resetOrgMemoryAnswerTimesForTest(): void {
  slowAnswersInARow = 0;
}

export function noteOrgMemoryAnswerTime(
  search: Promise<{ attempt: OrgMemoryFetchAttempt } | null>,
  dispatchStartedAt: number,
): void {
  void search.then(
    (prepared): void => {
      if (prepared === null) return;
      if (Date.now() - dispatchStartedAt > CLIENT_FETCH_TIMEOUT_MS) {
        slowAnswersInARow += 1;
      } else if (prepared.attempt.responseReceived) {
        slowAnswersInARow = 0;
      }
    },
    (): void => undefined,
  );
}

export function remainingMemoryBudgetMs(
  dispatchStartedAt: number,
  now = Date.now(),
): number {
  if (slowAnswersInARow >= MEMORY_SLOW_ANSWERS_BEFORE_SHORT_WAIT) {
    return MEMORY_RACE_FLOOR_MS;
  }
  return Math.min(
    CLIENT_FETCH_TIMEOUT_MS,
    Math.max(
      MEMORY_RACE_FLOOR_MS,
      CLIENT_FETCH_TIMEOUT_MS - (now - dispatchStartedAt),
    ),
  );
}
