pub fn is_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

pub fn to_lower(text: &str) -> String {
    text.chars().flat_map(char::to_lowercase).collect()
}
