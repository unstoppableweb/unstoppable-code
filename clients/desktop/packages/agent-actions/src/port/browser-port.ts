import type { BrowserDispatchAction } from '../families/browser';
import type {
  AgentActionCall,
  AgentActionDispatchOutput,
} from '../surface/family';

export interface AgentBrowserPort<H> {
  dispatch(
    action: BrowserDispatchAction,
    call: AgentActionCall<H>,
  ): Promise<AgentActionDispatchOutput>;
}
