/*
 * An Aho-Corasick automaton over UTF-16 code units, which finds every
 * occurrence of a fixed set of patterns in one pass over the text. A caller
 * streaming text keeps the returned state between chunks, so each code unit
 * is read once, however many patterns there are and however the text is
 * split.
 *
 * Nodes are numbered breadth-first, so each node's children are one
 * contiguous run of node numbers, sorted by code unit: a node stores only
 * where its run starts and the code unit on the edge into it. Any code unit,
 * 0 to 0xFFFF, is an ordinary symbol, so a lone surrogate matches like any
 * other unit. The root, read on almost every code unit of output that holds
 * no secret, looks ASCII up in a table.
 */

const ROOT = 0;
/** No node: a missing child, or a stopped {@link AhoCorasickAutomaton.follow}. */
export const NONE = -1;
const ASCII_LIMIT = 0x80;

/** Called for each occurrence, with the pattern's index and where it ends. */
export type PatternOccurrenceSink = (pattern: number, end: number) => void;

export class AhoCorasickAutomaton {
  /** Node `v`'s children are nodes `childStart[v]` to `childStart[v + 1]`. */
  private readonly childStart: Int32Array;
  /** The code unit on the edge into each node. */
  private readonly label: Uint16Array;
  /** The node for the longest proper suffix that is also a prefix. */
  private readonly fail: Int32Array;
  /** The index of the pattern ending at each node, or NONE. */
  private readonly patternAt: Int32Array;
  /** The nearest node along the fail links where a pattern ends, or NONE. */
  private readonly outputLink: Int32Array;
  /** How many code units of a pattern's start each node stands for. */
  private readonly depthOf: Int32Array;
  private readonly rootAscii: Int32Array;
  private readonly rootOther: ReadonlyMap<number, number>;

  /** The initial state, before any text. */
  static readonly START = ROOT;

  /** @param patterns distinct, non-empty strings, reported by index. */
  constructor(patterns: readonly string[]) {
    // A trie in insertion order, each node's children a sibling list
    // sorted by code unit. The lists grow with the nodes created, so
    // patterns sharing their starts take only the room their trie needs.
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

    // Renumber breadth-first, so each node's children are one run.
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

    // Fail and output links, breadth-first: a node's fail target is
    // shallower, so it is already linked.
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

  /**
   * Reads `text` from `state`, reporting every pattern occurrence that ends in
   * it, and returns the state to continue from. `offset` is added to each
   * reported end, which is exclusive.
   */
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
      // Most output holds no secret and keeps the automaton at its root.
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

  /**
   * Reads `text` from index `from` to `to` like {@link scan}, but stops as
   * soon as the state stands for fewer than `minDepth` code units of a
   * pattern's start, returning NONE. Occurrences ending at the code unit
   * where it stops are still reported.
   */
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

  /**
   * The state after reading `text` from the start, when `text` begins a
   * pattern, or NONE.
   */
  walk(text: string): number {
    let node = ROOT;
    for (let at = 0; at < text.length && node !== NONE; at += 1) {
      node = this.child(node, text.charCodeAt(at));
    }
    return node;
  }

  /** The state after reading `code` from `node`. */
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

  /** The child of `node` along `code`, or NONE. */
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
