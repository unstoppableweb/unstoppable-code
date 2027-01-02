import type {
  LiveArtifactOfflineReason,
  SharedArtifactKind,
  SharedArtifactReportReason,
  SharedArtifactSiteRefusalReason,
} from '@canopy/protocol/shared-artifacts';
import { ARTIFACTS_PAGE_TITLE } from './page-labels';

export const SHARED_ARTIFACT_COPY = {
  noun: 'artifact',
  loading: 'Loading artifact…',
  unavailableTitle: 'Artifacts aren’t available here',
  unavailableBody: 'This app can’t open shared artifacts yet.',
  unsharedTitle: 'You stopped sharing this artifact',
  unsharedBody:
    'Its link stops working for everyone. Your file or visual isn’t changed.',
  signInTitle: 'Log in to view this artifact',
  signInBody:
    'Log in with an account in a team or organization that has access.',
  signInAction: 'Log in',
  noAccessTitle: 'You don’t have access to this artifact',
  noAccessBody:
    'It may have been removed, or the link may be mistyped. Ask the person who shared it for access.',
  loadFailed: 'Couldn’t load this artifact. Try again.',
  takenDownTitle: 'This artifact was taken down',
  takenDownBody: (reason: string): string =>
    `It was removed for ${reason}. Only people who manage this artifact can see this notice.`,
  pausedNotice:
    'Public link paused. Public sharing is turned off, so only your audience can open this artifact.',
  contentFailed: 'Couldn’t show this artifact. Try again.',
  contentTooLarge: 'This artifact is too large to show here.',
  contentMismatch:
    'This artifact changed while it was loading. Try again to see the latest version.',
  contentTooLargeForFrame: 'This artifact is too large to show in the preview.',
  sitePageNotFoundTitle: 'Page not found',
  sitePageNotFoundBody: 'This artifact doesn’t have a page at this address.',
  sitePageNotFoundAction: 'Go to the first page',
  bylineYou: 'Shared by you',
  bylineBy: (name: string): string => `Shared by ${name}`,
  bylineUpdatedAutomatically: (when: string): string =>
    `updated automatically ${when}`,
  bylineUpdatedAutomaticallyAlone: (when: string): string =>
    `Updated automatically ${when}`,
  userGeneratedCaption: 'Content is user-generated and unverified',
  madeWith: (brand: string): string => `Made with ${brand}`,
  homeLabel: (brand: string): string => `${brand} home`,
  signedInAs: (name: string): string => `Signed in as ${name}`,
  pagesMenuLabel: 'Pages',
  shareAction: 'Share artifact',
  shareAsArtifact: 'Share as artifact',
  shareUnavailable: 'Open the desktop app to share this as an artifact',
  shareThisFile: 'Share this file',
  shareFolderAsSite: 'Share folder as a site',
  menuFullScreen: 'Full screen',
  menuCopyLink: 'Copy link',
  menuRename: 'Rename',
  menuUpdate: 'Update',
  menuReport: 'Report',
  menuTakeDown: 'Take down',
  linkCopied: 'Link copied',
  linkCopyFailed: 'Couldn’t copy the link. Try again.',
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
  renameTitle: 'Rename artifact',
  renameLabel: 'Name',
  renameSubmit: 'Rename',
  renameBusy: 'Renaming…',
  renameEmpty: 'Enter a name.',
  renameFailed: "Couldn't rename this artifact. Try again.",
  renameTakenDown: "This artifact was taken down, so it can't be renamed.",
  renameNotAllowed: 'You can no longer rename this artifact.',
  renameSignedOut: 'Log in again to rename this artifact.',
  renameUnavailable: "Renaming artifacts isn't available right now.",
  stopSharingLabel: 'Stop sharing artifact',
  stopSharingTitle: 'Stop sharing this artifact?',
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
  takedownSignedOut: 'Log in again to take down or restore this artifact.',
  defaultTitle: 'Untitled artifact',
  draftSharingLabel: 'Sharing',
  draftKind: (kind: string): string => `${kind} artifact`,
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
  signedOut: 'Log in again to share this artifact.',
  offline: 'Couldn’t reach the server. Check your connection and try again.',
  publicLinkLabel: 'Public link',
  publicLinkDescription: 'Anyone with the link can view this artifact.',
  publicLinkNotAllowed: 'Public links are turned off for this artifact.',
  publicLinkFailed: 'Couldn’t change the public link. Try again.',
  publicSharingDisabled:
    'Public links were turned off while you were here. Only your audience can open this artifact.',
  draftPublicSharingDisabled:
    'Public links are turned off, so nothing was shared. If your organization doesn’t allow them, ask an Owner or Admin.',
  makePublicTitle: 'Make this artifact public?',
  makePublicBody:
    'Anyone with the link can view it without logging in. Check that it doesn’t contain private data, such as keys, customer details or internal notes.',
  makePublicConfirm: 'Make artifact public',
  makePublicBusy: 'Making public…',
  republishTitle: 'Update this public artifact?',
  republishBody:
    'Anyone with the public link will see the new version right away. Check that it doesn’t contain private data.',
  republishConfirm: 'Update public artifact',
  republishBusy: 'Updating…',
  pageTitle: ARTIFACTS_PAGE_TITLE,
  pageDescription:
    'Pages, documents and images you shared, and ones shared with you.',
  pageUnavailable: 'Log in to your account to see your artifacts.',
  listLabel: 'Artifacts',
  listEmptyOrganizationPublic: 'This organization has no public artifacts.',
  listFailed: 'Couldn’t load artifacts. Try again.',
  listLoadMore: 'Load more artifacts',
  listLoadMoreFailed: 'Couldn’t load more artifacts. Try again.',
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
  galleryEmptyBodyCreateElsewhere:
    'Artifacts are shared from the desktop app. Once you share one there, it shows up here.',
  galleryEmptyAction: 'Start a chat',
  galleryEmptyYoursTitle: 'You haven’t shared any artifacts yet',
  galleryEmptySharedWithYouTitle: 'Nothing is shared with you yet',
  galleryEmptySharedWithYouBody:
    'When a teammate shares an artifact with your team or organization, it shows up here.',
  galleryNoMatchesQuery: 'No artifacts match your search',
  galleryNoMatchesFilter: 'No artifacts match this filter',
  galleryClearFilters: 'Clear filters',
  galleryNoMatchesLoaded:
    'None of the artifacts loaded so far match. Load more to keep looking.',
  galleryResultCount: (shown: number, total: number): string =>
    `${shown} of ${total}`,
  galleryUpdatedAutomatically: 'Updated automatically',
  galleryJustNow: 'just now',
  galleryTakenDown: 'Taken down',
  galleryViewCount: (count: number): string =>
    count === 1 ? '1 view' : `${count.toLocaleString()} views`,
  galleryByAuthor: (name: string): string => `by ${name}`,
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
  gallerySourceMissing: {
    chatVisual: 'Artifacts shared from a chat visual can’t be updated.',
    notFound:
      'Couldn’t find the file or folder here. Open it and choose Share.',
  },
  galleryUpdatingBadge: 'Updating…',
  galleryPartialFailure:
    'Couldn’t load some artifacts, so this list may be incomplete. Try again.',
  audienceNotShared: 'Not shared',
  audienceSharedWith: (name: string): string => `Shared with ${name}`,
  audienceTeam: 'Shared with a team',
  audienceOrganization: 'Shared with your organization',
  audiencePublic: 'Anyone with the link',
  badgePublic: 'Public',
  badgePaused: 'Public link paused',
  allowPublicTitle: 'Allow public artifacts',
  allowPublicDescription:
    'Members can share artifacts with anyone who has the link. Turning this off pauses existing public links.',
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
    'This schedule can’t update the artifact anymore. The artifact may have been deleted, you may no longer be able to edit it, or an agent changed the workflow since you set this up.',
  autoUpdateReselectionTitle: 'Updates may still be running',
  autoUpdateReselectionBody:
    'Choose the artifact again or turn updates off, then save.',
  autoUpdateOtherAccountTitle: 'Set up under another account',
  autoUpdateOtherAccountBody:
    'Runs can’t update this artifact while you’re signed in to a different account.',
  autoUpdateReadFailed:
    'Couldn’t check this artifact right now. Runs will still try to update it.',
  autoUpdateSaveFailed:
    'The workflow saved, but it couldn’t be set up to update this artifact. Save again to try again.',
  autoUpdateChoiceSuperseded:
    "Couldn't apply the artifact choice because the schedule or workflow changed. Review the saved schedule and choose the artifact again before saving.",
  autoUpdateReselectAfterFailure:
    'The workflow saved. To finish setting up artifact updates, choose the artifact again and save.',
  autoUpdateWorkflowSource:
    'Only workflows saved in this app can keep an artifact updated.',
  autoUpdateSignedOut:
    'The workflow saved, but you need to be signed in to keep an artifact updated.',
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

function sitePageSubject(page: string | null): string {
  return page === null ? 'A page' : `The page ${page}`;
}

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

export const LIVE_ARTIFACT_COPY = {
  noun: 'live artifact',
  kindLabel: 'Live artifact',
  online: 'Online',
  offline: 'Offline',
  panelOnline: 'The app is online. People with access can open it now.',
  panelOffline:
    'The app is offline. People who open the link see that it’s offline until it’s back.',
  panelConnecting:
    'Connecting the app… People with access can open it once it’s online.',
  panelOfflineTitle: 'The app is offline',
  lastOnline: (when: string): string => `Last online ${when}.`,
  panelChecking: 'Checking this app’s link…',
  panelMoving: 'Moving the link to this port…',
  buttonOffline: (access: string): string => `${access} · app offline`,
  openingLabel: 'Opening the app',
  publicConfirmNote:
    'They can also use every feature of the app, not only view it.',
  publicLinkOffForInactivity:
    'The public link turned off after the app was offline for 30 days. Choose Anyone with the link to turn it back on.',
  stopSharingSubject: 'app',
  shareFailed: 'Couldn’t share the app. Try again.',
  shareAction: 'Share as a live artifact',
  shareThisApp: 'Share this app',
  moveHere: (title: string, port: number): string =>
    `Move “${title}” here from port ${port}`,
  moveMenuLabel: 'Share this app',
  moved: 'Link moved to this port',
  defaultTitle: (port: number): string => `App on port ${port}`,
  offlineTitle: 'This app is offline',
  offlineBody:
    'The computer it runs on isn’t serving it right now. Try again later.',
  offlineRetry: 'Try again',
  handoffFailedTitle: 'The app didn’t open',
  handoffFailedBody: 'Something went wrong on the way to the app.',
  handoffFailedRetry: 'Try again',
  runningTitle: 'This app is running',
  runningBody: 'Open it to carry on where you left off.',
  openAction: 'Open the app',
} as const;

export const LIVE_ARTIFACT_OFFLINE_REASON_COPY = {
  notListening: (port: number): string => `Nothing is running on port ${port}.`,
  appListener: (port: number): string =>
    `Port ${port} belongs to the desktop app now.`,
  notInWorkspace: (port: number): string =>
    `The app on port ${port} isn't from this workspace.`,
  otherProgram: (port: number): string =>
    `A different app is running on port ${port} now.`,
  ownershipUnavailable: (port: number): string =>
    `The app on port ${port} couldn't be checked.`,
  disabled: (): string => "Live artifacts aren't available right now.",
  unreachable: (): string => "The sharing service can't be reached. Retrying…",
  replaced: (): string =>
    'Another connection took over this link. Retrying in a minute.',
  budgetExceeded: (): string =>
    "This hour's data allowance is used up. Sharing resumes within the hour.",
} as const satisfies Record<
  LiveArtifactOfflineReason,
  (port: number) => string
>;

export const LIVE_ARTIFACT_REFUSAL_COPY = {
  disabled: 'Live artifacts aren’t available right now.',
  tooMany:
    'You’ve reached the most live artifacts you can share. Stop sharing one to share another.',
  notConnected: 'The app is offline right now.',
  notListening:
    'Nothing is running on this port right now. Start the app, then try again.',
  appListener: 'This port belongs to the desktop app, so it can’t be shared.',
  portInUse: 'Another live artifact already shares this port.',
  ownershipUnavailable:
    'The app on this port couldn’t be checked. Try again in a moment.',
} as const;
