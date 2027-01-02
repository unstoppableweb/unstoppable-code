use crate::dart::{Dv, DvMap};

pub const MAX_VISUAL_BYTES: u64 = 4 * 1024 * 1024;
const MAX_TITLE_UNITS: usize = 120;
const MIN_HEIGHT: u64 = 80;
const MAX_HEIGHT: u64 = 2000;
const MAX_HEIGHT_HINTS: usize = 32;
const HTML: &str = "text/html";

#[derive(Debug, Clone, PartialEq)]
pub struct VisualRef {
    pub visual_id: String,
    pub byte_length: u64,
    pub sha256: String,
    pub title: String,
    pub max_height: u32,
    pub heights: Option<Vec<(f64, f64)>>,
}

impl VisualRef {
    pub fn parse(value: &Dv) -> Option<Self> {
        let Dv::Map(map) = value else { return None };
        let sha256 = map.get("sha256").as_str().filter(|s| is_sha256(s))?;
        let visual_id = map.get("visualId").as_str().filter(|s| is_visual_id(s))?;
        let title = map.get("title").as_str().filter(|t| {
            let units = t.encode_utf16().count();
            (1..=MAX_TITLE_UNITS).contains(&units)
        })?;
        let max_height = whole(map.get("maxHeight"))
            .filter(|h| (MIN_HEIGHT..=MAX_HEIGHT).contains(h))
            .and_then(|h| u32::try_from(h).ok())?;
        let named = map.get("artifactId").as_str() == Some(&Self::artifact_id_of(sha256));
        if whole(map.get("version")) != Some(1) || !map.get("mediaType").is_str(HTML) || !named {
            return None;
        }
        Some(Self {
            visual_id: visual_id.to_owned(),
            byte_length: whole(map.get("byteLength")).filter(|n| *n <= MAX_VISUAL_BYTES)?,
            sha256: sha256.to_owned(),
            title: title.to_owned(),
            max_height,
            heights: heights(map)?,
        })
    }

    pub fn of_tool_result(block: &DvMap) -> Option<Self> {
        if block.get("isError").is_true() {
            return None;
        }
        Self::parse(block.get("visualRef"))
    }

    pub fn artifact_id(&self) -> String {
        Self::artifact_id_of(&self.sha256)
    }

    fn artifact_id_of(sha256: &str) -> String {
        format!("sha256-v1-{sha256}")
    }
}

pub(super) fn whole(value: &Dv) -> Option<u64> {
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    match value {
        Dv::Int(n) => u64::try_from(*n).ok(),
        Dv::Float(f) if f.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(f) => {
            Some(*f as u64)
        }
        _ => None,
    }
}

fn is_hex(text: &str) -> bool {
    text.bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(super) fn is_sha256(text: &str) -> bool {
    text.len() == 64 && is_hex(text)
}

fn is_visual_id(text: &str) -> bool {
    text.strip_prefix("vis_").is_some_and(|uuid| {
        let groups: Vec<&str> = uuid.split('-').collect();
        groups.iter().map(|g| g.len()).eq([8, 4, 4, 4, 12]) && groups.iter().all(|g| is_hex(g))
    })
}

#[allow(clippy::option_option)]
fn heights(map: &DvMap) -> Option<Option<Vec<(f64, f64)>>> {
    let hints = match map.get("heights") {
        Dv::Null => return Some(None),
        Dv::List(hints) if hints.len() <= MAX_HEIGHT_HINTS => hints,
        _ => return None,
    };
    let positive = |value: &Dv| value.finite().filter(|n| *n > 0.0);
    hints
        .iter()
        .map(|hint| match hint {
            Dv::List(pair) if pair.len() == 2 => Some((positive(&pair[0])?, positive(&pair[1])?)),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()
        .map(Some)
}
