const ROOT = 0;
export const NONE = -1;
const ASCII_LIMIT = 0x80;

export type PatternOccurrenceSink = (pattern: number, end: number) => void;

export class AhoCorasickAutomaton {
  private readonly childStart: Int32Array;
  private readonly label: Uint16Array;
  private readonly fail: Int32Array;
  private readonly patternAt: Int32Array;
  private readonly outputLink: Int32Array;
  private readonly depthOf: Int32Array;
  private readonly rootAscii: Int32Array;
  private readonly rootOther: ReadonlyMap<number, number>;

  static readonly START = ROOT;

  constructor(patterns: readonly string[]) {
    const firstChild: number[] = [NONE];
    const nextSibling: number[] = [NONE];
    const unit: number[] = [0];
    const terminal: number[] = [NONE];
    let count = 1;
    patterns.forEach((pattern, index) => {
      let node = ROOT;
      for (let at = 0; at < pattern.length; at += 1) {
        const code = pattern.charCodeAt(at);
        let previous = NONE;
        let child = firstChild[node];
        while (child !== NONE && unit[child] < code) {
          previous = child;
          child = nextSibling[child];
        }
        if (child === NONE || unit[child] !== code) {
          const created = count;
          count += 1;
          firstChild.push(NONE);
          nextSibling.push(child);
          unit.push(code);
          terminal.push(NONE);
          if (previous === NONE) firstChild[node] = created;
          else nextSibling[previous] = created;
          child = created;
        }
        node = child;
      }
      if (terminal[node] === NONE) terminal[node] = index;
    });

    const childStart = new Int32Array(count + 1);
    const label = new Uint16Array(count);
    const patternAt = new Int32Array(count);
    const depthOf = new Int32Array(count);
    const parent: number[] = new Array<number>(count).fill(NONE);
    const order: number[] = new Array<number>(count).fill(ROOT);
    order[0] = ROOT;
    patternAt[0] = terminal[ROOT];
    parent[0] = NONE;
    let assigned = 1;
    for (let node = 0; node < count; node += 1) {
      childStart[node] = assigned;
      for (
        let child = firstChild[order[node]];
        child !== NONE;
        child = nextSibling[child]
      ) {
        order[assigned] = child;
        label[assigned] = unit[child];
        patternAt[assigned] = terminal[child];
        depthOf[assigned] = depthOf[node] + 1;
        parent[assigned] = node;
        assigned += 1;
      }
    }
    childStart[count] = count;
    this.childStart = childStart;
    this.label = label;
    this.patternAt = patternAt;
    this.depthOf = depthOf;

    const rootAscii = new Int32Array(ASCII_LIMIT).fill(NONE);
    const rootOther = new Map<number, number>();
    for (
      let child = childStart[ROOT];
      child < childStart[ROOT + 1];
      child += 1
    ) {
      const code = label[child];
      if (code < ASCII_LIMIT) rootAscii[code] = child;
      else rootOther.set(code, child);
    }
    this.rootAscii = rootAscii;
    this.rootOther = rootOther;

    const fail = new Int32Array(count);
    const outputLink = new Int32Array(count);
    fail[ROOT] = ROOT;
    outputLink[ROOT] = NONE;
    for (let node = 1; node < count; node += 1) {
      const from = parent[node];
      let target = ROOT;
      if (from !== ROOT) {
        const code = label[node];
        let state = fail[from];
        for (;;) {
          const next = this.child(state, code);
          if (next !== NONE) {
            target = next;
            break;
          }
          if (state === ROOT) break;
          state = fail[state];
        }
      }
      fail[node] = target;
      outputLink[node] =
        patternAt[target] !== NONE ? target : outputLink[target];
    }
    this.fail = fail;
    this.outputLink = outputLink;
  }

  scan(
    text: string,
    state: number,
    offset: number,
    sink: PatternOccurrenceSink,
  ): number {
    const { patternAt, outputLink, rootAscii } = this;
    let node = state;
    for (let at = 0; at < text.length; at += 1) {
      const code = text.charCodeAt(at);
      if (node === ROOT && code < ASCII_LIMIT) {
        node = rootAscii[code];
        if (node === NONE) {
          node = ROOT;
          continue;
        }
      } else {
        node = this.step(node, code);
      }
      let output = patternAt[node] !== NONE ? node : outputLink[node];
      while (output !== NONE) {
        sink(patternAt[output], offset + at + 1);
        output = outputLink[output];
      }
    }
    return node;
  }

  follow(
    text: string,
    from: number,
    to: number,
    state: number,
    offset: number,
    minDepth: number,
    sink: PatternOccurrenceSink,
  ): number {
    const { patternAt, outputLink, depthOf } = this;
    let node = state;
    for (let at = from; at < to; at += 1) {
      node = this.step(node, text.charCodeAt(at));
      let output = patternAt[node] !== NONE ? node : outputLink[node];
      while (output !== NONE) {
        sink(patternAt[output], offset + at + 1);
        output = outputLink[output];
      }
      if (depthOf[node] < minDepth) return NONE;
    }
    return node;
  }

  walk(text: string): number {
    let node = ROOT;
    for (let at = 0; at < text.length && node !== NONE; at += 1) {
      node = this.child(node, text.charCodeAt(at));
    }
    return node;
  }

  private step(node: number, code: number): number {
    const { fail } = this;
    let state = node;
    let next = this.child(state, code);
    while (next === NONE && state !== ROOT) {
      state = fail[state];
      next = this.child(state, code);
    }
    return next === NONE ? ROOT : next;
  }

  private child(node: number, code: number): number {
    if (node === ROOT) {
      return code < ASCII_LIMIT
        ? this.rootAscii[code]
        : (this.rootOther.get(code) ?? NONE);
    }
    const { label } = this;
    let low = this.childStart[node];
    let high = this.childStart[node + 1];
    while (low < high) {
      const middle = (low + high) >>> 1;
      const at = label[middle];
      if (at === code) return middle;
      if (at < code) low = middle + 1;
      else high = middle;
    }
    return NONE;
  }
}
