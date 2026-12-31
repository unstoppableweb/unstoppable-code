import type { WorkerAgentTurnModelGatewayRequest } from '@canopy/protocol/canopy-core';
import type * as DaemonTurnModelGatewayModule from '../daemon-turn-model-gateway';

const REQUEST: WorkerAgentTurnModelGatewayRequest = {
  kind: 'owner.turn.modelGateway',
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
  provider: 'ollama',
  model: 'ollama-llama3.2:latest',
};
const OWNER = { kind: 'organization', organizationId: 'org-1' };

export function registerDaemonTurnModelGatewaySuite(): void {
  describe('an enforced AI gateway and a turn core-daemon runs (CAN-9905)', () => {
    const route = jest.fn();
    const owner = jest.fn();
    let module: typeof DaemonTurnModelGatewayModule;

    beforeEach(() => {
      route.mockReset();
      owner.mockReset().mockResolvedValue(OWNER);
      jest.doMock('../../lib/model-gateway-state', () => ({
        checkModelGatewayRoute: route,
      }));
      jest.doMock('../../agents/work-owner', () => ({
        resolveAiCreditsScopeOwner: owner,
      }));
      jest.isolateModules(() => {
        module = jest.requireActual('../daemon-turn-model-gateway');
      });
    });
    afterEach(() => {
      jest.dontMock('../../lib/model-gateway-state');
      jest.dontMock('../../agents/work-owner');
    });

    it("checks the chat's own work owner and answers with the app's words", async () => {
      const message = 'Use a model from your AI gateway to send this.';
      route.mockResolvedValueOnce({ ok: false, message });
      await expect(
        module.modelGatewayRefusalForDaemonTurn(REQUEST),
      ).resolves.toBe(message);
      expect(owner).toHaveBeenCalledWith({
        kind: 'work',
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        chatId: 'chat-1',
      });
      expect(route).toHaveBeenCalledWith(REQUEST.model, OWNER);
      route.mockResolvedValueOnce({ ok: true, orgRoute: false });
      await expect(
        module.modelGatewayRefusalForDaemonTurn(REQUEST),
      ).resolves.toBeNull();
    });

    it('never answers that a turn may start when the check itself fails', async () => {
      route.mockRejectedValue(new Error('Unreadable.'));
      await expect(
        module.modelGatewayRefusalForDaemonTurn(REQUEST),
      ).rejects.toThrow('Unreadable.');
    });
  });
}
