import type { AnsiUp } from 'ansi_up';

/** The most of one output line converted; the rest is cut (CAN-9783). */
export const MAX_ANSI_LINE_CHARS = 65_536;

/* eslint-disable no-control-regex -- AnsiUp 6's own packet grammar. */
// Complete CSIs at a line's start: state only, no text.
const LEADING_CSI = /^(?:\u001b\[[<-?]?[\d;]*[ -/]?[@-~])+/;
// A CSI, or one with an illegal byte (shown as text).
const CSI = /\u001b\[(?:[<-?]?[\d;]*[ -/]?[@-~]|[ -~]*([\0-\u001f:]))/y;
// An OSC terminator, or an illegal byte that ends the OSC as text.
const OSC_ST = /(\u001b\\|\u0007)|([\0-\u0006\u0008-\u001a\u001c-\u001f])/g;
const OSC_LINK =
  /\u001b\]8;[ -:<-~]*;[!-~]{0,512}(?:\u001b\\|\u0007)[ -~]+\u001b\]8;;(?:\u001b\\|\u0007)/y;
/* eslint-enable no-control-regex */

/** Where AnsiUp 6 would stop and keep the rest of `text` for later, or -1. */
function heldFrom(text: string): number {
  for (let at = text.indexOf('\u001b'); at >= 0; ) {
    let next = at + 1;
    if (text.length - at < 3) return at;
    if (text[at + 1] === '[') {
      CSI.lastIndex = at;
      const csi = CSI.exec(text);
      if (!csi) return at;
      if (csi[1] === undefined) next = CSI.lastIndex;
    } else if (text[at + 1] === '(') next = at + 3;
    else if (text[at + 1] === ']') {
      if (text.length - at < 4) return at;
      if (text.startsWith('8;', at + 2)) {
        OSC_ST.lastIndex = at;
        const first = OSC_ST.exec(text);
        const second = first?.[2] === undefined ? OSC_ST.exec(text) : first;
        if (!first || !second) return at;
        OSC_LINK.lastIndex = at;
        if (!first[2] && !second[2] && OSC_LINK.test(text))
          next = OSC_LINK.lastIndex;
      }
    }
    at = text.indexOf('\u001b', next);
  }
  return -1;
}

/**
 * One output line's HTML through a shared AnsiUp, which carries colours
 * from line to line. AnsiUp keeps any text after a sequence that doesn't
 * finish, and scans it again on every later call, so a line ending inside
 * one would swallow the lines after it and slow each conversion. Leading
 * colour codes (a hidden tail's state) are applied apart; the rest is cut
 * to MAX_ANSI_LINE_CHARS, then reset, and loses any part AnsiUp would keep,
 * so nothing is held between lines (CAN-9783).
 */
export function ansiLineHtml(ansiUp: AnsiUp, line: string): string {
  const lead = LEADING_CSI.exec(line)?.[0] ?? '';
  if (lead) ansiUp.ansi_to_html(lead);
  const body = line.slice(lead.length);
  const cut = body.length > MAX_ANSI_LINE_CHARS;
  let text = cut ? body.slice(0, MAX_ANSI_LINE_CHARS) : body;
  const held = heldFrom(text);
  if (held >= 0) text = text.slice(0, held);
  return ansiUp.ansi_to_html(cut ? `${text}…\u001b[0m` : text) || ' ';
}
