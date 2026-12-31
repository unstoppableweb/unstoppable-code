import { DESKTOP_INSTRUCTION_DEFINITIONS } from '../desktop-instruction-definitions';
import * as daemonOwner from '../electron-daemon-owner';
import { createWorkerAgentAdapter } from '../worker-agent-adapter';

function turnOperations(map: object): string[] {
  return Object.keys(map)
    .filter((name) => name.startsWith('worker.agent.turn.'))
    .sort();
}

export function registerMainAgentTurnOperationsSuite(): void {
  describe('the turn operations main defines and serves (CAN-9909)', () => {
    it('main defines and serves none, and still passes on sub-agent runs', () => {
      const { instructions } = createWorkerAgentAdapter({});
      for (const map of [DESKTOP_INSTRUCTION_DEFINITIONS, instructions]) {
        expect(turnOperations(map)).toEqual([]);
        expect(Object.keys(map)).toContain('worker.agent.subagent.run');
      }
    });

    it('the daemon owner connection defines no turn operation', () => {
      const { queries, instructions, streams } =
        daemonOwner.ELECTRON_DAEMON_OWNER_DEFINITIONS;
      expect(turnOperations(queries)).toEqual([]);
      expect(turnOperations(instructions)).toEqual([]);
      expect(turnOperations(streams)).toEqual([]);
      expect(Object.keys(instructions)).toContain('worker.agent.subagent.run');
    });
  });
}
