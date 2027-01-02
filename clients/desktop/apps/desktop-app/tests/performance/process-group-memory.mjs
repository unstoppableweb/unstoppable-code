import { readdir, readFile, readlink } from 'node:fs/promises';

const SAMPLE_INTERVAL_MS = 5_000;
const EXITED_PROCESS_ERRORS = new Set(['ENOENT', 'ESRCH']);

async function readProcessEntry(read) {
  try {
    return { status: 'read', text: String(await read()) };
  } catch (error) {
    if (EXITED_PROCESS_ERRORS.has(error?.code))
      return { status: 'exited', text: '' };
    if (error?.code === 'EACCES') return { status: 'denied', text: '' };
    throw error;
  }
}

async function readProcess(pid) {
  const root = `/proc/${pid}`;
  const [stat, commandLine, environment, cwd] = await Promise.all([
    readProcessEntry(() => readFile(`${root}/stat`)),
    readProcessEntry(() => readFile(`${root}/cmdline`)),
    readProcessEntry(() => readFile(`${root}/environ`)),
    readProcessEntry(() => readlink(`${root}/cwd`)),
  ]);
  return {
    pid,
    parentPid: stat.text.slice(stat.text.lastIndexOf(')') + 2).split(' ')[1],
    commandLine: commandLine.text,
    texts: [commandLine.text, environment.text, cwd.text],
    denied: [commandLine, environment, cwd].some(
      ({ status }) => status === 'denied',
    ),
    exited: stat.status === 'exited',
  };
}

function appProcesses(processes, marker) {
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const isMarked = ({ texts }) => texts.some((text) => text.includes(marker));
  const hasMarkedAncestor = (entry) => {
    const seen = new Set();
    let parent = byPid.get(entry.parentPid);
    while (parent && !seen.has(parent.pid)) {
      if (isMarked(parent)) return true;
      seen.add(parent.pid);
      parent = byPid.get(parent.parentPid);
    }
    return false;
  };
  return processes.filter(
    (entry) =>
      (isMarked(entry) || (entry.denied && hasMarkedAncestor(entry))) &&
      !entry.commandLine
        .split('\0')
        .some((arg) => arg.endsWith('/process-tree-supervisor.mjs')),
  );
}

export function processGroup(commandLine) {
  const parts = commandLine.split('\0').filter(Boolean);
  const [executable = '', ...args] =
    parts.length === 1 ? parts[0].split(/ (?=--)/) : parts;
  const type = args.find((arg) => arg.startsWith('--type='));
  if (type) return `electron-${type.slice('--type='.length).trim()}`;
  if (commandLine.includes('fake-codex-app-server')) return 'codex';
  const name = executable.split('/').at(-1);
  if (name === 'claude') return 'claude';
  if (name.endsWith('d') && executable.includes('core-daemon')) return 'daemon';
  if (name === 'electron') return 'electron-main';
  return 'other';
}

function rollupMb(rollup, field) {
  const match = new RegExp(`^${field}:\\s+(\\d+) kB$`, 'm').exec(rollup);
  return match ? Number(match[1]) / 1_024 : 0;
}

export async function readProcessGroupMemory(marker) {
  const groups = {};
  const pids = (await readdir('/proc')).filter((entry) => /^\d+$/.test(entry));
  const processes = await Promise.all(pids.map(readProcess));
  let exitedDuringSample = processes.filter(({ exited }) => exited).length;
  await Promise.all(
    appProcesses(processes, marker).map(async ({ pid, commandLine }) => {
      const { status, text: rollup } = await readProcessEntry(() =>
        readFile(`/proc/${pid}/smaps_rollup`),
      );
      if (status === 'exited') {
        exitedDuringSample += 1;
        return;
      }
      const group = (groups[processGroup(commandLine)] ??= {
        processes: 0,
        unreadable: 0,
        rssMb: 0,
        pssMb: 0,
        privateMb: 0,
      });
      group.processes += 1;
      if (status === 'denied') {
        group.unreadable += 1;
        return;
      }
      group.rssMb += rollupMb(rollup, 'Rss');
      group.pssMb += rollupMb(rollup, 'Pss');
      group.privateMb +=
        rollupMb(rollup, 'Private_Clean') + rollupMb(rollup, 'Private_Dirty');
    }),
  );
  return { groups, exitedDuringSample };
}

const totalPssMb = (groups) =>
  Object.values(groups).reduce((total, group) => total + group.pssMb, 0);

export function watchProcessGroupMemory(marker) {
  if (process.platform !== 'linux') {
    return { finish: async () => null, cancel: () => undefined };
  }
  const startedAt = performance.now();
  const samples = [];
  let failure = null;
  let reading = Promise.resolve();
  const sample = () => {
    reading = reading
      .then(async () => {
        const { groups, exitedDuringSample } =
          await readProcessGroupMemory(marker);
        samples.push({
          elapsedMs: performance.now() - startedAt,
          totalPssMb: totalPssMb(groups),
          exitedDuringSample,
          groups,
        });
      })
      .catch((error) => {
        failure ??= error;
      });
    return reading;
  };
  const timer = setInterval(() => void sample(), SAMPLE_INTERVAL_MS);
  void sample();
  const cancel = () => clearInterval(timer);
  return {
    cancel,
    async finish() {
      cancel();
      await sample();
      return {
        complete:
          failure === null &&
          samples.every(({ groups }) =>
            Object.values(groups).every(({ unreadable }) => unreadable === 0),
          ),
        ...(failure ? { error: String(failure) } : {}),
        peak: samples.reduce(
          (highest, next) =>
            next.totalPssMb > highest.totalPssMb ? next : highest,
          samples[0],
        ),
        final: samples.at(-1),
        samples,
      };
    },
  };
}
