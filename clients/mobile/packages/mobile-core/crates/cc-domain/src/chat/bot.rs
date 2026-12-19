//! The Bot a chat belongs to, as the computer's Remote Control host adds it
//! to a phone's `chat:get-state` reply (`RemoteChatBotIdentity` in
//! `@canopy/protocol/remote-control`). Display only. Reading it never fails
//! the chat state: an invalid glyph or one of an unknown kind becomes the
//! default glyph, and an invalid `bot` is dropped. Older computers send none.
//! An image avatar comes as the default glyph plus `imageUrl`, where the
//! cloud stores it (CAN-10020); an invalid URL is dropped.
use crate::dart::{Dv, DvMap};

/// The theme colors an icon or emoji glyph may use (`BOT_THEME_COLORS`).
pub const BOT_THEME_COLORS: [&str; 7] = [
    "neutral",
    "categorical-1",
    "categorical-2",
    "categorical-3",
    "categorical-4",
    "categorical-5",
    "categorical-6",
];

/// Image formats a Bot avatar may use (`BOT_IMAGE_MEDIA_TYPES`).
pub const BOT_IMAGE_MEDIA_TYPES: [&str; 2] = ["image/png", "image/webp"];

/// Largest decoded avatar image, in bytes (`BOT_IMAGE_MAX_BYTES`).
pub const BOT_IMAGE_MAX_BYTES: usize = 128 * 1024;

/// Longest Bot name, in UTF-16 units after trimming (`BOT_NAME_MAX_LENGTH`).
pub const BOT_NAME_MAX_LENGTH: usize = 40;

/// Longest Bot picture URL (`REMOTE_BOT_IMAGE_URL_MAX_LENGTH`).
pub const BOT_IMAGE_URL_MAX_LENGTH: usize = 2048;

const ICON_NAME_MAX_LENGTH: usize = 64;
const EMOJI_MAX_LENGTH: usize = 32;
const IMAGE_MAX_ENCODED_LENGTH: usize = BOT_IMAGE_MAX_BYTES.div_ceil(3) * 4;

/// A glyph's identity color.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BotColor {
    /// One of [`BOT_THEME_COLORS`].
    Theme(String),
    /// Lowercase `#rrggbb`.
    Custom(String),
}

/// A Bot's avatar.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BotGlyph {
    /// The product's default mark.
    Default,
    /// A named icon; a name this build doesn't know is the host's to map.
    Icon {
        name: String,
        color: BotColor,
    },
    Emoji {
        emoji: String,
        color: BotColor,
    },
    /// Standard base64 without a `data:` prefix, within the size limit. The
    /// bytes are not decoded here: a host that can't draw them shows the
    /// default mark.
    Image {
        media_type: String,
        data: String,
    },
    /// An image avatar the cloud stores at this https URL
    /// ([`bot_image_url`]). A host that can't load it shows the default mark.
    ImageUrl {
        url: String,
    },
}

/// A chat's Bot, display only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotIdentity {
    pub bot_id: String,
    pub name: String,
    pub glyph: BotGlyph,
}

/// Length as JavaScript counts it, which the computer's limits use.
fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn within(text: &str, max: usize) -> bool {
    (1..=max).contains(&utf16_len(text))
}

/// `app_advisor` or `bot_` and a 26-character lowercase Crockford ULID.
fn is_bot_id(text: &str) -> bool {
    if text == "app_advisor" {
        return true;
    }
    text.strip_prefix("bot_").is_some_and(|ulid| {
        ulid.len() == 26
            && ulid.bytes().all(|b| {
                b.is_ascii_digit()
                    || (b.is_ascii_lowercase() && !matches!(b, b'i' | b'l' | b'o' | b'u'))
            })
    })
}

fn is_hex_color(text: &str) -> bool {
    text.strip_prefix('#').is_some_and(|hex| {
        hex.len() == 6 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn is_base64(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return false;
    }
    let padding = bytes.iter().rev().take_while(|&&b| b == b'=').count();
    if padding > 2 {
        return false;
    }
    bytes[..bytes.len() - padding]
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

fn decoded_len(text: &str) -> usize {
    let padding = text.bytes().rev().take_while(|&b| b == b'=').count();
    text.len() / 4 * 3 - padding
}

fn as_map(value: &Dv) -> Option<&DvMap> {
    match value {
        Dv::Map(map) => Some(map),
        _ => None,
    }
}

fn color(value: &Dv) -> Option<BotColor> {
    let map = as_map(value)?;
    match map.get("kind").as_str()? {
        "theme" => {
            let key = map.get("key").as_str()?;
            BOT_THEME_COLORS
                .contains(&key)
                .then(|| BotColor::Theme(key.to_owned()))
        }
        "custom" => {
            let hex = map.get("hex").as_str()?;
            is_hex_color(hex).then(|| BotColor::Custom(hex.to_owned()))
        }
        _ => None,
    }
}

fn valid_glyph(map: &DvMap) -> Option<BotGlyph> {
    match map.get("kind").as_str()? {
        "default" => Some(BotGlyph::Default),
        "icon" => {
            let name = map.get("name").as_str()?;
            within(name, ICON_NAME_MAX_LENGTH).then_some(())?;
            Some(BotGlyph::Icon {
                name: name.to_owned(),
                color: color(map.get("color"))?,
            })
        }
        "emoji" => {
            let emoji = map.get("emoji").as_str()?;
            within(emoji, EMOJI_MAX_LENGTH).then_some(())?;
            Some(BotGlyph::Emoji {
                emoji: emoji.to_owned(),
                color: color(map.get("color"))?,
            })
        }
        "image" => {
            let media_type = map.get("mediaType").as_str()?;
            let data = map.get("data").as_str()?;
            (BOT_IMAGE_MEDIA_TYPES.contains(&media_type)
                && data.len() <= IMAGE_MAX_ENCODED_LENGTH
                && is_base64(data)
                && decoded_len(data) <= BOT_IMAGE_MAX_BYTES)
                .then(|| BotGlyph::Image {
                    media_type: media_type.to_owned(),
                    data: data.to_owned(),
                })
        }
        _ => None,
    }
}

/// A Bot picture's URL (`RemoteBotImageUrlSchema`): an absolute https URL
/// of printable ASCII within the length limit, with a host and no user
/// info, so the phone never sends credentials to it. `None` otherwise.
///
/// Stricter than the computer's WHATWG `URL` check where it matters here:
/// printable ASCII only (an unencoded IDN host is refused; the cloud's
/// storage URLs are ASCII), a host of URL host characters, and a numeric
/// port. Host syntax beyond that is left to the phone's fetch, which fails
/// closed.
pub fn bot_image_url(value: &Dv) -> Option<String> {
    let url = value.as_str()?;
    if url.len() > BOT_IMAGE_URL_MAX_LENGTH || !url.bytes().all(|b| b.is_ascii_graphic()) {
        return None;
    }
    let rest = url
        .get(..8)
        .filter(|scheme| scheme.eq_ignore_ascii_case("https://"))
        .map(|_| &url[8..])?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.contains(['@', '\\']) {
        return None;
    }
    // A bracketed IPv6 host holds colons of its own.
    let (host, port) = match authority.strip_prefix('[') {
        Some(inner) => {
            let (host, rest) = inner.split_once(']')?;
            let port = if rest.is_empty() {
                None
            } else {
                Some(rest.strip_prefix(':')?)
            };
            (host, port)
        }
        None => match authority.split_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        },
    };
    let host_ok = !host.is_empty()
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b':' | b'%'));
    let port_ok =
        port.is_none_or(|port| port.is_empty() || port.parse::<u16>().is_ok_and(|port| port > 0));
    (host_ok && port_ok).then(|| url.to_owned())
}

/// `BOT_PRIMARY_SCOPE_ID`: the Bot-level scope in a Bot's project that holds
/// its Primary chat. Never a work entry.
pub const BOT_PRIMARY_SCOPE_ID: &str = "home";

/// A custom Bot's own project, `bot--` and its ULID (`projectIdForBotId`);
/// `None` for the Orchestrator or anything that is not a custom Bot's ID.
pub fn custom_bot_project_id(bot_id: &str) -> Option<String> {
    let ulid = bot_id.strip_prefix("bot_")?;
    is_bot_id(bot_id).then(|| format!("bot--{ulid}"))
}

/// Whether `project_id` is a Bot's own project: the Orchestrator's
/// (`app-advisor`) or a custom Bot's (`bot--` and its ULID), as
/// `botIdForProjectId` reads it.
pub fn is_bot_project(project_id: &str) -> bool {
    project_id == "app-advisor"
        || project_id
            .strip_prefix("bot--")
            .is_some_and(|ulid| is_bot_id(&format!("bot_{ulid}")))
}

/// A glyph, or its picture's URL when one is sent beside it; anything
/// invalid or of an unknown kind is [`BotGlyph::Default`].
pub fn bot_glyph_with_image(glyph: &Dv, image_url: &Dv) -> BotGlyph {
    match bot_image_url(image_url) {
        Some(url) => BotGlyph::ImageUrl { url },
        None => bot_glyph(glyph),
    }
}

/// A glyph; anything invalid or of an unknown kind is [`BotGlyph::Default`].
pub fn bot_glyph(value: &Dv) -> BotGlyph {
    as_map(value)
        .and_then(valid_glyph)
        .unwrap_or(BotGlyph::Default)
}

/// A `chat:get-state` reply's `bot`; `None` when absent or invalid.
pub fn bot_identity(value: &Dv) -> Option<BotIdentity> {
    let map = as_map(value)?;
    let bot_id = map.get("botId").as_str().filter(|id| is_bot_id(id))?;
    let name = map.get("name").as_str()?.trim();
    if !within(name, BOT_NAME_MAX_LENGTH) {
        return None;
    }
    Some(BotIdentity {
        bot_id: bot_id.to_owned(),
        name: name.to_owned(),
        glyph: bot_glyph_with_image(map.get("glyph"), map.get("imageUrl")),
    })
}
