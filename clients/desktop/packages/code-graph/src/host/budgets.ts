import { availableParallelism, totalmem } from 'node:os';

export type CodeGraphHostKind = 'build' | 'read' | 'fingerprint';

export interface CodeGraphHostBudget {
  readonly heapMb: number;
  readonly rssMb: number;
}

export interface CodeGraphHostBudgetFacts {
  readonly totalMemoryBytes: number;
}

const MEBIBYTE = 1024 * 1024;

export const CODE_GRAPH_HOST_BUDGETS: Readonly<
  Record<CodeGraphHostKind, CodeGraphHostBudget>
> = Object.freeze({
  build: Object.freeze({ heapMb: 10240, rssMb: 14336 }),
  read: Object.freeze({ heapMb: 2048, rssMb: 3072 }),
  fingerprint: Object.freeze({ heapMb: 512, rssMb: 1024 }),
});

const MAX_MACHINE_SHARE = 0.75;
const MIN_READ_HOSTS = 4;
const MAX_READ_HOSTS = 8;
const CPUS_PER_READ_HOST = 2;
const READ_HOSTS_PROCESS_SHARE = 0.25;

export interface CodeGraphMachineSize extends CodeGraphHostBudgetFacts {
  readonly cpuCount: number;
}

export function codeGraphReadHostCap(
  machine: CodeGraphMachineSize = {
    cpuCount: availableParallelism(),
    totalMemoryBytes: totalmem(),
  },
): number {
  const byMemory = Math.floor(
    (machine.totalMemoryBytes * READ_HOSTS_PROCESS_SHARE) /
      (CODE_GRAPH_HOST_BUDGETS.read.rssMb * MEBIBYTE),
  );
  const byCpu = Math.floor(machine.cpuCount / CPUS_PER_READ_HOST);
  return Math.max(MIN_READ_HOSTS, Math.min(MAX_READ_HOSTS, byCpu, byMemory));
}

export function codeGraphHostBudget(
  kind: CodeGraphHostKind,
  facts: CodeGraphHostBudgetFacts,
): CodeGraphHostBudget {
  const nominal = CODE_GRAPH_HOST_BUDGETS[kind];
  const machineMb = Math.floor(
    (facts.totalMemoryBytes * MAX_MACHINE_SHARE) / MEBIBYTE,
  );
  const rssMb = Math.max(1, Math.min(nominal.rssMb, machineMb));
  return { heapMb: Math.min(nominal.heapMb, rssMb), rssMb };
}
