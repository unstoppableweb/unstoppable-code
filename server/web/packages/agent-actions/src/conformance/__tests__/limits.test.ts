import { createInMemoryAgentActionLimits } from '../../limits';
import { runAgentActionLimitsConformance } from '../limits';

describe('in-memory limits port', () => {
  runAgentActionLimitsConformance({ describe, it }, (limits) =>
    createInMemoryAgentActionLimits({ limits }),
  );
});
