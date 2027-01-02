import type { AnsiUp } from 'ansi_up';

export const MAX_ANSI_LINE_CHARS = 65_536;

/* eslint-disable no-control-regex -- AnsiUp 6's own packet grammar. */
const LEADING_CSI = /^(?:\u001b\[[<-?]?[\d;]*[ -/]?[@-~])+/;
const CSI = /\u001b\[(?:[<-?]?[\d;]*[ -/]?[@-~]|[ -~]*([\0-\u001f:]))/y;
const OSC_ST = /(\u001b\\|\u0007)|([\0-\u0006\u0008-\u001a\u001c-\u001f])/g;
const OSC_LINK =
  /\u001b\]8;[ -:<-~]*;[!-~]{0,512}(?:\u001b\\|\u0007)[ -~]+\u001b\]8;;(?:\u001b\\|\u0007)/y;
/* eslint-enable no-control-regex */

function heldFrom(text: string): number {
  for (let at = text.indexOf('\u001b'); at >= 0;) {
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
