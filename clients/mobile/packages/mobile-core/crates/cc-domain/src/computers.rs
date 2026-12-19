//! Computer identifiers, the field rules of a saved computer
//! (`lib/device_link/desktop/saved_connection.dart`), and the status and
//! timing rules of the account and its connections
//! (`lib/ui/features/device_link/computer_connect/`).
use crate::chat::bot::{BotGlyph, bot_glyph, bot_image_url, custom_bot_project_id};
use crate::dart::Dv;

/// A desktop device id: `^[A-Za-z0-9_-]{22}$` (base64url of 16 bytes).
pub fn valid_computer_id(id: &str) -> bool {
    id.len() == 22
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `deviceLinkString`: a non-empty string of at most 4096 characters.
pub fn valid_link_string(value: &str) -> bool {
    !value.is_empty() && value.chars().count() <= 4096
}

/// A computer connection's phase (`DesktopLinkPhase`).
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
    /// A connect, pairing or recovery is in progress (`DesktopLinkModel.busy`).
    pub fn busy(self) -> bool {
        matches!(self, Self::Connecting | Self::Pairing | Self::Reconnecting)
    }
}

/// How a status reads at a glance.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatusTone {
    Success,
    Active,
    Warning,
    Neutral,
}

/// A computer's status in setup's list (`connection_view.dart`), in
/// precedence order, plus the unsaved online computer.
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

/// What a computer's setup status depends on.
#[derive(Debug, Clone, Copy)]
pub struct SetupInputs {
    /// The computer's connection, when it has one.
    pub phase: Option<LinkPhase>,
    /// The connection's last attempt failed with a message.
    pub link_error: bool,
    /// The saved computer's `reconnect`, when saved.
    pub reconnect: Option<bool>,
    pub access_denied: bool,
    /// The relay lists the computer.
    pub listed: bool,
    /// The relay lists it with remote access on.
    pub accepts_control: bool,
}

/// `_status` of `connection_view.dart`: the first matching rule wins.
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

/// A saved computer's status in the switcher menu (`computer_switcher.dart`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwitcherStatus {
    Connected,
    Connecting,
    WaitingForApproval,
    Reconnecting,
    Offline,
}

/// `available` is `None` while the relay is closed or not yet open.
pub fn switcher_status(phase: Option<LinkPhase>, available: Option<bool>) -> SwitcherStatus {
    if phase == Some(LinkPhase::Connected) {
        return SwitcherStatus::Connected;
    }
    // An absent peer on a live relay is offline even while retries continue.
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

/// The six-character pairing code as the phone shows it: `ABC DEF`.
pub fn pairing_code(code: &str) -> String {
    let split = code.char_indices().nth(3).map_or(code.len(), |(i, _)| i);
    format!("{} {}", &code[..split], &code[split..])
}

/// The longest name a Bot keeps, in UTF-16 units (`BOT_NAME_MAX_LENGTH`).
const BOT_NAME_MAX_LENGTH: usize = 40;

/// The name the person gave a computer's Orchestrator, from its hello's
/// `orchestratorName` (CAN-10102), checked as it is read: trimmed, not
/// empty, no longer than a stored Bot name, and not one of the
/// Orchestrator's own labels (`isOrchestratorLabel`). Anything else is no
/// custom name, and the phone shows "Orchestrator".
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

/// The avatar the person picked for a computer's Orchestrator, from its
/// hello's `orchestratorGlyph` (CAN-10020), checked as a chat's Bot glyph
/// is ([`bot_glyph`]). Only an icon or emoji counts: the default mark, an
/// image's bytes (which hellos never carry) or anything invalid is none, and
/// the phone draws the Orchestrator's own mark.
pub fn orchestrator_glyph(value: &Dv) -> Option<BotGlyph> {
    match bot_glyph(value) {
        glyph @ (BotGlyph::Icon { .. } | BotGlyph::Emoji { .. }) => Some(glyph),
        BotGlyph::Default | BotGlyph::Image { .. } | BotGlyph::ImageUrl { .. } => None,
    }
}

/// The Orchestrator's name and avatar as a phone's `bots:list` reply names
/// them (`PhoneOrchestratorIdentity`, CAN-10020).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrchestratorIdentity {
    pub name: Option<String>,
    /// Its picture's URL when there is one, else its icon or emoji.
    pub glyph: Option<BotGlyph>,
}

/// The reply's `orchestrator`, checked as the hello's fields are
/// ([`orchestrator_name`], [`orchestrator_glyph`], [`bot_image_url`]).
/// `None` when the reply has none (a computer that predates it), so the
/// hello's fields stand; an invalid field inside it is the default.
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

/// A custom Bot as a phone's `bots:list` lists it after the Orchestrator
/// (`PhoneCustomBot`): an active Bot the desktop's Agents list shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustomBot {
    pub bot_id: String,
    /// Its own project, `bot--` and its ULID, whose Primary scope holds its
    /// Primary chat.
    pub project_id: String,
    pub name: String,
    /// Its picture's URL when there is one, else its icon or emoji; `None`
    /// for the default mark.
    pub glyph: Option<BotGlyph>,
    /// The chat a person's send may address in its Primary scope; `None`
    /// while it has none.
    pub primary_chat_id: Option<String>,
}

/// The reply's custom Bots, in the computer's order; `None` when the reply
/// has no `bots` list, which says nothing about them. An entry that isn't a
/// custom Bot's (the Orchestrator's), has no valid ID or no name, or repeats
/// a Bot already listed, is left out; a computer that predates them lists
/// none.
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

/// Timing policies of the account and its connections. Each cites the Dart
/// source it pins (review checks the values; the comparison checks order).
pub mod policy {
    use std::time::Duration;

    /// How long the app may stay in the background before its sessions
    /// close (`account.dart` `backgroundGrace`). The relay drops a phone
    /// that stops answering after about 20 seconds.
    pub const BACKGROUND_GRACE: Duration = Duration::from_secs(15);
    /// Discovery retries (`account.dart` `_schedule`), the last repeating.
    pub const DISCOVERY_DELAYS: [u64; 4] = [2, 5, 15, 30];
    /// Per-outage recovery attempts (`desktop_link_recovery.dart`); the
    /// first is immediate because most drops recover with one.
    pub const RECOVERY_DELAYS: [u64; 4] = [0, 2, 5, 10];
    /// One outage has one deadline (`desktop_link_recovery.dart`).
    pub const RECOVERY_DEADLINE: Duration = Duration::from_secs(60);
    /// The selected computer reads offline after this long
    /// (`reconnect_status.dart`).
    pub const OFFLINE_GRACE: Duration = Duration::from_secs(30);
    /// A foreground reconnect stays quiet this long
    /// (`reconnect_notice_delay.dart`).
    pub const RECONNECT_NOTICE_DELAY: Duration = Duration::from_secs(5);

    /// The delay before discovery retry `attempt` (0-based).
    pub fn discovery_delay(attempt: usize) -> Duration {
        Duration::from_secs(DISCOVERY_DELAYS[attempt.min(DISCOVERY_DELAYS.len() - 1)])
    }
    /// The delay before recovery attempt `attempt` (0-based).
    pub fn recovery_delay(attempt: usize) -> Duration {
        Duration::from_secs(RECOVERY_DELAYS[attempt.min(RECOVERY_DELAYS.len() - 1)])
    }
}
