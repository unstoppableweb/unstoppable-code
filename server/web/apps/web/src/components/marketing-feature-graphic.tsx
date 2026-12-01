import type { JSX, ComponentType } from 'react';
import Image from 'next/image';
import {
  AutomationsIcon,
  CheckIcon,
  ClaudeIcon,
  CodexIcon,
  CursorIcon,
  DocumentIcon,
  FolderIcon,
  ForwardIcon,
  GitBranchCompactIcon,
  GlobeIcon,
  Image as ImageGlyph,
  PluginsIcon,
  ShieldIcon,
  TerminalIcon,
  BarChart4BarsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  MARKETING_IMAGES_UNOPTIMIZED,
  MOBILE_MERGE_PREVIEW_SRC,
} from '@/content/marketing-assets';
import { HomeDashboardMock, HomeFeedMock } from './unstoppable-home-mockups';
import { MarketingConnectorLogos } from './marketing-connector-logos';
import type { ProductGraphicKind } from '@/content/unstoppable-product-graphics';
import styles from './marketing-feature-graphic.module.css';
import homeStyles from './unstoppable-home-sections.module.css';

function Lines(): JSX.Element {
  return (
    <div className={styles.lines}>
      <i />
      <i />
      <i />
    </div>
  );
}
function Agents(): JSX.Element {
  return (
    <div className={styles.agentRow}>
      {[ClaudeIcon, CodexIcon, CursorIcon].map((Icon, index) => (
        <div className={styles.agent} key={index}>
          <Icon size="2.75em" />
          <Lines />
        </div>
      ))}
    </div>
  );
}
function Parallel(): JSX.Element {
  return (
    <div className={styles.tasks}>
      {[ClaudeIcon, CodexIcon, CursorIcon].map((Icon, index) => (
        <div className={styles.task} key={index}>
          <Icon size="1.875em" />
          <Lines />
          <GitBranchCompactIcon size="1.5em" />
        </div>
      ))}
    </div>
  );
}
function Workflow(): JSX.Element {
  return (
    <div className={styles.flow}>
      {[AutomationsIcon, ClaudeIcon, CheckIcon].map((Icon, index) => (
        <div className={styles.flowStep} key={index}>
          <div>
            {/* Illustration artwork scales with the Run logo, not UI icon tiers. */}
            <Icon exactSize={index !== 1} size="2em" />
          </div>
          <span>{['Schedule', 'Run', 'Review'][index]}</span>
          {index < 2 && (
            <ForwardIcon className={styles.flowArrow} size="1.5em" />
          )}
        </div>
      ))}
    </div>
  );
}
function Connections(): JSX.Element {
  return (
    <div className={styles.connections}>
      <div className={styles.connectionRow}>
        {[FolderIcon, DocumentIcon, GitBranchCompactIcon].map((Icon, index) => (
          <span key={index}>
            <Icon size="2.125em" />
          </span>
        ))}
      </div>
      <svg viewBox="0 0 300 70" preserveAspectRatio="none">
        <path d="M50 0V20Q50 45 150 45M150 0V70M250 0V20Q250 45 150 45" />
      </svg>
      <span className={styles.hub}>
        <PluginsIcon size="2.25em" />
      </span>
    </div>
  );
}
function Browser(): JSX.Element {
  return (
    <div className={styles.window}>
      <div className={styles.bar}>
        <GlobeIcon size="1.25em" />
        <span>localhost</span>
      </div>
      <div className={styles.webPage}>
        <Lines />
        <div className={styles.webTiles}>
          <i />
          <i />
          <i />
        </div>
        <Lines />
      </div>
    </div>
  );
}
function Terminal(): JSX.Element {
  return (
    <div className={styles.window + ' ' + styles.terminal}>
      <div className={styles.bar}>
        <TerminalIcon size="1.25em" />
        <span>macbook:~ $</span>
      </div>
      <div className={styles.code}>
        <Lines />
        <Lines />
        <span className={styles.cursor} />
      </div>
    </div>
  );
}
function Document(): JSX.Element {
  return (
    <div className={styles.document}>
      <DocumentIcon size="2em" />
      <Lines />
      <Lines />
      <Lines />
    </div>
  );
}
function GuidedSetup(): JSX.Element {
  return (
    <div className={styles.setup}>
      <p className={styles.setupRequest}>Create a skill for this repo</p>
      <ForwardIcon className={styles.setupArrow} size="1.5em" />
      <div className={styles.setupSkill}>
        <div className={styles.setupSkillHeading}>
          <DocumentIcon size="1.5em" />
          <strong>SKILL.md</strong>
          <CheckIcon size="1.5em" />
        </div>
        <Lines />
      </div>
    </div>
  );
}
function Memory(): JSX.Element {
  return (
    <div className={styles.tasks}>
      {[FolderIcon, DocumentIcon, PluginsIcon].map((Icon, index) => (
        <div className={styles.task} key={index}>
          <Icon size="1.75em" />
          <Lines />
          <CheckIcon size="1.25em" />
        </div>
      ))}
    </div>
  );
}

/** One shared notebook, fed by completed work and reused across agents. */
function SharedMemory(): JSX.Element {
  return (
    <div className={styles.sharedMemory} data-testid="shared-memory-graphic">
      <svg
        className={styles.memoryConnections}
        viewBox="0 0 540 300"
        fill="none"
      >
        <path d="M36 48H88V150H150M36 150H150M36 252H88V150M390 150H452V48H504M390 150H504M452 150V252H504" />
      </svg>
      <div className={styles.memoryNodes}>
        {[DocumentIcon, GitBranchCompactIcon, CheckIcon].map((Icon, index) => (
          <span key={index}>
            <Icon exactSize size="2em" />
          </span>
        ))}
      </div>
      <div className={styles.memoryNotebook}>
        <DocumentIcon exactSize size="3em" />
        <strong>Shared memory</strong>
        {[0, 1, 2].map((index) => (
          <div className={styles.memoryEntry} key={index}>
            <CheckIcon exactSize size="1.25em" />
            <i />
          </div>
        ))}
      </div>
      <div className={styles.memoryNodes}>
        {[ClaudeIcon, CodexIcon, CursorIcon].map((Icon, index) => (
          <span key={index}>
            <Icon size="2em" />
          </span>
        ))}
      </div>
    </div>
  );
}
function Review(): JSX.Element {
  return (
    <div className={styles.review}>
      <div className={styles.reviewAgents}>
        <span>
          <ClaudeIcon size="2.5em" />
        </span>
        <span>
          <CodexIcon size="2.5em" />
        </span>
      </div>
      <svg viewBox="0 0 240 64">
        <path d="M60 0V16Q60 40 120 40M180 0V16Q180 40 120 40M120 40V64" />
      </svg>
      <span className={styles.approved}>
        <CheckIcon size="1.875em" />
      </span>
    </div>
  );
}
function Chart(): JSX.Element {
  return (
    <div className={styles.chart}>
      <div className={styles.bar}>
        <BarChart4BarsIcon size="1.375em" />
        <span>Usage</span>
        <ShieldIcon size="1.25em" />
      </div>
      <div className={styles.bars}>
        <i />
        <i />
        <i />
        <i />
      </div>
      <div className={styles.chartLabels}>
        <i />
        <i />
        <i />
        <i />
      </div>
    </div>
  );
}
function Data(): JSX.Element {
  return (
    <div className={styles.dataSources}>
      <div className={styles.bar}>
        <BarChart4BarsIcon size="1.375em" />
        <span>Insights</span>
      </div>
      <div className={styles.dataResult}>
        <DocumentIcon size="1.75em" />
        <Lines />
        <CheckIcon size="1.25em" />
      </div>
      <div className={styles.dataBars}>
        <i />
        <i />
        <i />
        <i />
        <i />
      </div>
    </div>
  );
}
function Git(): JSX.Element {
  return (
    <div className={styles.gitPath}>
      <div>
        <GitBranchCompactIcon size="2em" />
        <span>Worktree</span>
      </div>
      <ForwardIcon size="1.375em" />
      <div>
        <CheckIcon size="2em" />
        <span>Pull request</span>
      </div>
    </div>
  );
}
function Sheet(): JSX.Element {
  return (
    <div className={styles.sheet}>
      <div className={styles.bar}>
        <DocumentIcon size="1.375em" />
        <span>Analysis</span>
      </div>
      <div className={styles.cells}>
        {Array.from({ length: 16 }, (_, index) => (
          <i key={index} />
        ))}
      </div>
    </div>
  );
}
function Editor(): JSX.Element {
  return (
    <div className={styles.window}>
      <div className={styles.bar}>
        <DocumentIcon size="1.25em" />
        <span>index.ts</span>
      </div>
      <div className={styles.editor}>
        <Lines />
        <Lines />
        <Lines />
      </div>
    </div>
  );
}
function Artwork(): JSX.Element {
  return (
    <div className={styles.artworks}>
      {[0, 1].map((index) => (
        <div className={styles.artwork} key={index}>
          <div>
            <ImageGlyph size="2.5em" />
          </div>
          <Lines />
        </div>
      ))}
    </div>
  );
}
function Mobile(): JSX.Element {
  return (
    <div className={styles.phone}>
      <Image
        alt=""
        src={MOBILE_MERGE_PREVIEW_SRC}
        width={1207}
        height={1303}
        sizes="(max-width: 1024px) 80vw, 560px"
        unoptimized={MARKETING_IMAGES_UNOPTIMIZED}
      />
    </div>
  );
}

function Privacy(): JSX.Element {
  return (
    <div className={styles.privacy}>
      <div
        className={styles.privacyShield}
        data-testid="privacy-content-shield"
      >
        {/* Decorative artwork scales with the illustration, not the 14/20px UI-icon tiers. */}
        <ShieldIcon exactSize size="14em" />
        <CheckIcon exactSize size="4em" />
      </div>
    </div>
  );
}

const GRAPHICS: Record<ProductGraphicKind, ComponentType> = {
  agents: Agents,
  parallel: Parallel,
  automations: Workflow,
  tools: Connections,
  connectors: MarketingConnectorLogos,
  browser: Browser,
  git: Git,
  review: Review,
  editor: Editor,
  artwork: Artwork,
  memory: Memory,
  'shared-memory': SharedMemory,
  activity: HomeFeedMock,
  sheets: Sheet,
  data: Data,
  governance: Chart,
  organization: HomeDashboardMock,
  mobile: Mobile,
  terminal: Terminal,
  document: Document,
  setup: GuidedSetup,
  privacy: Privacy,
};

/** Decorative, static art: one clear concept, no fake controls or dense UI. */
export function MarketingFeatureGraphic({
  kind,
}: {
  kind: ProductGraphicKind;
}): JSX.Element {
  if (kind === 'connectors') {
    return (
      <div
        aria-hidden="true"
        className={`${homeStyles.featureProviderMarks} ${styles.connectorStrip}`}
        data-product-graphic={kind}
      >
        <MarketingConnectorLogos />
      </div>
    );
  }
  if (kind === 'organization' || kind === 'activity') {
    return (
      <div
        aria-hidden="true"
        className={`${homeStyles.scaleMock}${kind === 'activity' ? ` ${homeStyles.feedMock}` : ''}`}
        data-product-graphic={kind}
      >
        {kind === 'activity' ? (
          <HomeFeedMock />
        ) : (
          <HomeDashboardMock variant="organization" />
        )}
      </div>
    );
  }
  const Graphic = GRAPHICS[kind];
  return (
    <div
      aria-hidden="true"
      className={styles.canvas}
      data-product-graphic={kind}
      data-theme="unstoppable"
    >
      <div className={styles.illustration}>
        <Graphic />
      </div>
    </div>
  );
}
