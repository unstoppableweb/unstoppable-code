use super::utf16_len;
use std::collections::HashMap;
use std::ops::Range;

pub const MAX_LINES: usize = 5000;
pub const MAX_CHARACTERS_PER_LINE: usize = 1000;
const MAX_CELLS: usize = 1_000_000;
const MAX_TOTAL_CELLS: usize = 20_000_000;

type Line<'a> = (&'a str, bool);
type Edit<'a> = (char, Line<'a>);

enum Work {
    Compare(Range<usize>, Range<usize>),
    Keep(Range<usize>),
}

fn anchors(a: &[Line], b: &[Line]) -> Vec<(usize, usize)> {
    fn once<'a>(lines: &[Line<'a>]) -> HashMap<Line<'a>, Option<usize>> {
        let mut seen = HashMap::with_capacity(lines.len());
        for (at, line) in lines.iter().enumerate() {
            seen.entry(*line)
                .and_modify(|found| *found = None)
                .or_insert(Some(at));
        }
        seen
    }
    let (left, right) = (once(a), once(b));
    let mut pairs: Vec<(usize, usize)> = left
        .iter()
        .filter_map(|(line, at)| Some(((*at)?, (*right.get(line)?)?)))
        .collect();
    pairs.sort_unstable();
    let mut tails: Vec<usize> = Vec::new();
    let mut previous: Vec<Option<usize>> = Vec::with_capacity(pairs.len());
    for (k, (_, j)) in pairs.iter().enumerate() {
        let at = tails.partition_point(|&t| pairs[t].1 < *j);
        previous.push(at.checked_sub(1).map(|p| tails[p]));
        if at == tails.len() {
            tails.push(k);
        } else {
            tails[at] = k;
        }
    }
    let mut chain = Vec::with_capacity(tails.len());
    let mut next = tails.last().copied();
    while let Some(k) = next {
        chain.push(pairs[k]);
        next = previous[k];
    }
    chain.reverse();
    chain
}

fn compare_by_table<'a>(a: &[Line<'a>], b: &[Line<'a>], edits: &mut Vec<Edit<'a>>) {
    let (n, m) = (a.len(), b.len());
    let width = m + 1;
    let mut table = vec![0u32; (n + 1) * width];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            table[i * width + j] = if a[i] == b[j] {
                table[(i + 1) * width + j + 1] + 1
            } else {
                table[(i + 1) * width + j].max(table[i * width + j + 1])
            };
        }
    }
    let at = |i: usize, j: usize| table[i * width + j];
    let (mut i, mut j) = (0, 0);
    while i < n || j < m {
        if i < n && j < m && a[i] == b[j] {
            edits.push((' ', a[i]));
            i += 1;
            j += 1;
        } else if i < n && (j == m || at(i + 1, j) >= at(i, j + 1)) {
            edits.push(('-', a[i]));
            i += 1;
        } else {
            edits.push(('+', b[j]));
            j += 1;
        }
    }
}

fn compare<'a>(a: &[Line<'a>], b: &[Line<'a>]) -> Vec<Edit<'a>> {
    let mut edits = Vec::new();
    let mut left_to_compare = MAX_TOTAL_CELLS;
    let mut work = vec![Work::Compare(0..a.len(), 0..b.len())];
    while let Some(next) = work.pop() {
        let (left, right) = match next {
            Work::Keep(kept) => {
                edits.extend(a[kept].iter().map(|l| (' ', *l)));
                continue;
            }
            Work::Compare(left, right) => (left, right),
        };
        let (x, y) = (&a[left.clone()], &b[right.clone()]);
        let prefix = x.iter().zip(y).take_while(|(l, r)| l == r).count();
        let suffix = x[prefix..]
            .iter()
            .rev()
            .zip(y[prefix..].iter().rev())
            .take_while(|(l, r)| l == r)
            .count();
        edits.extend(x[..prefix].iter().map(|l| (' ', *l)));
        work.push(Work::Keep(left.end - suffix..left.end));
        let (x, y) = (&x[prefix..x.len() - suffix], &y[prefix..y.len() - suffix]);
        let cells = (x.len() + 1).saturating_mul(y.len() + 1);
        if x.is_empty() || y.is_empty() || cells <= MAX_CELLS.min(left_to_compare) {
            if x.is_empty() {
                edits.extend(y.iter().map(|l| ('+', *l)));
            } else if y.is_empty() {
                edits.extend(x.iter().map(|l| ('-', *l)));
            } else {
                left_to_compare -= cells;
                compare_by_table(x, y, &mut edits);
            }
            continue;
        }
        let shared = anchors(x, y);
        if shared.is_empty() {
            edits.extend(x.iter().map(|l| ('-', *l)));
            edits.extend(y.iter().map(|l| ('+', *l)));
            continue;
        }
        let (from, to) = (left.start + prefix, right.start + prefix);
        let (mut i, mut j) = (from + x.len(), to + y.len());
        for (p, q) in shared.into_iter().rev() {
            let (p, q) = (from + p, to + q);
            work.push(Work::Compare(p + 1..i, q + 1..j));
            work.push(Work::Keep(p..p + 1));
            (i, j) = (p, q);
        }
        work.push(Work::Compare(from..i, to..j));
    }
    edits
}

pub fn display_text_diff(before: &str, after: &str, context: usize) -> String {
    fn lines(text: &str) -> Vec<(&str, bool)> {
        if text.is_empty() {
            return Vec::new();
        }
        let mut parts: Vec<&str> = text.split('\n').collect();
        if parts.last().is_some_and(|l| l.is_empty()) {
            parts.pop();
        }
        let count = parts.len();
        let open = !text.ends_with('\n');
        parts
            .into_iter()
            .enumerate()
            .map(|(i, line)| (line, i == count - 1 && open))
            .collect()
    }
    let (a, b) = (lines(before), lines(after));
    if a == b {
        return String::new();
    }
    let edits = compare(&a, &b);
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    for (k, _) in edits.iter().enumerate().filter(|(_, e)| e.0 != ' ') {
        let (start, end) = (
            k.saturating_sub(context),
            (k + context + 1).min(edits.len()),
        );
        match ranges.last_mut() {
            Some(last) if start <= last.1 => last.1 = end,
            _ => ranges.push((start, end)),
        }
    }
    let mut old_before = vec![0usize; edits.len() + 1];
    let mut new_before = vec![0usize; edits.len() + 1];
    for (k, (kind, _)) in edits.iter().enumerate() {
        old_before[k + 1] = old_before[k] + usize::from(*kind != '+');
        new_before[k + 1] = new_before[k] + usize::from(*kind != '-');
    }
    let mut patch = String::new();
    for (start, end) in ranges {
        let old_count = old_before[end] - old_before[start];
        let new_count = new_before[end] - new_before[start];
        patch.push_str(&format!(
            "@@ -{},{old_count} +{},{new_count} @@\n",
            old_before[start] + usize::from(old_count > 0),
            new_before[start] + usize::from(new_count > 0),
        ));
        for (kind, (text, open)) in &edits[start..end] {
            patch.push(*kind);
            patch.push_str(text);
            patch.push('\n');
            if *open {
                patch.push_str("\\ No newline at end of file\n");
            }
        }
    }
    patch
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffLineKind {
    Add,
    Del,
    Hunk,
    Meta,
    Context,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub text: String,
}

const META_PREFIXES: [&str; 13] = [
    "diff ",
    "index ",
    "--- ",
    "+++ ",
    "new file",
    "deleted file",
    "old mode",
    "new mode",
    "rename ",
    "copy ",
    "similarity ",
    "dissimilarity ",
    "Binary ",
];

const SEMANTIC_META_PREFIXES: [&str; 9] = [
    "new file mode",
    "deleted file mode",
    "old mode",
    "new mode",
    "rename ",
    "copy ",
    "similarity ",
    "dissimilarity ",
    "Binary ",
];

fn classify(text: &str, in_hunk: bool) -> DiffLineKind {
    if text.starts_with("@@") {
        return DiffLineKind::Hunk;
    }
    if text.starts_with("\\ No newline") || text.starts_with("diff ") || text.starts_with("index ")
    {
        return DiffLineKind::Meta;
    }
    if in_hunk {
        return if text.starts_with('+') {
            DiffLineKind::Add
        } else if text.starts_with('-') {
            DiffLineKind::Del
        } else {
            DiffLineKind::Context
        };
    }
    if META_PREFIXES.iter().any(|p| text.starts_with(p)) {
        DiffLineKind::Meta
    } else {
        DiffLineKind::Context
    }
}

pub fn classify_bounded(patch: &str, max_lines: usize) -> (Vec<DiffLine>, bool) {
    let mut lines = Vec::new();
    if patch.is_empty() {
        return (lines, false);
    }
    let mut in_hunk = false;
    let mut rest = patch;
    loop {
        if lines.len() >= max_lines {
            return (lines, true);
        }
        let (text, next) = match rest.find('\n') {
            Some(newline) => (&rest[..newline], Some(&rest[newline + 1..])),
            None => (rest, None),
        };
        let kind = classify(text, in_hunk);
        if kind == DiffLineKind::Hunk {
            in_hunk = true;
        } else if text.starts_with("diff ") || text.starts_with("index ") {
            in_hunk = false;
        }
        lines.push(DiffLine {
            kind,
            text: text.to_owned(),
        });
        match next {
            Some(next) if !next.is_empty() => rest = next,
            _ => break,
        }
    }
    (lines, false)
}

pub fn strip_file_headers(lines: Vec<DiffLine>) -> Vec<DiffLine> {
    lines
        .into_iter()
        .filter(|l| {
            l.kind != DiffLineKind::Meta
                || SEMANTIC_META_PREFIXES.iter().any(|p| l.text.starts_with(p))
                || l.text.starts_with("\\ No newline")
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Displayed {
    pub lines: Vec<DiffLine>,
    pub truncated: bool,
    pub line_length_truncated: bool,
}

pub fn display_lines(patch: &str) -> Displayed {
    let (lines, truncated) = classify_bounded(patch, MAX_LINES);
    let lines = strip_file_headers(lines);
    let mut line_length_truncated = false;
    let lines = lines
        .into_iter()
        .map(|line| {
            if utf16_len(&line.text) <= MAX_CHARACTERS_PER_LINE {
                return line;
            }
            line_length_truncated = true;
            let mut units = 0;
            let mut kept = String::new();
            for c in line.text.chars() {
                units += c.len_utf16();
                if units > MAX_CHARACTERS_PER_LINE - 1 {
                    if units - c.len_utf16() < MAX_CHARACTERS_PER_LINE - 1 {
                        kept.push('\u{fffd}');
                    }
                    break;
                }
                kept.push(c);
            }
            kept.push('…');
            DiffLine {
                kind: line.kind,
                text: kept,
            }
        })
        .collect();
    Displayed {
        lines,
        truncated,
        line_length_truncated,
    }
}
