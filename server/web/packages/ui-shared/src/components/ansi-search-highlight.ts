interface HtmlSegment {
  kind: 'tag' | 'text';
  content: string;
}

interface HighlightResult {
  html: string;
  matchCount: number;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseHtmlSegments(html: string): HtmlSegment[] {
  const segments: HtmlSegment[] = [];
  let i = 0;
  while (i < html.length) {
    if (html[i] === '<') {
      const end = html.indexOf('>', i);
      if (end === -1) {
        segments.push({ kind: 'text', content: html.slice(i) });
        break;
      }
      segments.push({ kind: 'tag', content: html.slice(i, end + 1) });
      i = end + 1;
    } else {
      const next = html.indexOf('<', i);
      const textEnd = next === -1 ? html.length : next;
      segments.push({ kind: 'text', content: html.slice(i, textEnd) });
      i = textEnd;
    }
  }
  return segments;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, '\u00A0');
}

function highlightHtmlLine(
  html: string,
  query: string,
  globalStart: number,
  activeIndex: number,
): HighlightResult {
  if (query.length === 0) {
    return { html, matchCount: 0 };
  }

  const segments = parseHtmlSegments(html);

  const textSegmentIndices: number[] = [];
  const decodedTexts: string[] = [];
  let decodedFullText = '';

  for (let si = 0; si < segments.length; si++) {
    const seg = segments[si];
    if (seg.kind === 'text') {
      const decoded = decodeEntities(seg.content);
      textSegmentIndices.push(si);
      decodedTexts.push(decoded);
      decodedFullText += decoded;
    }
  }

  const pattern = new RegExp(escapeRegExp(query), 'gi');
  const matches: Array<{ start: number; end: number }> = [];
  let m: RegExpExecArray | null = null;
  while ((m = pattern.exec(decodedFullText)) !== null) {
    matches.push({ start: m.index, end: m.index + m[0].length });
  }

  if (matches.length === 0) {
    return { html, matchCount: 0 };
  }

  interface CharMapping {
    segIdx: number;
    encodedOffset: number;
  }

  const charMap: CharMapping[] = [];
  let decodedOffset = 0;

  for (let ti = 0; ti < textSegmentIndices.length; ti++) {
    const segIdx = textSegmentIndices[ti];
    const encoded = segments[segIdx].content;
    let ei = 0;
    while (ei < encoded.length) {
      const entityMatch = /^&[a-zA-Z0-9#]+;/.exec(encoded.slice(ei));
      if (entityMatch) {
        const decoded = decodeEntities(entityMatch[0]);
        for (let ci = 0; ci < decoded.length; ci++) {
          charMap[decodedOffset++] = {
            segIdx,
            encodedOffset: ei,
          };
        }
        ei += entityMatch[0].length;
      } else {
        charMap[decodedOffset++] = {
          segIdx,
          encodedOffset: ei,
        };
        ei++;
      }
    }
  }

  interface Insertion {
    encodedOffset: number;
    type: 'open' | 'close';
    matchIndex: number;
  }

  const segmentInsertions = new Map<number, Insertion[]>();

  for (let mi = 0; mi < matches.length; mi++) {
    const matchStart = matches[mi].start;
    const matchEnd = matches[mi].end;

    if (matchStart < charMap.length) {
      const startMap = charMap[matchStart];
      const insertions = segmentInsertions.get(startMap.segIdx) ?? [];
      insertions.push({
        encodedOffset: startMap.encodedOffset,
        type: 'open',
        matchIndex: mi,
      });
      segmentInsertions.set(startMap.segIdx, insertions);
    }

    if (matchEnd > 0 && matchEnd - 1 < charMap.length) {
      const endMap = charMap[matchEnd - 1];
      const seg = segments[endMap.segIdx];
      const encoded = seg.content;
      let closeOffset = endMap.encodedOffset + 1;
      if (encoded[endMap.encodedOffset] === '&') {
        const entityEnd = encoded.indexOf(';', endMap.encodedOffset);
        if (entityEnd !== -1) {
          closeOffset = entityEnd + 1;
        }
      }
      const insertions = segmentInsertions.get(endMap.segIdx) ?? [];
      insertions.push({
        encodedOffset: closeOffset,
        type: 'close',
        matchIndex: mi,
      });
      segmentInsertions.set(endMap.segIdx, insertions);
    }
  }

  const openMatches = new Set<number>();
  const result: string[] = [];

  for (let si = 0; si < segments.length; si++) {
    const seg = segments[si];

    if (seg.kind === 'tag') {
      result.push(seg.content);
      continue;
    }

    const insertions = segmentInsertions.get(si) ?? [];
    insertions.sort((a, b) => {
      if (a.encodedOffset !== b.encodedOffset)
        return a.encodedOffset - b.encodedOffset;
      if (a.type === 'close' && b.type === 'open') return -1;
      if (a.type === 'open' && b.type === 'close') return 1;
      return 0;
    });

    const encoded = seg.content;
    let pos = 0;
    let out = '';

    const openArr: number[] = Array.from(openMatches);
    for (const mi of openArr) {
      const globalIdx = globalStart + mi;
      const cls =
        globalIdx === activeIndex
          ? 'search-match search-match-active'
          : 'search-match';
      out += `<mark class="${cls}" data-match-index="${String(globalIdx)}">`;
    }

    for (const ins of insertions) {
      if (ins.encodedOffset > pos) {
        out += encoded.slice(pos, ins.encodedOffset);
        pos = ins.encodedOffset;
      }

      if (ins.type === 'close') {
        out += '</mark>';
        openMatches.delete(ins.matchIndex);
      } else {
        openMatches.add(ins.matchIndex);
        const globalIdx = globalStart + ins.matchIndex;
        const cls =
          globalIdx === activeIndex
            ? 'search-match search-match-active'
            : 'search-match';
        out += `<mark class="${cls}" data-match-index="${String(globalIdx)}">`;
      }
    }

    if (pos < encoded.length) {
      out += encoded.slice(pos);
    }

    for (let oi = 0; oi < openMatches.size; oi++) {
      out += '</mark>';
    }

    result.push(out);
  }

  return { html: result.join(''), matchCount: matches.length };
}

export interface HtmlLine {
  id: number;
  html: string;
}

export interface HighlightAllResult {
  lines: HtmlLine[];
  totalCount: number;
}

export function highlightAnsiHtml(
  htmlLines: HtmlLine[],
  query: string,
  activeIndex: number,
): HighlightAllResult {
  if (query.length === 0) {
    return { lines: htmlLines, totalCount: 0 };
  }

  let globalMatchIndex = 0;
  const resultLines: HtmlLine[] = [];

  for (const line of htmlLines) {
    const { html, matchCount } = highlightHtmlLine(
      line.html,
      query,
      globalMatchIndex,
      activeIndex,
    );
    resultLines.push({ id: line.id, html });
    globalMatchIndex += matchCount;
  }

  return { lines: resultLines, totalCount: globalMatchIndex };
}
