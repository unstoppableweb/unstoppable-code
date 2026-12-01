import { buildAgentActionConformanceGolden } from '../golden';
import golden from '../golden/surface.json';

describe('agent action golden surface', () => {
  it('matches the reference host; run `npm run agent-actions:golden` after an intended change', () => {
    expect(golden).toEqual(buildAgentActionConformanceGolden());
  });
});
