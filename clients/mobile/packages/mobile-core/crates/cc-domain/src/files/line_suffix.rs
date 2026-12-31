const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

fn suffix_character(byte: u8) -> bool {
    byte.is_ascii_digit() || matches!(byte, b':' | b'#' | b'L' | b'C' | b'-')
}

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
    &href[..start]
}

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
