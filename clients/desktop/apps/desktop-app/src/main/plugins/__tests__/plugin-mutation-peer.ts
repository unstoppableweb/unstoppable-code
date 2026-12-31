import { PluginMutationQueue } from '../../../../../core-daemon/src/plugin-mutation';
import type * as Route from '../../lib/daemon-plugin-mutation-route';

/** Real daemon FIFO and desktop ticket lifecycle for suites without a socket. */
export function pluginMutationPeer(): Pick<
  typeof Route,
  'runDaemonPluginMutation'
> {
  const { withPluginMutationTicket } = jest.requireActual<typeof Route>(
    '../../lib/daemon-plugin-mutation-route',
  );
  const queue = new PluginMutationQueue();
  const controller = new AbortController();
  return {
    runDaemonPluginMutation: (operation) =>
      withPluginMutationTicket(
        (params) => queue.request('desktop', params, controller.signal),
        async (confirm) => {
          await confirm();
          return operation();
        },
      ),
  };
}
