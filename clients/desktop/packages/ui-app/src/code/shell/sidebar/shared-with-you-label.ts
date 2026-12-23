import { LIVE_COLLABORATION_SECTION_LABEL } from '../../../sharing/live-collaboration-copy';

/**
 * Heading of the web sidebar section listing the cloud chats other people
 * shared with this account. Sharing a chat sends it, so it keeps "Shared"
 * (CAN-10741); desktop's section holds live collaboration and is named
 * `LIVE_COLLABORATION_SECTION_LABEL`.
 */
export const SHARED_WITH_YOU_SECTION_LABEL = 'Shared with you';

/**
 * What More's dot says while the person has hidden desktop's live
 * collaboration section and it holds a new invite or unread activity
 * (CAN-10740, CAN-10741).
 */
export const SHARED_WITH_YOU_HIDDEN_NEWS_LABEL = `New in ${LIVE_COLLABORATION_SECTION_LABEL}`;
