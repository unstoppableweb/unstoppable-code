import type {
  SharedArtifactKind,
  SharedArtifactReportReason,
  SharedArtifactSiteRefusalReason,
} from '@canopy/protocol/shared-artifacts';
import { ARTIFACTS_PAGE_TITLE } from './page-labels';

/**
 * Every shared artifact string (CAN-8017). The UI noun is "artifact"
 * (docs/shared-artifacts.md). Error copy never repeats server text.
 */
export const SHARED_ARTIFACT_COPY = {
  noun: 'artifact',
  // States
  loading: 'Loading artifact…',
  unavailableTitle: 'Artifacts aren’t available here',
  unavailableBody: 'This app can’t open shared artifacts yet.',
  unsharedTitle: 'You stopped sharing this artifact',
  unsharedBody:
    'Its link stops working for everyone. Your file or visual isn’t changed.',
  signInTitle: 'Sign in to view this artifact',
  // The page can't tell a team artifact from a missing one, so the sentence
  // covers both without saying which. Kept to two lines under the empty
  // state's art.
  signInBody:
    'Sign in with an account in a team or organization that has access.',
  signInAction: 'Sign in',
  noAccessTitle: 'You don’t have access to this artifact',
  // One combined state: "not allowed" and "doesn't exist" are
  // indistinguishable by design, and the owner is never named.
  noAccessBody:
    'It may have been removed, or the link may be mistyped. Ask the person who shared it for access.',
  loadFailed: 'Couldn’t load this artifact. Try again.',
  takenDownTitle: 'This artifact was taken down',
  takenDownBody: (reason: string): string =>
    `It was removed for ${reason}. Only people who manage this artifact can see this notice.`,
  pausedNotice:
    'Public link paused. Public sharing is turned off, so only your audience can open this artifact.',
  // Content
  contentFailed: 'Couldn’t show this artifact. Try again.',
  contentTooLarge: 'This artifact is too large to show here.',
  contentMismatch:
    'This artifact changed while it was loading. Try again to see the latest version.',
  contentTooLargeForFrame: 'This artifact is too large to show in the preview.',
  // Site pages (CAN-8079). Shown only after the viewer has access, so it
  // never tells a signed-out viewer which pages a private site has.
  sitePageNotFoundTitle: 'Page not found',
  sitePageNotFoundBody: 'This artifact doesn’t have a page at this address.',
  sitePageNotFoundAction: 'Go to the first page',
  // The viewer's header (CAN-8229)
  // "Share" is the verb, "artifact" the noun (CAN-8222): the byline says
  // who shared it, not who made the artifact.
  bylineYou: 'Shared by you',
  bylineBy: (name: string): string => `Shared by ${name}`,
  bylineUpdatedAutomatically: (when: string): string =>
    `updated automatically ${when}`,
  bylineUpdatedAutomaticallyAlone: (when: string): string =>
    `Updated automatically ${when}`,
  // In place of the author for anyone outside the owner's audience.
  userGeneratedCaption: 'Content is user-generated and unverified',
  madeWith: (brand: string): string => `Made with ${brand}`,
  homeLabel: (brand: string): string => `${brand} home`,
  signedInAs: (name: string): string => `Signed in as ${name}`,
  pagesMenuLabel: 'Pages',
  shareAction: 'Share artifact',
  // The Share control on a visual or a file (CAN-8018).
  shareAsArtifact: 'Share as artifact',
  shareUnavailable: 'Open the desktop app to share this as an artifact',
  // An index.html's Share menu and a folder's row (CAN-8079).
  shareThisFile: 'Share this file',
  shareFolderAsSite: 'Share folder as a site',
  // The ⋯ menu: the menu names the artifact, so its rows don't.
  menuFullScreen: 'Full screen',
  menuCopyLink: 'Copy link',
  menuUpdate: 'Update',
  menuReport: 'Report',
  menuTakeDown: 'Take down',
  linkCopied: 'Link copied',
  linkCopyFailed: 'Couldn’t copy the link. Try again.',
  // Report
  reportTitle: 'Report artifact',
  reportReasonLabel: 'Reason',
  reportDetailLabel: 'Details (optional)',
  reportSubmit: 'Report artifact',
  reportSubmitting: 'Reporting artifact…',
  reportSent: 'Thanks. Your report was sent.',
  reportFailed: 'Couldn’t send your report. Try again.',
  reportDone: 'Done',
  reportDetailTooLong: (max: number): string =>
    `Use ${max} characters or fewer.`,
  // Share
  stopSharingLabel: 'Stop sharing artifact',
  stopSharingTitle: 'Stop sharing this artifact?',
  // Decided 2026-11-28 (CAN-8222): say the link stops working and the
  // person's own file or visual is untouched, never "delete".
  stopSharingBody:
    'The link stops working for everyone, including anyone with the public link. Your file or visual isn’t changed. You can’t undo this.',
  stopSharingBusy: 'Stopping…',
  stopSharingToast: 'Stopped sharing the artifact.',
  stopSharingFailed: 'Couldn’t stop sharing this artifact. Try again.',
  audienceLockedHint: 'You can’t change who this artifact is shared with.',
  shareFailed: 'Couldn’t share this artifact. Try again.',
  quotaExceeded:
    'There isn’t enough artifact storage left for this audience. Delete an artifact and try again.',
  takenDownFailure: 'This artifact was taken down, so it can’t be shared.',
  // Takedown (CAN-8018): org Owners and Admins, and platform admins.
  takedownAction: 'Take down artifact',
  takedownTitle: 'Take down this artifact?',
  takedownBody:
    'Nobody can open it, including anyone with the public link. People who manage it see why. You can restore it later.',
  takedownReasonLabel: 'Reason',
  takedownNoteLabel: 'Note (optional)',
  takedownConfirm: 'Take down artifact',
  takedownBusy: 'Taking down…',
  takedownFailed: 'Couldn’t take down this artifact. Try again.',
  restoreAction: 'Restore artifact',
  restoreTitle: 'Restore this artifact?',
  restoreBody:
    'Its audience and public link can open it again, as they could before it was taken down.',
  restoreConfirm: 'Restore artifact',
  restoreBusy: 'Restoring…',
  restoreFailed: 'Couldn’t restore this artifact. Try again.',
  takedownNotAllowed:
    'You no longer have permission to take down or restore this artifact.',
  takedownRateLimited:
    'Too many changes in a short time. Wait a moment, then try again.',
  takedownSignedOut: 'Sign in again to take down or restore this artifact.',
  // Creating and updating (CAN-8018)
  defaultTitle: 'Untitled artifact',
  draftSharingLabel: 'Sharing',
  draftKind: (kind: string): string => `${kind} artifact`,
  // A folder shared as a site (CAN-8079): every page goes, ignored or not.
  draftSiteNote:
    'Every HTML page in this folder is shared, including files Git ignores.',
  createPublicLinkAction: 'Create public link',
  createPublicLinkBusy: 'Creating public link…',
  updateAction: 'Update artifact',
  updateBusy: 'Updating artifact…',
  updateDescription:
    'Publish the current version. Everyone who can open this artifact sees it right away.',
  updated: 'Artifact updated.',
  updateFailed: 'Couldn’t update this artifact. Try again.',
  lookupTitle: 'Share as artifact',
  lookupLoading: 'Checking whether this was shared before…',
  lookupFailed:
    'Couldn’t check whether this was shared before. Try again so you don’t share it twice.',
  lookupRetry: 'Try again',
  tooLarge: 'This is too large to share. Artifacts can be up to 8 MB.',
  // Shared CSS, scripts and images are copied into every page, so a site
  // passes 8 MB sooner than its files on disk suggest (CAN-8079).
  siteTooLarge:
    'This site is too large to share. A site can be up to 8 MB once its stylesheets, scripts and images are added to each page.',
  unsupportedContent:
    'This can’t be shared as an artifact. Share HTML, Markdown, an image, a PDF or a folder with an index.html file.',
  publicationDisabled:
    'Publishing artifacts is turned off right now. Try again later.',
  uploadNotReady: 'The upload didn’t finish. Try again.',
  tooManyUploads:
    'Too many artifacts are uploading. Wait a moment, then try again.',
  sourceChanged:
    'This changed while it was being shared. Try again to share the latest version.',
  sharingUnavailable: 'Sharing artifacts isn’t available right now.',
  signedOut: 'Sign in again to share this artifact.',
  offline: 'Couldn’t reach the server. Check your connection and try again.',
  // Public link
  publicLinkLabel: 'Public link',
  publicLinkDescription: 'Anyone with the link can view this artifact.',
  // Personal accounts hit this too, so it names no organization.
  publicLinkNotAllowed: 'Public links are turned off for this artifact.',
  publicLinkFailed: 'Couldn’t change the public link. Try again.',
  publicSharingDisabled:
    'Public links were turned off while you were here. Only your audience can open this artifact.',
  // A draft in org work (CAN-8225): nothing was created, so no audience.
  // Also answers the global links switch, so it doesn't claim the org chose.
  draftPublicSharingDisabled:
    'Public links are turned off, so nothing was shared. If your organization doesn’t allow them, ask an Owner or Admin.',
  makePublicTitle: 'Make this artifact public?',
  makePublicBody:
    'Anyone with the link can view it without signing in. Check that it doesn’t contain private data, such as keys, customer details or internal notes.',
  makePublicConfirm: 'Make artifact public',
  makePublicBusy: 'Making public…',
  republishTitle: 'Update this public artifact?',
  republishBody:
    'Anyone with the public link will see the new version right away. Check that it doesn’t contain private data.',
  republishConfirm: 'Update public artifact',
  republishBusy: 'Updating…',
  // The Artifacts page (CAN-8227), on desktop and the web
  pageTitle: ARTIFACTS_PAGE_TITLE,
  pageDescription:
    'Pages, documents and images you shared, and ones shared with you.',
  pageUnavailable: 'Sign in to your account to see your artifacts.',
  // Lists
  listLabel: 'Artifacts',
  listEmptyOrganizationPublic: 'This organization has no public artifacts.',
  listFailed: 'Couldn’t load artifacts. Try again.',
  listLoadMore: 'Load more artifacts',
  listLoadMoreFailed: 'Couldn’t load more artifacts. Try again.',
  // The gallery (CAN-8227)
  galleryTabAll: 'All',
  galleryTabYours: 'Yours',
  galleryTabSharedWithYou: 'Shared with you',
  gallerySearchPlaceholder: 'Search artifacts',
  galleryKindFilterTitle: 'Kind',
  galleryKindFilterAny: 'Any kind',
  galleryLayoutLabel: 'Layout',
  galleryLayoutGrid: 'Grid',
  galleryLayoutList: 'List',
  galleryEmptyTitle: 'No artifacts yet',
  galleryEmptyBody:
    'Ask for a page, doc or chart in a chat, then choose Share. Or right-click a file or folder and choose Share as artifact.',
  // A host that can't publish (the web) says where artifacts come from
  // instead of steps it can't take (CAN-8232).
  galleryEmptyBodyCreateElsewhere:
    'Artifacts are shared from the desktop app. Once you share one there, it shows up here.',
  galleryEmptyAction: 'Start a chat',
  galleryEmptyYoursTitle: 'You haven’t shared any artifacts yet',
  galleryEmptySharedWithYouTitle: 'Nothing is shared with you yet',
  galleryEmptySharedWithYouBody:
    'When a teammate shares an artifact with your team or organization, it shows up here.',
  // Generic on purpose: search matches author names, so echoing the query
  // could put a person's name in session replay (CAN-8232).
  galleryNoMatchesQuery: 'No artifacts match your search',
  galleryNoMatchesFilter: 'No artifacts match this filter',
  galleryClearFilters: 'Clear filters',
  galleryNoMatchesLoaded:
    'None of the artifacts loaded so far match. Load more to keep looking.',
  galleryResultCount: (shown: number, total: number): string =>
    `${shown} of ${total}`,
  galleryUpdatedAutomatically: 'Updated automatically',
  /** A relative time under a minute, or an invalid or future one. */
  galleryJustNow: 'just now',
  galleryTakenDown: 'Taken down',
  galleryViewCount: (count: number): string =>
    count === 1 ? '1 view' : `${count.toLocaleString()} views`,
  galleryByAuthor: (name: string): string => `by ${name}`,
  /** A site's page count beside its kind: "Site · 3 pages" (CAN-8231). */
  galleryPageCount: (count: number): string =>
    count === 1 ? '1 page' : `${count.toLocaleString()} pages`,
  galleryMoreActions: (title: string): string => `More actions for ${title}`,
  galleryOpenLabel: (title: string): string => `Open ${title}`,
  galleryOpen: 'Open',
  galleryCopyLink: 'Copy link',
  galleryShare: 'Share…',
  galleryUpdateFromSource: 'Update from file or folder',
  galleryStopSharing: 'Stop sharing',
  galleryStopSharingConfirm: 'Stop sharing',
  // Update found no source, so each reason gets its own message (CAN-8323).
  // Each fits in two of the toast's three lines, so an edit has room to grow.
  gallerySourceMissing: {
    chatVisual: 'Artifacts shared from a chat visual can’t be updated.',
    notFound:
      'Couldn’t find the file or folder here. Open it and choose Share.',
  },
  galleryUpdatingBadge: 'Updating…',
  galleryPartialFailure:
    'Couldn’t load some artifacts, so this list may be incomplete. Try again.',
  // Who can open an artifact, as its Share icon names it (CAN-8222).
  audienceNotShared: 'Not shared',
  audienceSharedWith: (name: string): string => `Shared with ${name}`,
  audienceTeam: 'Shared with a team',
  audienceOrganization: 'Shared with your organization',
  audiencePublic: 'Anyone with the link',
  badgePublic: 'Public',
  badgePaused: 'Public link paused',
  // Organization setting
  allowPublicTitle: 'Allow public artifacts',
  allowPublicDescription:
    'Members can share artifacts with anyone who has the link. Turning this off pauses existing public links.',
  // An automation's "Keep an artifact updated" option (CAN-8019)
  autoUpdateLabel: 'Keep an artifact updated',
  autoUpdateDescription:
    'Each run can publish new content to one artifact you shared, without asking first. Its link stays the same.',
  autoUpdateUnavailable: 'Open the desktop app to keep an artifact updated',
  autoUpdatePickerLabel: 'Artifact to keep updated',
  autoUpdatePickerEmpty:
    'You haven’t shared any artifacts you can update yet. Share one first, then come back.',
  autoUpdateChooseAnother: 'Choose another artifact',
  autoUpdateChooseArtifact: 'Choose an artifact',
  autoUpdateTurnOff: 'Turn off',
  autoUpdateOpen: 'Open artifact',
  autoUpdatePublicNotice:
    'This artifact has a public link. Runs update what anyone with the link sees, without asking.',
  autoUpdateStoppedTitle: 'Updates stopped',
  autoUpdateStoppedBody:
    'This automation can’t update the artifact anymore. The artifact may have been deleted, you may no longer be able to edit it, or an agent changed the workflow since you set this up.',
  // The old grant can still work if the revoke request did not reach the server.
  autoUpdateReselectionTitle: 'Updates may still be running',
  autoUpdateReselectionBody:
    'Choose the artifact again or turn updates off, then save.',
  autoUpdateOtherAccountTitle: 'Set up under another account',
  autoUpdateOtherAccountBody:
    'Runs can’t update this artifact while you’re signed in to a different account.',
  autoUpdateReadFailed:
    'Couldn’t check this artifact right now. Runs will still try to update it.',
  autoUpdateSaveFailed:
    'The automation saved, but it couldn’t be set up to update this artifact. Save again to try again.',
  // A superseded request discards the submitted choice, so saving alone cannot retry it.
  autoUpdateChoiceSuperseded:
    "Couldn't apply the artifact choice because the schedule or workflow changed. Review the saved schedule and choose the artifact again before saving.",
  // Interrupted replacements leave the previous grant refused until a new choice.
  autoUpdateReselectAfterFailure:
    'The automation saved. To finish setting up artifact updates, choose the artifact again and save.',
  // CAN-8019: the person who set this up rarely knows why an agent's change
  // matters, so the message says what happened and what fixes it. The
  // workflow editor offers the fix as one button beside it.
  autoUpdateWorkflowAgentWritten:
    "Your schedule saved, but it can't update the artifact yet. An agent made the last change to this workflow, so you need to make it yours first.",
  autoUpdateWorkflowMakeMine: 'Make workflow mine and turn on updates',
  // Beside the button: it approves the agent's steps as a person's save does.
  autoUpdateWorkflowMakeMineApproves:
    "This approves the workflow's current steps as yours, the same as saving it.",
  autoUpdateWorkflowSaveAgain: 'Save again to turn on updates.',
  // The takeover landed, but saving the schedules afterwards didn't.
  autoUpdateWorkflowMineSaveAgain:
    'The workflow is yours now. Save again to turn on updates.',
  autoUpdateWorkflowReopen:
    'This workflow changed since you opened it. Reopen it, then try again.',
  // Saving the steps is the person's takeover, and the schedules save with it.
  autoUpdateWorkflowSaveChangesFirst:
    'Save your changes to the workflow. Saving makes it yours and turns on updates.',
  // Approve for schedules refuses a workflow whose runs keep an agent's grant.
  autoUpdateWorkflowAgentGranted:
    "An agent's settings run this workflow. Save its steps to make it yours, then choose the artifact again.",
  autoUpdateWorkflowMakeMineFailed:
    "Couldn't make this workflow yours. Try again.",
  autoUpdateWorkflowAuthorshipUnreadable:
    'The automation saved, but the app couldn’t tell who last changed this workflow. Save again to try again.',
  autoUpdateWorkflowAuthorshipReselect:
    "The automation saved, but the app couldn't tell who last changed this workflow. Choose the artifact again and save.",
  autoUpdateWorkflowSource:
    'Only workflows saved in this app can keep an artifact updated.',
  autoUpdateSignedOut:
    'The automation saved, but you need to be signed in to keep an artifact updated.',
} as const;

export const SHARED_ARTIFACT_KIND_LABELS: Readonly<
  Record<SharedArtifactKind, string>
> = {
  html: 'HTML',
  markdown: 'Markdown',
  image: 'Image',
  pdf: 'PDF',
  site: 'Site',
};

/** The page a site refusal names, or a generic subject when none did. */
function sitePageSubject(page: string | null): string {
  return page === null ? 'A page' : `The page ${page}`;
}

/**
 * Why a folder couldn't be shared as a site (CAN-8079), one sentence per
 * local refusal detail, naming the page that failed when there was one.
 */
export const SHARED_ARTIFACT_SITE_REFUSAL_COPY: Readonly<
  Record<SharedArtifactSiteRefusalReason, (page: string | null) => string>
> = {
  entryMissing: () =>
    'This folder has no index.html file at its top level. Add one to share the folder as a site.',
  folderTooLarge: () =>
    'This folder has too many files or nested folders to share as a site.',
  tooManyPages: () =>
    'This folder has more than 50 HTML pages. A site can have up to 50.',
  invalidPagePath: (page) =>
    page === null
      ? 'A page name can’t be used, or two pages differ only in capitalization. Rename the page and try again.'
      : `The page ${page} has a name that can’t be used, or another page differs from it only in capitalization. Rename it and try again.`,
  invalidPageEncoding: (page) =>
    `${sitePageSubject(page)} isn’t saved as UTF-8 text. Save it as UTF-8 and try again.`,
  moduleImport: (page) =>
    `${sitePageSubject(page)} has a script that imports another file. Scripts in a shared site can’t import other files.`,
  referenceOutsideFolder: (page) =>
    `${sitePageSubject(page)} uses a file outside the shared folder. Move the file into the folder and try again.`,
  referenceNotFound: (page) =>
    `${sitePageSubject(page)} uses a stylesheet, script, image or font that doesn’t exist.`,
  assetLimitExceeded: (page) =>
    `${sitePageSubject(page)} has more than 32 images, or a file larger than 2 MB.`,
  unsupportedReference: (page) =>
    `${sitePageSubject(page)} uses a file that can’t be added to the page. Link stylesheets, scripts, images and fonts by relative path.`,
};

export const SHARED_ARTIFACT_REPORT_REASON_LABELS: Readonly<
  Record<SharedArtifactReportReason, string>
> = {
  malware_or_phishing: 'Malware or phishing',
  illegal_content: 'Illegal content',
  harassment: 'Harassment',
  private_information: 'Private information',
  spam: 'Spam',
  other: 'Something else',
};

/** The takedown reason as it reads inside a sentence. */
export const SHARED_ARTIFACT_TAKEDOWN_REASON_PHRASES: Readonly<
  Record<SharedArtifactReportReason, string>
> = {
  malware_or_phishing: 'malware or phishing',
  illegal_content: 'illegal content',
  harassment: 'harassment',
  private_information: 'exposing private information',
  spam: 'spam',
  other: 'a policy violation',
};
