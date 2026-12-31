use crate::{Result, RpcFailure as Error};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use url::{Host, Url};

pub const HELLO: &str = "liveShare.hello";
pub const CALL: &str = "liveShare.call";
pub const SUBSCRIBE: &str = "liveShare.subscribe";
pub const FOLLOW: &str = "liveShare.follow";
pub const FRAME: &str = "liveShare.frame";
pub const ENDED: &str = "liveShare.ended";
pub const NOT_ADMITTED: &str = "liveShare.notAdmitted";
pub const LAYOUT_WATCH: &str = "core.liveShareHost.layout.watch";
pub const FILE_READ: &str = "core.liveShareHost.files.read";
pub const LAYOUT_SUBSCRIPTION: &str = "layout";
pub const HELLO_FEATURES: [&str; 4] = ["entry-name", "serves", "layout", "tunnel"];
pub const FEATURE_LAYOUT: &str = "layout";
pub const FEATURE_TUNNEL: &str = "tunnel";
const MAX_URL: usize = 4096;
const MAX_TABS: usize = 128;
const MAX_NODES: usize = 256;
const MAX_DEPTH: usize = 18;

pub fn verify_token(
    token: &str,
    grant_id: &str,
    host_device_id: &str,
    device_id: &str,
) -> Result<()> {
    let mismatch = || {
        Error::local(
            "live_share_token",
            "The live share connection could not be verified.",
        )
    };
    let encoded = token.split('.').next().ok_or_else(mismatch)?;
    let claims: Value = URL_SAFE_NO_PAD
        .decode(encoded.trim_end_matches('='))
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .ok_or_else(mismatch)?;
    let share = &claims["liveShare"];
    let ok = claims["v"] == 2
        && claims["kind"] == "desktop"
        && claims["deviceId"] == device_id
        && claims["userId"].as_str().is_some_and(|s| !s.is_empty())
        && claims["expiresAt"].as_u64().is_some_and(|at| at > 0)
        && share["grantId"] == grant_id
        && share["hostDeviceId"] == host_device_id
        && share["hostUserId"].as_str().is_some_and(|s| !s.is_empty());
    if ok { Ok(()) } else { Err(mismatch()) }
}

pub fn hello_params() -> Value {
    json!({"features": HELLO_FEATURES})
}

pub fn subscribe_params() -> Value {
    json!({"subscriptionId": LAYOUT_SUBSCRIPTION, "operation": LAYOUT_WATCH, "version": 1, "params": {}})
}

pub fn follow_params(following: bool) -> Value {
    json!({"following": following})
}

pub fn file_read_params(file_root_id: &str, relative_path: &str) -> Value {
    json!({"operation": FILE_READ, "version": 1, "params": {"fileRootId": file_root_id, "relativePath": relative_path}})
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hello {
    pub kind: String,
    pub title: String,
    pub entry_name: Option<String>,
    pub serves: Option<Vec<String>>,
    pub viewing: u64,
}

impl Hello {
    pub fn parse(value: &Value) -> Option<Self> {
        let text = |key: &str, max: usize| {
            value[key]
                .as_str()
                .filter(|s| !s.is_empty() && s.chars().count() <= max)
                .map(String::from)
        };
        let kind = value["kind"]
            .as_str()
            .filter(|k| matches!(*k, "worktree" | "coworkEntry"))?;
        let serves = match &value["serves"] {
            Value::Null => None,
            Value::Array(items) => Some(
                items
                    .iter()
                    .filter_map(|item| item.as_str().filter(|s| !s.is_empty() && s.len() <= 64))
                    .map(String::from)
                    .take(16)
                    .collect(),
            ),
            _ => return None,
        };
        Some(Self {
            kind: kind.into(),
            title: text("title", 256)?,
            entry_name: text("entryName", 256),
            serves,
            viewing: value["viewing"].as_u64()?,
        })
    }
    pub fn serves(&self, feature: &str) -> bool {
        self.serves
            .as_ref()
            .is_some_and(|s| s.iter().any(|f| f == feature))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    External {
        url: String,
    },
    DevServer {
        url: String,
        port: u16,
    },
    File {
        file_root_id: String,
        relative_path: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrowserTab {
    pub tab_id: String,
    pub target: Target,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Layout {
    pub revision: u64,
    pub tabs: Vec<BrowserTab>,
    pub followed: Option<String>,
}

fn viewer_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        (1..=64).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

pub fn is_loopback_host(host: &Host<&str>) -> bool {
    match host {
        Host::Domain(name) => {
            let name = name.trim_end_matches('.').to_ascii_lowercase();
            name == "localhost" || name.ends_with(".localhost")
        }
        Host::Ipv4(ip) => ip.is_loopback() || ip.is_unspecified(),
        Host::Ipv6(ip) => ip.is_loopback() || ip.is_unspecified(),
    }
}

fn web_url(raw: &str) -> Option<Url> {
    if raw.is_empty() || raw.len() > MAX_URL {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    url.host()?;
    Some(url)
}

fn target(value: &Value) -> Option<Target> {
    match value["kind"].as_str()? {
        "external" => {
            let raw = value["url"].as_str()?;
            let url = web_url(raw)?;
            if is_loopback_host(&url.host()?) {
                return None;
            }
            Some(Target::External { url: raw.into() })
        }
        "dev-server" => {
            let raw = value["url"].as_str()?;
            let url = web_url(raw)?;
            let port = u16::try_from(value["port"].as_u64()?)
                .ok()
                .filter(|p| *p > 0)?;
            if !is_loopback_host(&url.host()?) || url.port_or_known_default() != Some(port) {
                return None;
            }
            Some(Target::DevServer {
                url: raw.into(),
                port,
            })
        }
        "file" => {
            let root = value["fileRootId"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 512)?;
            let path = value["relativePath"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 4096)?;
            Some(Target::File {
                file_root_id: root.into(),
                relative_path: path.into(),
            })
        }
        _ => None,
    }
}

struct Leaf<'a> {
    group_id: &'a str,
    active: Option<&'a str>,
}

impl Layout {
    pub fn parse<'a>(frame: &'a Value) -> Option<Self> {
        let layout = &frame["layout"];
        let revision = layout["revision"].as_u64().filter(|r| *r >= 1)?;
        let mut parsed = Self {
            revision,
            ..Self::default()
        };
        if layout["root"].is_null() {
            return Some(parsed);
        }
        let mut leaves = Vec::new();
        let mut nodes = 0;
        let mut stack = vec![(&layout["root"], 1usize)];
        while let Some((node, depth)) = stack.pop() {
            nodes += 1;
            if nodes > MAX_NODES || depth > MAX_DEPTH {
                return None;
            }
            match node["type"].as_str()? {
                "branch" => {
                    let children = node["children"].as_array()?;
                    stack.extend(children.iter().rev().map(|child| (child, depth + 1)));
                }
                "leaf" => {
                    let group_id = viewer_id(&node["groupId"])?;
                    let active = viewer_id(&node["activeTabId"]);
                    for tab in node["tabs"].as_array()? {
                        if parsed.tabs.len() >= MAX_TABS {
                            break;
                        }
                        if tab["kind"] != "browser" {
                            continue;
                        }
                        let (Some(tab_id), Some(target)) =
                            (viewer_id(&tab["tabId"]), target(&tab["target"]))
                        else {
                            continue;
                        };
                        parsed.tabs.push(BrowserTab {
                            tab_id: tab_id.into(),
                            target,
                        });
                    }
                    leaves.push(Leaf { group_id, active });
                }
                _ => return None,
            }
        }
        let tabs = &parsed.tabs;
        let page = |leaf: &Leaf<'a>| -> Option<&'a str> {
            leaf.active
                .filter(|id| tabs.iter().any(|t| t.tab_id == *id))
        };
        let group = |id: Option<&str>| id.and_then(|id| leaves.iter().find(|l| l.group_id == id));
        let followed = group(viewer_id(&layout["maximizedGroupId"]))
            .and_then(page)
            .or_else(|| group(viewer_id(&layout["activeGroupId"])).and_then(page))
            .or_else(|| leaves.iter().find_map(page))
            .map(String::from);
        parsed.followed = followed;
        Some(parsed)
    }
    pub fn tab(&self, tab_id: &str) -> Option<&BrowserTab> {
        self.tabs.iter().find(|t| t.tab_id == tab_id)
    }
}
