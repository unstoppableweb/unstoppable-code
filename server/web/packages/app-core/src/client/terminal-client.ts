import type {
  DomainEventMap,
  DomainEventName,
  SubscriptionFilter,
  Unsubscribe,
} from '../events/domain-events';
import type {
  CommandMap,
  CommandName,
  QueryMap,
  QueryName,
} from './canopy-client';

export type TerminalQueryName = Extract<QueryName, `terminal.${string}`>;

export type TerminalCommandName = Extract<CommandName, `terminal.${string}`>;

export type TerminalEventName = Extract<DomainEventName, `terminal.${string}`>;

export interface TerminalClient {
  query<K extends TerminalQueryName>(
    name: K,
    args: QueryMap[K]['args'],
  ): Promise<QueryMap[K]['result']>;

  command<K extends TerminalCommandName>(
    name: K,
    args: CommandMap[K]['args'],
  ): Promise<CommandMap[K]['result']>;

  subscribe<K extends TerminalEventName>(
    name: K,
    handler: (event: DomainEventMap[K]) => void,
    filter?: SubscriptionFilter,
  ): Unsubscribe;
}
