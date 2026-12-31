const DISPLAY: &str = "AskUserQuestion";
const APP_ADVISOR: &str = "_app_advisor";

fn canopy_namespace(namespace: &str) -> bool {
    !namespace.is_empty() && !namespace.ends_with(APP_ADVISOR)
}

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
