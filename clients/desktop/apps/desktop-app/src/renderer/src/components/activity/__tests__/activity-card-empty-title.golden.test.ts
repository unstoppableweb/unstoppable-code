/**
 * CAN-8862: the Activity card of a scope that serves only some sections (a
 * task on another computer, a cloud chat) names them when it has nothing to
 * show, instead of saying nothing has happened there. A local scope, which
 * serves them all, keeps the card's own title.
 */
import { createDesktopCapabilities } from '@/client/ipc-canopy-client';
import { pairedComputerScopeCapabilities } from '@/lib/paired-computer-scope-capabilities';
import { partialScopeActivityCardEmptyTitle } from '@/lib/panels/scope-panel-kinds';
import { webCoreScopeCapabilities } from '@/lib/web-core-scope-capabilities';
import { getActivitySectionsForSurface } from '../activity-sections';

const SECTIONS = getActivitySectionsForSurface('worktree');
const local = createDesktopCapabilities('linux', {}, {});
const OTHER = "Other activity for this task doesn't show here.";

describe("an empty Activity card's title by scope (CAN-8862)", () => {
  it("names a paired task's served sections, and none of this computer's", () => {
    const title = partialScopeActivityCardEmptyTitle(
      pairedComputerScopeCapabilities(local, { composer: true }),
      SECTIONS,
    );
    expect(title).toMatch(/^Nothing yet in .*Agent Tasks.*\./);
    // Its computer serves the summary too (CAN-7777).
    expect(title).toContain('Summary');
    expect(title).toContain(OTHER);
    for (const notServed of ['Plans', 'Cost', 'Scripts'])
      expect(title).not.toContain(notServed);
  });

  it("names a cloud chat's served sections", () => {
    const title = partialScopeActivityCardEmptyTitle(
      webCoreScopeCapabilities(local),
      SECTIONS,
    );
    expect(title).toContain('Agent Tasks');
    expect(title).toContain('Attachments');
    expect(title).toContain(OTHER);
    expect(title).not.toContain('Plans');
  });

  it('keeps the card title for a local task, which serves every section', () => {
    expect(partialScopeActivityCardEmptyTitle(local, SECTIONS)).toBeUndefined();
  });
});
