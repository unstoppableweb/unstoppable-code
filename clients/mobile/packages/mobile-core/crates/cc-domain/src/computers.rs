use crate::chat::bot::{BotGlyph, bot_glyph, bot_image_url, custom_bot_project_id};
use crate::dart::Dv;

pub fn valid_computer_id(id: &str) -> bool {
    id.len() == 22
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn valid_link_string(value: &str) -> bool {
    !value.is_empty() && value.chars().count() <= 4096
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkPhase {
    Disconnected,
    Connecting,
    Pairing,
    Connected,
    Reconnecting,
    Failed,
}

impl LinkPhase {
    pub fn busy(self) -> bool {
        matches!(self, Self::Connecting | Self::Pairing | Self::Reconnecting)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatusTone {
    Success,
    Active,
    Warning,
    Neutral,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetupStatus {
    Connected,
    Reconnecting,
    WaitingForApproval,
    Connecting,
    Disconnected,
    NeedsAttention,
    Offline,
    RemoteAccessOff,
    CouldNotConnect,
    ReadyToConnect,
    ReadyToPair,
}

impl SetupStatus {
    pub fn tone(self) -> StatusTone {
        match self {
            Self::Connected => StatusTone::Success,
            Self::Reconnecting
            | Self::WaitingForApproval
            | Self::Connecting
            | Self::ReadyToConnect
            | Self::ReadyToPair => StatusTone::Active,
            Self::NeedsAttention | Self::CouldNotConnect => StatusTone::Warning,
            Self::Disconnected | Self::Offline | Self::RemoteAccessOff => StatusTone::Neutral,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct SetupInputs {
    pub phase: Option<LinkPhase>,
    pub link_error: bool,
    pub reconnect: Option<bool>,
    pub access_denied: bool,
    pub listed: bool,
    pub accepts_control: bool,
}

pub fn setup_status(i: SetupInputs) -> SetupStatus {
    match i.phase {
        Some(LinkPhase::Connected) => return SetupStatus::Connected,
        Some(LinkPhase::Reconnecting) => return SetupStatus::Reconnecting,
        Some(LinkPhase::Pairing) => return SetupStatus::WaitingForApproval,
        Some(LinkPhase::Connecting) => return SetupStatus::Connecting,
        _ => {}
    }
    if i.reconnect == Some(false) {
        SetupStatus::Disconnected
    } else if i.access_denied {
        SetupStatus::NeedsAttention
    } else if !i.listed {
        SetupStatus::Offline
    } else if !i.accepts_control {
        SetupStatus::RemoteAccessOff
    } else if i.link_error {
        SetupStatus::CouldNotConnect
    } else {
        SetupStatus::ReadyToConnect
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwitcherStatus {
    Connected,
    Connecting,
    WaitingForApproval,
    Reconnecting,
    Offline,
}

pub fn switcher_status(phase: Option<LinkPhase>, available: Option<bool>) -> SwitcherStatus {
    if phase == Some(LinkPhase::Connected) {
        return SwitcherStatus::Connected;
    }
    if available == Some(false) {
        return SwitcherStatus::Offline;
    }
    match phase {
        Some(LinkPhase::Connected) => SwitcherStatus::Connected,
        Some(LinkPhase::Connecting) => SwitcherStatus::Connecting,
        Some(LinkPhase::Pairing) => SwitcherStatus::WaitingForApproval,
        Some(LinkPhase::Reconnecting) => SwitcherStatus::Reconnecting,
        _ => SwitcherStatus::Offline,
    }
}

pub fn pairing_code(code: &str) -> String {
    let split = code.char_indices().nth(3).map_or(code.len(), |(i, _)| i);
    format!("{} {}", &code[..split], &code[split..])
}

const BOT_NAME_MAX_LENGTH: usize = 40;

pub fn orchestrator_name(name: Option<&str>) -> Option<String> {
    let name = name?.trim();
    let label = name.to_lowercase();
    if name.is_empty()
        || name.encode_utf16().count() > BOT_NAME_MAX_LENGTH
        || label == "orchestrator"
        || label == "app advisor"
    {
        return None;
    }
    Some(name.to_owned())
}

pub fn orchestrator_glyph(value: &Dv) -> Option<BotGlyph> {
    match bot_glyph(value) {
        glyph @ (BotGlyph::Icon { .. } | BotGlyph::Emoji { .. }) => Some(glyph),
        BotGlyph::Default | BotGlyph::Image { .. } | BotGlyph::ImageUrl { .. } => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrchestratorIdentity {
    pub name: Option<String>,
    pub glyph: Option<BotGlyph>,
}

pub fn orchestrator_identity(reply: &Dv) -> Option<OrchestratorIdentity> {
    let Dv::Map(reply) = reply else {
        return None;
    };
    let Dv::Map(identity) = reply.get("orchestrator") else {
        return None;
    };
    Some(OrchestratorIdentity {
        name: orchestrator_name(identity.get("name").as_str()),
        glyph: bot_image_url(identity.get("imageUrl"))
            .map(|url| BotGlyph::ImageUrl { url })
            .or_else(|| orchestrator_glyph(identity.get("glyph"))),
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustomBot {
    pub bot_id: String,
    pub project_id: String,
    pub name: String,
    pub glyph: Option<BotGlyph>,
    pub primary_chat_id: Option<String>,
}

pub fn custom_bots(reply: &Dv) -> Option<Vec<CustomBot>> {
    let bots = reply.get("bots").elements()?;
    let mut seen = std::collections::HashSet::new();
    let bots = bots
        .into_iter()
        .filter_map(|bot| {
            let bot_id = bot.get("botId").as_str()?;
            if !seen.insert(bot_id) {
                return None;
            }
            let project_id = custom_bot_project_id(bot_id)?;
            let name = bot.get("name").as_str()?.trim();
            if name.is_empty() || name.encode_utf16().count() > BOT_NAME_MAX_LENGTH {
                return None;
            }
            Some(CustomBot {
                bot_id: bot_id.to_owned(),
                project_id,
                name: name.to_owned(),
                glyph: bot_image_url(bot.get("imageUrl"))
                    .map(|url| BotGlyph::ImageUrl { url })
                    .or_else(|| orchestrator_glyph(bot.get("glyph"))),
                primary_chat_id: bot
                    .get("primaryChatId")
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(String::from),
            })
        })
        .collect();
    Some(bots)
}

pub mod policy {
    use std::time::Duration;

    pub const BACKGROUND_GRACE: Duration = Duration::from_secs(15);
    pub const DISCOVERY_DELAYS: [u64; 4] = [2, 5, 15, 30];
    pub const RECOVERY_DELAYS: [u64; 4] = [0, 2, 5, 10];
    pub const RECOVERY_DEADLINE: Duration = Duration::from_secs(60);
    pub const OFFLINE_GRACE: Duration = Duration::from_secs(30);
    pub const RECONNECT_NOTICE_DELAY: Duration = Duration::from_secs(5);

    pub fn discovery_delay(attempt: usize) -> Duration {
        Duration::from_secs(DISCOVERY_DELAYS[attempt.min(DISCOVERY_DELAYS.len() - 1)])
    }
    pub fn recovery_delay(attempt: usize) -> Duration {
        Duration::from_secs(RECOVERY_DELAYS[attempt.min(RECOVERY_DELAYS.len() - 1)])
    }
}
