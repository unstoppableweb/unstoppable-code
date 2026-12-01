import { CHAT_PAGE } from '@/lib/account-api-contracts';
import {
  PENDING_SEND_TTL_MS,
  guestDraftStorageKey,
} from '@/lib/guest-draft-store';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import { SEND_HANDOFF_PARAM } from '@/components/chat/heading-handoff-param';

/**
 * Text typed into the composer's server-rendered stand-in before the page
 * hydrates. Hydration resets that field to the value it was rendered with, so
 * the root layout runs {@link COMPOSER_ISLAND_CAPTURE_SCRIPT} before any
 * content and the stand-in restores what it recorded when it mounts
 * ({@link takeComposerIslandCapture}). Hook-free: the server layout imports it.
 */
export interface ComposerIslandCapture {
  readonly text: string;
  readonly focused: boolean;
}

const CAPTURE_GLOBAL = '__canopyComposerIsland';
const HANDOFF_RELEASE_GLOBAL = '__canopyComposerIslandHandoffRelease';
const ISLAND_SELECTOR = '[data-composer-island]';

/**
 * Delegated listeners on the document, so they see a field that is parsed
 * after this script runs: the latest value of the stand-in and whether it
 * holds focus.
 *
 * It also covers a guest's send handoff. The pre-session composer stashes the
 * sent message (`guest-draft-store`) and navigates to `/chat?hs=1`, where New
 * Task takes the stash and sends it. The server cannot read the stash, so it
 * renders the stand-in empty. On that navigation only, and only with a fresh
 * send stashed for New Task, the script puts the message into the stand-in as
 * the parser inserts it, before it is painted. That text is not the visitor's,
 * so it is never recorded as typed, and typing into the field is held until
 * the stand-in mounts and releases it ({@link releaseComposerIslandHandoff});
 * otherwise a keystroke would turn the send into an edit. It writes the
 * field's default text, as if the server had rendered the message, and no
 * attribute. React never hydrates that field: `next/dynamic` without SSR
 * renders the stand-in as a client-rendered fallback, so hydration replaces
 * it with the stand-in's own client render.
 */
export const COMPOSER_ISLAND_CAPTURE_SCRIPT = `(function(){var k=${JSON.stringify(
  CAPTURE_GLOBAL,
)},s=${JSON.stringify(
  ISLAND_SELECTOR,
)},h=null;function v(t){return t===h?'':t.value;}function f(e){var t=e.target;if(!t||!t.matches||!t.matches(s))return;window[k]={text:v(t),focused:document.activeElement===t};}document.addEventListener('input',f,true);document.addEventListener('focusin',f,true);document.addEventListener('focusout',function(e){var t=e.target;if(t&&t.matches&&t.matches(s)&&window[k])window[k]={text:v(t),focused:false};},true);try{if(location.pathname!==${JSON.stringify(
  CHAT_PAGE,
)}||new URLSearchParams(location.search).get(${JSON.stringify(
  SEND_HANDOFF_PARAM,
)})!=='1')return;var d=JSON.parse(localStorage.getItem(${JSON.stringify(
  guestDraftStorageKey(CHAT_SHELL_SESSION_ID),
)})||'null');if(!d||d.version!==1||d.autoSend!==true||!d.target||d.target.kind!=='new-task'||typeof d.text!=='string'||d.text.trim()===''||typeof d.savedAtMs!=='number'||!(Date.now()-d.savedAtMs<=${PENDING_SEND_TTL_MS}))return;var x=d.text,o=new MutationObserver(function(){var t=document.querySelector(s);if(!t)return;o.disconnect();if(t.value===''){t.defaultValue=x;h=t;}});window[${JSON.stringify(
  HANDOFF_RELEASE_GLOBAL,
)}]=function(){o.disconnect();var n=h;h=null;return n;};document.addEventListener('beforeinput',function(e){if(h&&e.target===h)e.preventDefault();},true);document.addEventListener('DOMContentLoaded',function(){o.disconnect();});o.observe(document.documentElement,{childList:true,subtree:true});}catch(e){}})();`;

/** Reads and clears what the capture script recorded, if anything. */
export function takeComposerIslandCapture(): ComposerIslandCapture | null {
  const recorded: unknown = Reflect.get(window, CAPTURE_GLOBAL);
  Reflect.deleteProperty(window, CAPTURE_GLOBAL);
  if (typeof recorded !== 'object' || recorded === null) return null;
  const text: unknown = Reflect.get(recorded, 'text');
  const focused: unknown = Reflect.get(recorded, 'focused');
  return typeof text === 'string' ? { text, focused: focused === true } : null;
}

/**
 * Ends the capture script's send handoff: stops filling, and stops holding
 * typing in the field it filled. The stand-in calls it whenever it mounts,
 * handoff or not. Returns the field the script filled, if any.
 */
export function releaseComposerIslandHandoff(): HTMLTextAreaElement | null {
  const release: unknown = Reflect.get(window, HANDOFF_RELEASE_GLOBAL);
  Reflect.deleteProperty(window, HANDOFF_RELEASE_GLOBAL);
  if (typeof release !== 'function') return null;
  const filled: unknown = Reflect.apply(release, window, []);
  return filled instanceof HTMLTextAreaElement ? filled : null;
}
