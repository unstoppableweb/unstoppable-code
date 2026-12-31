'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { HarnessCopilotRepairClient } from '@canopy/app-core';
import type {
  HarnessCopilotRepair,
  HarnessCopilotRepairCheck,
  HarnessCopilotRepairFailure,
} from '@canopy/protocol/remote-control/harness-setup';
import { ConfirmDialog } from '@canopy/ui-shared/components';

const RESTART = 'restart-background-service';
const TAKE_OVER = 'take-over-background-service';

interface RepairNames {
  readonly appName: string;
  readonly cliName: string;
}

interface RepairCopy {
  readonly action: string;
  readonly title: string;
  readonly message: (names: RepairNames) => string;
  readonly busy: string;
  readonly failed: (names: RepairNames) => string;
}

const REPAIR_COPY: Readonly<Record<HarnessCopilotRepair, RepairCopy>> = {
  [RESTART]: {
    action: 'Restart background service',
    title: 'Restart background service?',
    message: () =>
      'Open terminals will close, and commands running in them will stop. Running chats and workflows may stop too.',
    busy: 'Restarting…',
    failed: ({ appName }) =>
      `Couldn't restart the background service. Restart ${appName}, then try again.`,
  },
  [TAKE_OVER]: {
    action: 'Take over background service',
    title: 'Take over background service?',
    message: ({ appName }) =>
      `Copilot will use ${appName}'s connection. The CLI keeps running.`,
    busy: 'Taking over…',
    failed: ({ appName }) =>
      `Couldn't take over the background service. Restart ${appName}, then try again.`,
  },
};

const OUTCOME_COPY: Readonly<
  Record<HarnessCopilotRepairFailure, (names: RepairNames) => string>
> = {
  service_managed: ({ cliName }) =>
    `Copilot can't connect through a background service installed with "${cliName} service install". Run "${cliName} service remove", then connect Copilot. Scheduled work then stops running while nobody is logged in. If you install the service again without --vault-key-file, Copilot can't be used through it.`,
  another_app_owns: () =>
    'Another app is using the background service. Quit that app, then try again.',
  claim_unavailable: () =>
    "Couldn't take over the background service from the CLI. Quit the CLI, then try again.",
  setup_running: () =>
    'Copilot setup is still running. Finish or cancel it, then try again.',
  not_allowed_now: ({ appName }) =>
    `The background service can't be changed right now. Restart ${appName}, then try again.`,
  did_not_stop: () =>
    "The background service didn't stop. Try again, or quit the CLI first.",
  lost_race: () =>
    'The CLI started the background service again. Quit the CLI, then try again.',
  did_not_start: ({ appName }) =>
    `Couldn't connect to the background service. Restart ${appName}, then try again.`,
};

interface Offer {
  readonly repair: HarnessCopilotRepair;
  readonly check: HarnessCopilotRepairCheck;
}

async function findOffer(
  repairs: HarnessCopilotRepairClient,
  refused: HarnessCopilotRepair,
  signsIn: boolean,
): Promise<Offer | null> {
  const wanted: readonly HarnessCopilotRepair[] =
    signsIn && refused === TAKE_OVER
      ? [RESTART, TAKE_OVER]
      : [signsIn ? RESTART : refused];
  for (const repair of wanted) {
    const check = await repairs.check(repair);
    if (check.kind !== 'refused' || check.outcome !== 'service_managed')
      return { repair, check };
  }
  return null;
}

export interface CopilotServiceRefusal {
  readonly repair?: HarnessCopilotRepair;
}

export interface CopilotServiceRepairAction {
  readonly label: string;
  readonly busy: boolean;
  readonly run: () => void;
}

export interface CopilotServiceRepairState {
  readonly message?: string;
  readonly action?: CopilotServiceRepairAction;
  readonly checking: boolean;
  readonly active: boolean;
  readonly dialog: ReactNode;
}

export function useCopilotServiceRepair({
  repairs,
  refusal,
  signsIn,
  appName,
  cliName,
  reportError,
  onAsk,
  onRepaired,
  outlivesSurface,
  ownerDocument,
}: RepairNames & {
  readonly repairs: HarnessCopilotRepairClient | undefined;
  readonly refusal: CopilotServiceRefusal | null | undefined;
  readonly signsIn: boolean;
  readonly reportError: (cause: unknown) => void;
  readonly onAsk?: () => void;
  readonly ownerDocument?: Document;
  readonly onRepaired: (repair: HarnessCopilotRepair) => void;
  readonly outlivesSurface?: {
    readonly showFailure: (message: string) => void;
  };
}): CopilotServiceRepairState {
  const names = { appName, cliName };
  const [answer, setAnswer] = useState<{
    readonly refusal: CopilotServiceRefusal;
    readonly offer: Offer | null;
    readonly asked: boolean;
  } | null>(null);
  const [asking, setAsking] = useState<{
    readonly refusal: CopilotServiceRefusal;
    readonly repair: HarnessCopilotRepair;
    readonly onRepaired: (repair: HarnessCopilotRepair) => void;
    readonly running: boolean;
    readonly problem?: string;
  } | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const mounted = useRef(true);
  const reportRef = useRef(reportError);
  reportRef.current = reportError;
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  const refused = refusal?.repair;
  const offerFor = async (
    client: HarnessCopilotRepairClient,
    needed: HarnessCopilotRepair,
  ): Promise<Offer | null> => {
    try {
      return await findOffer(client, needed, signsIn);
    } catch (cause) {
      reportRef.current(cause);
      return {
        repair: signsIn ? RESTART : needed,
        check: { kind: 'confirm' },
      };
    }
  };
  const offerRef = useRef(offerFor);
  offerRef.current = offerFor;
  useEffect(() => {
    if (!repairs || !refusal || refused === undefined) return undefined;
    let current = true;
    void offerRef.current(repairs, refused).then((offer) => {
      if (current) setAnswer({ refusal, offer, asked: false });
    });
    return (): void => {
      current = false;
    };
  }, [repairs, refusal, refused, signsIn]);

  const known = refusal && answer?.refusal === refusal ? answer : null;
  const offer = known?.offer;

  const ask = (repair: HarnessCopilotRepair): void => {
    if (!refusal) return;
    onAsk?.();
    setAsking({ refusal, repair, onRepaired, running: false });
  };
  const follow = (next: Offer): void => {
    if (next.check.kind === 'confirm') ask(next.repair);
    else if (next.check.kind === 'clear') onRepaired(next.repair);
  };
  const start = async (): Promise<void> => {
    if (!repairs || !refusal || refused === undefined || !offer || rechecking)
      return;
    if (offer.check.kind !== 'refused') {
      follow(offer);
      return;
    }
    setRechecking(true);
    const next = await offerFor(repairs, refused);
    setRechecking(false);
    if (!mounted.current) return;
    setAnswer((now) =>
      now?.refusal === refusal ? { ...now, offer: next, asked: true } : now,
    );
    if (next) follow(next);
  };
  const confirm = async (): Promise<void> => {
    if (!repairs || !asking || asking.running) return;
    const { repair } = asking;
    setAsking({ ...asking, running: true, problem: undefined });
    const outcome = await repairs.run(repair).catch((cause: unknown) => {
      reportRef.current(cause);
      return null;
    });
    if (outcome === 'done') {
      setAsking(null);
      asking.onRepaired(repair);
      return;
    }
    const problem =
      outcome === null
        ? REPAIR_COPY[repair].failed(names)
        : OUTCOME_COPY[outcome](names);
    if (!mounted.current || outcome === 'service_managed')
      outlivesSurface?.showFailure(problem);
    if (outcome === 'service_managed') {
      setAsking(null);
      const next: Offer | null =
        asking.refusal.repair === TAKE_OVER && repair === RESTART
          ? { repair: TAKE_OVER, check: { kind: 'confirm' } }
          : null;
      setAnswer((now) =>
        now?.refusal === asking.refusal
          ? { ...now, offer: next, asked: true }
          : now,
      );
    } else {
      setAsking({ ...asking, running: false, problem });
    }
  };

  const blocked = offer?.check.kind === 'refused' ? offer.check.outcome : null;
  const message =
    known?.offer === null
      ? OUTCOME_COPY.service_managed(names)
      : blocked !== null && (known?.asked || blocked === 'another_app_owns')
        ? OUTCOME_COPY[blocked](names)
        : undefined;
  const copy = asking ? REPAIR_COPY[asking.repair] : null;
  return {
    ...(message === undefined ? {} : { message }),
    ...(offer
      ? {
          action: {
            label: REPAIR_COPY[offer.repair].action,
            busy: rechecking,
            run: (): void => {
              void start();
            },
          },
        }
      : {}),
    checking: repairs !== undefined && refused !== undefined && known === null,
    active: asking !== null || rechecking,
    dialog:
      asking && copy ? (
        <ConfirmDialog
          title={copy.title}
          message={copy.message(names)}
          confirmLabel={copy.action}
          busyLabel={copy.busy}
          busy={asking.running}
          focusCancel={asking.repair === RESTART}
          errorMessage={asking.problem}
          errorSource="copilot-service-repair"
          onConfirm={(): void => {
            void confirm();
          }}
          onCancel={(): void => setAsking(null)}
          dataTestId="copilot-service-repair-dialog"
          ownerDocument={ownerDocument}
        />
      ) : null,
  };
}
