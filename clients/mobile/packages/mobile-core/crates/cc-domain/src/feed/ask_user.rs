//! Which tool names are the desktop's own question tool.
//!
//! The desktop resolves its question tool's names with
//! `getCanonicalCanopyToolKey` (`@canopy/execution-engine`
//! `canopy-injected-tools.ts`), which feeds both `isCanopyAskUserToolName` (the
//! remote-control `ask-user` family) and, for the Claude and Codex forms,
//! `isAskUserQuestionToolName` (`tool-display.tsx`). The names, for a brand
//! namespace `<ns>`:
//!
//! - the provider's `AskUserQuestion`;
//! - Claude: `mcp__<ns>__AskUserQuestion`, such as
//!   `mcp__canopy_ui__AskUserQuestion` or `mcp__canopy__AskUserQuestion`;
//! - Codex: `<ns>_ask_user_question`;
//! - Cursor: `<ns>_ui: AskUserQuestion`, the title Cursor gives the tool on
//!   the brand's `_ui` server (`cursorToolName`). Another server's
//!   `AskUserQuestion` is not the desktop's tool.
//!
//! The desktop knows its own brand, but the phone does not, so any non-empty
//! namespace counts here, as it does in the desktop's Claude and Codex
//! matchers.
//!
//! App Advisor's question tool (`<ns>_app_advisor`) is not this tool. Codex's
//! built-in `request_user_input` is not either: the desktop treats it as a
//! question too, but here only its step category says so (`turns.rs`).

const DISPLAY: &str = "AskUserQuestion";
const APP_ADVISOR: &str = "_app_advisor";

/// A brand namespace that may carry the question tool.
fn canopy_namespace(namespace: &str) -> bool {
    !namespace.is_empty() && !namespace.ends_with(APP_ADVISOR)
}

/// Whether one raw tool name is the desktop's question tool.
pub fn is_ask_user_tool(name: &str) -> bool {
    if name == DISPLAY {
        return true;
    }
    if let Some(rest) = name.strip_prefix("mcp__")
        && let Some(namespace) = rest.strip_suffix("__AskUserQuestion")
    {
        return canopy_namespace(namespace);
    }
    if let Some(namespace) = name.strip_suffix("_ask_user_question") {
        return canopy_namespace(namespace);
    }
    if let Some(namespace) = name.strip_suffix("_ui: AskUserQuestion") {
        return canopy_namespace(namespace);
    }
    false
}
