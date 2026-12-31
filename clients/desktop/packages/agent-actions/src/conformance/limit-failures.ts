import type {
  AgentActionLimitReservation,
  AgentActionLimitsPort,
} from '../limits';

export function createLimitCommitFailures(): {
  failNextCommit: () => void;
  wrap: (port: AgentActionLimitsPort) => AgentActionLimitsPort;
} {
  let failNext = false;
  return {
    failNextCommit: (): void => {
      failNext = true;
    },
    wrap: (port: AgentActionLimitsPort): AgentActionLimitsPort => ({
      reserve: async (request): Promise<AgentActionLimitReservation> => {
        const reservation = await port.reserve(request);
        if (!reservation.ok) return reservation;
        return {
          ok: true,
          ownerAttemptId: reservation.ownerAttemptId,
          commit: (): Promise<void> => {
            if (failNext) {
              failNext = false;
              return Promise.reject(
                new Error('The limits store did not record the commit.'),
              );
            }
            return reservation.commit();
          },
          markUncertain: () => reservation.markUncertain(),
          release: () => reservation.release(),
        };
      },
    }),
  };
}
