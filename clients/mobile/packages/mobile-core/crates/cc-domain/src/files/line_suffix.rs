//! `parseFileLinkLineSuffix` from
//! `packages/ui-shared/src/lib/file-link-line-suffix.ts` (CAN-4275), the one
//! parser every platform uses for the line locations agents put on file
//! links: `src/a.ts:12-20`, `src/a.ts#L12`, editor-style `src/a.ts:12:4`.
//! The phone does not reveal lines yet, so only the stripped link is kept.
//! Keep this grammar in step with the TypeScript parser: a change to one
//! must be made to the other.

/// The largest JavaScript safe integer; a larger number rejects the suffix.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

fn suffix_character(byte: u8) -> bool {
    byte.is_ascii_digit() || matches!(byte, b':' | b'#' | b'L' | b'C' | b'-')
}

/// `href` without a complete trailing line suffix, or unchanged when it has
/// none. Only literal `:` and `#` delimit a suffix, and an invalid suffix
/// leaves the whole link as written.
pub fn strip_line_suffix(href: &str) -> &str {
    let bytes = href.as_bytes();
    let mut run = bytes.len();
    while run > 0 && suffix_character(bytes[run - 1]) {
        run -= 1;
    }
    let Some(offset) = bytes[run..].iter().position(|b| matches!(b, b':' | b'#')) else {
        return href;
    };
    let start = run + offset;
    if start == 0 || !whole_suffix(&bytes[start..]) {
        return href;
    }
    // Every suffix character is ASCII, so `start` is a character boundary.
    &href[..start]
}

/// A positive safe integer at `*at`, leading zeros allowed.
fn number(bytes: &[u8], at: &mut usize) -> Option<u64> {
    let start = *at;
    let mut value: u64 = 0;
    while let Some(digit) = bytes.get(*at).filter(|b| b.is_ascii_digit()) {
        value = value
            .checked_mul(10)?
            .checked_add(u64::from(digit - b'0'))
            .filter(|v| *v <= MAX_SAFE_INTEGER)?;
        *at += 1;
    }
    (*at > start && value > 0).then_some(value)
}

fn take(bytes: &[u8], at: &mut usize, expected: u8) -> bool {
    let found = bytes.get(*at) == Some(&expected);
    if found {
        *at += 1;
    }
    found
}

/// `:N`, `:N-M`, `:N:C`, `:N:C-M:D`, `#LN`, `#LN-LM`, `#LN-M` or `#LNCc`,
/// and nothing after it. A reversed range still parses; the location drops
/// its end.
fn whole_suffix(bytes: &[u8]) -> bool {
    let mut at = 0;
    let parsed = (|| {
        if take(bytes, &mut at, b':') {
            number(bytes, &mut at)?;
            if take(bytes, &mut at, b'-') {
                number(bytes, &mut at)?;
            } else if take(bytes, &mut at, b':') {
                number(bytes, &mut at)?;
                if take(bytes, &mut at, b'-') {
                    number(bytes, &mut at)?;
                    take(bytes, &mut at, b':').then_some(())?;
                    number(bytes, &mut at)?;
                }
            }
        } else {
            (take(bytes, &mut at, b'#') && take(bytes, &mut at, b'L')).then_some(())?;
            number(bytes, &mut at)?;
            if take(bytes, &mut at, b'-') {
                take(bytes, &mut at, b'L');
                number(bytes, &mut at)?;
            } else if take(bytes, &mut at, b'C') {
                number(bytes, &mut at)?;
            }
        }
        Some(())
    })();
    parsed.is_some() && at == bytes.len()
}
