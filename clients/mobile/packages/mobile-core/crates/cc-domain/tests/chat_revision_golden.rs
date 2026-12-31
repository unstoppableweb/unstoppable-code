use cc_domain::{
    chat::{
        Applied, ChatRef, ChatState, Thrown, Uids, object,
        send::{PendingSend, drop_refused},
    },
    dart::{Dv, DvMap},
    feed::{FeedText, ReplyContext, Row, StepCategory, present, project, reply_contexts, turns},
    work::{self, WorkAction},
};
use serde_json::{Map, Number, Value, json};
use std::collections::{BTreeMap, HashSet};

fn dv(value: &Value) -> Dv {
    match value {
        Value::Null => Dv::Null,
        Value::Bool(b) => Dv::Bool(*b),
        Value::Number(n) => match n.as_i64() {
            Some(i) => Dv::Int(i),
            None => Dv::Float(n.as_f64().unwrap_or(f64::NAN)),
        },
        Value::String(s) => Dv::Str(s.clone()),
        Value::Array(items) => Dv::List(items.iter().map(dv).collect()),
        Value::Object(o) if o.len() == 1 && o.contains_key("$number") => {
            Dv::Float(match o["$number"].as_str() {
                Some("Infinity") => f64::INFINITY,
                Some("-Infinity") => f64::NEG_INFINITY,
                _ => f64::NAN,
            })
        }
        Value::Object(o) if o.len() == 1 && o.contains_key("$date") => {
            Dv::Date(o["$date"].as_i64().expect("date"))
        }
        Value::Object(o) => {
            let mut map = DvMap::new();
            for (k, v) in o {
                map.insert(k.clone(), dv(v));
            }
            Dv::Map(map)
        }
    }
}

fn json_of(value: &Dv) -> Value {
    match value {
        Dv::Null => Value::Null,
        Dv::Bool(b) => Value::Bool(*b),
        Dv::Int(n) => json!(n),
        Dv::Float(f) => match Number::from_f64(*f) {
            Some(n) => Value::Number(n),
            None if f.is_nan() => json!({"$number": "NaN"}),
            None if *f > 0.0 => json!({"$number": "Infinity"}),
            None => json!({"$number": "-Infinity"}),
        },
        Dv::Str(s) => json!(s),
        Dv::Bytes(_) => panic!("no bytes in the fixture"),
        Dv::Date(ms) => json!({"$date": ms}),
        Dv::List(items) => Value::Array(items.iter().map(json_of).collect()),
        Dv::Map(map) => map_json(map),
    }
}

fn map_json(map: &DvMap) -> Value {
    let mut out = Map::new();
    for (k, v) in map.iter() {
        out.insert(k.to_owned(), json_of(v));
    }
    Value::Object(out)
}

fn fingerprint(raw: &DvMap) -> Value {
    let text = raw.get("blocks").elements().and_then(|blocks| {
        blocks.into_iter().find_map(|b| match b {
            Dv::Map(b) if b.get("type").is_str("text") => b
                .get("text")
                .as_str()
                .map(|t| t.chars().take(40).collect::<String>()),
            _ => None,
        })
    });
    json!([json_of(raw.get("id")), json_of(raw.get("role")), text])
}

fn digest(s: &ChatState) -> Value {
    json!({
        "revision": s.revision,
        "transcriptRevision": s.transcript_revision,
        "before": s.before,
        "total": s.total_messages,
        "closed": s.closed,
        "title": s.title(),
        "running": s.running(),
        "awaiting": s.awaiting_input(),
        "decision": s.has_pending_decision(),
        "runtimeError": s.runtime_error(),
        "tab": map_json(&s.tab),
        "runtime": map_json(&s.runtime),
        "scopeTabs": s.scope.tabs.iter().map(map_json).collect::<Vec<_>>(),
        "scopeRuntime": map_json(&s.scope.runtime),
        "questions": s.scope.questions.iter().map(map_json).collect::<Vec<_>>(),
        "approvals": s.scope.approvals.iter().map(map_json).collect::<Vec<_>>(),
        "messages": s.messages.iter().map(|m| fingerprint(&m.raw)).collect::<Vec<_>>(),
    })
}

fn thrown(t: Thrown) -> &'static str {
    match t {
        Thrown::Invalid => "invalid",
        Thrown::Cast => "cast",
    }
}

fn step(
    state: &mut Option<ChatState>,
    chat: &ChatRef,
    op: &Value,
    uids: &mut Uids,
) -> &'static str {
    match op["op"].as_str().expect("op") {
        "hydrate" => {
            let (snapshot, page) = (dv(&op["snapshot"]), dv(&op["page"]));
            let next = (|| -> Result<ChatState, Thrown> {
                let mut next = ChatState::new(chat.clone());
                next.hydrate(object(&snapshot)?, object(&page)?, uids)?;
                if let Some(previous) = state.as_ref() {
                    next.retain_older(previous)?;
                }
                Ok(next)
            })();
            match next {
                Ok(next) => {
                    *state = Some(next);
                    "done"
                }
                Err(t) => thrown(t),
            }
        }
        "apply" => {
            let Some(current) = state.as_mut() else {
                return "none";
            };
            let event = dv(&op["event"]);
            match object(&event).and_then(|e| current.apply(e, uids)) {
                Ok(Applied::Done) => "done",
                Ok(Applied::Resync) => "resync",
                Err(t) => thrown(t),
            }
        }
        "older" => {
            let Some(current) = state.as_mut() else {
                return "none";
            };
            let revision = op["revision"].as_i64().expect("revision");
            let page = dv(&op["page"]);
            let page = match object(&page) {
                Ok(page) => page,
                Err(t) => return thrown(t),
            };
            if !current.accepts_older(page, revision) {
                return "history";
            }
            match current.prepend_page(page, uids) {
                Ok(()) => "done",
                Err(t) => thrown(t),
            }
        }
        other => panic!("unknown op {other}"),
    }
}

#[test]
fn chat_revisions_apply_as_the_desktop_contract_requires() {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/chat_revision.json")).expect("fixture parses");
    let cases = fixture["cases"].as_array().expect("cases");
    assert!(cases.len() >= 9, "every contract case is present");
    let mut mismatches = Vec::new();
    let mut outcomes = std::collections::BTreeSet::new();
    for case in cases {
        let c = &case["chat"];
        let chat = ChatRef {
            project_id: c["projectId"].as_str().expect("projectId").into(),
            worktree_id: c["worktreeId"].as_str().expect("worktreeId").into(),
            id: c["id"].as_str().expect("id").into(),
            title: c["title"].as_str().expect("title").into(),
        };
        let (mut state, mut uids) = (None, Uids::default());
        for (i, op) in case["steps"].as_array().expect("steps").iter().enumerate() {
            let outcome = step(&mut state, &chat, op, &mut uids);
            outcomes.insert(format!("{}:{outcome}", op["op"].as_str().unwrap_or("")));
            let got = json!({"outcome": outcome, "state": state.as_ref().map(digest)});
            if got != op["expect"] {
                mismatches.push(format!(
                    "{} step {i} ({}): expected {} got {}",
                    case["name"], op["op"], op["expect"]["outcome"], got["outcome"]
                ));
            }
        }
    }
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
    for required in [
        "apply:done",
        "apply:resync",
        "apply:invalid",
        "apply:cast",
        "hydrate:done",
        "hydrate:invalid",
        "hydrate:cast",
        "older:done",
        "older:history",
    ] {
        assert!(outcomes.contains(required), "fixture covers {required}");
    }
}

#[test]
fn an_older_page_of_another_transcript_revision_is_history() {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/chat_revision.json")).expect("fixture parses");
    let case = fixture["cases"]
        .as_array()
        .expect("cases")
        .iter()
        .find(|case| case["name"] == "gen.older_pages_and_retention")
        .expect("older pages case");
    let c = &case["chat"];
    let chat = ChatRef {
        project_id: c["projectId"].as_str().expect("projectId").into(),
        worktree_id: c["worktreeId"].as_str().expect("worktreeId").into(),
        id: c["id"].as_str().expect("id").into(),
        title: c["title"].as_str().expect("title").into(),
    };
    let steps = case["steps"].as_array().expect("steps");
    let (mut state, mut uids) = (None, Uids::default());
    let mut outcome = "";
    for op in &steps[..4] {
        outcome = step(&mut state, &chat, op, &mut uids);
    }
    let held = steps[3]["expect"].clone();
    assert_eq!(
        json!({"outcome": outcome, "state": state.as_ref().map(digest)}),
        held
    );

    let recorded = &steps[4];
    assert_eq!(recorded["op"], "older");
    let revision = held["state"]["transcriptRevision"].clone();
    assert_eq!(recorded["revision"], revision, "asked at the held revision");
    let earlier = json!(revision.as_i64().expect("revision") - 1);
    let mut other_page = recorded.clone();
    other_page["page"]["transcriptRevision"] = earlier.clone();
    let mut no_longer_held = other_page.clone();
    no_longer_held["revision"] = earlier;
    for (op, why) in [
        (&other_page, "a page of another revision"),
        (&no_longer_held, "a page of a revision no longer held"),
    ] {
        let outcome = step(&mut state, &chat, op, &mut uids);
        assert_eq!(
            json!({"outcome": outcome, "state": state.as_ref().map(digest)}),
            held,
            "{why} is history and changes nothing"
        );
    }
    let outcome = step(&mut state, &chat, recorded, &mut uids);
    assert_eq!(
        json!({"outcome": outcome, "state": state.as_ref().map(digest)}),
        recorded["expect"]
    );
}

fn canopy_question_case(tool: &str) -> (Value, Value) {
    let snapshot = json!({
        "schemaVersion": 1, "projectId": "ws", "worktreeId": "wt", "revision": 4,
        "tabsFile": {
            "tabs": [{"id": "chat-q", "title": "Questions"}],
            "pendingQuestions": [{
                "requestId": "request-1", "chatId": "chat-q", "toolUseId": "toolu_1",
                "questions": [{
                    "question": "Which option do you pick?",
                    "options": ["A", "B"], "control": "buttons",
                }],
            }],
        },
        "runtimeByChatId": {"chat-q": {"status": "awaiting_input", "queuedMessageIds": []}},
    });
    let page = json!({
        "transcriptRevision": 2, "totalMessages": 2,
        "messages": [
            {"id": "user-1", "role": "user", "timestamp": 1,
             "blocks": [{"type": "text", "text": "Ask me first"}]},
            {"id": "assistant-1", "role": "assistant", "timestamp": 2, "blocks": [
                {"type": "tool_use", "toolUseId": "toolu_0", "toolName": "Bash",
                 "input": "{\"command\":\"ls\"}"},
                {"type": "tool_use", "toolUseId": "toolu_1", "toolName": tool,
                 "input": "{\"questions\":[{\"question\":\"Which option do you pick?\",\"options\":[\"A\",\"B\"]}]}"},
            ]},
        ],
    });
    (snapshot, page)
}

const STEPS_ONLY: usize = 1;

fn question_feed(state: &ChatState) -> (Vec<(StepCategory, u32)>, usize) {
    let text = FeedText {
        additional: String::new(),
    };
    let presented: Vec<_> = state
        .messages
        .iter()
        .filter_map(|m| present(m, &text, &BTreeMap::new(), ReplyContext::default()))
        .collect();
    let messages: Vec<_> = presented.iter().collect();
    let rows = project(&messages, true, &HashSet::new(), &HashSet::new()).rows;
    (
        turns::summarize(&messages[1..]),
        rows.iter()
            .filter(|r| matches!(r, Row::Message { .. }))
            .count(),
    )
}

#[test]
fn a_canopy_question_is_a_pending_decision_and_a_question_step() {
    let chat = ChatRef {
        project_id: "ws".into(),
        worktree_id: "wt".into(),
        id: "chat-q".into(),
        title: "Questions".into(),
    };
    let hydrate = |tool: &str| {
        let (snapshot, page) = canopy_question_case(tool);
        let (snapshot, page) = (dv(&snapshot), dv(&page));
        let mut state = ChatState::new(chat.clone());
        let mut uids = Uids::default();
        state
            .hydrate(
                object(&snapshot).unwrap(),
                object(&page).unwrap(),
                &mut uids,
            )
            .expect("hydrates");
        (state, uids)
    };

    let (mut state, mut uids) = hydrate("mcp__canopy_ui__AskUserQuestion");
    assert!(state.has_pending_decision(), "the question needs input");
    assert!(state.awaiting_input());

    let answered = dv(&json!({
        "projectId": "ws", "worktreeId": "wt", "baseRevision": 4, "revision": 5,
        "changes": [{"type": "pending_question.upserted", "question": {
            "requestId": "request-1", "chatId": "chat-q", "toolUseId": "toolu_1",
            "questions": [{"question": "Which option do you pick?", "options": ["A", "B"]}],
            "answers": [{"question": "Which option do you pick?", "selectedOptions": ["A"]}],
            "answeredAt": 1767225600000_i64,
        }}],
    }));
    let event = object(&answered).unwrap();
    assert_eq!(state.apply(event, &mut uids), Ok(Applied::Done));
    assert!(!state.has_pending_decision(), "the answer settles it");
    let settled = digest(&state);
    assert_eq!(state.apply(event, &mut uids), Ok(Applied::Done));
    assert_eq!(digest(&state), settled, "a replayed answer is ignored");

    let provider = question_feed(&hydrate("AskUserQuestion").0);
    assert_eq!(
        provider,
        (vec![(StepCategory::Bash, 1), (StepCategory::AskUser, 1)], 2)
    );
    for tool in [
        "mcp__canopy_ui__AskUserQuestion",
        "mcp__canopy__AskUserQuestion",
        "mcp__canopy_pipeline_editor__AskUserQuestion",
        "canopy_ask_user_question",
        "canopy_ui: AskUserQuestion",
    ] {
        assert_eq!(question_feed(&hydrate(tool).0), provider, "{tool}");
    }
    for (tool, category) in [
        (
            "mcp__canopy_app_advisor__AskUserQuestion",
            StepCategory::Mcp,
        ),
        ("mcp__github__create_issue", StepCategory::Mcp),
        ("github: AskUserQuestion", StepCategory::Other),
    ] {
        assert_eq!(
            question_feed(&hydrate(tool).0),
            (vec![(StepCategory::Bash, 1), (category, 1)], STEPS_ONLY),
            "{tool}"
        );
    }
}

#[test]
fn a_refused_send_lets_go_of_no_other_message() {
    let sent = |id: &str| PendingSend {
        chat: ChatRef {
            project_id: "ws".into(),
            worktree_id: "wt".into(),
            id: "chat-1".into(),
            title: "Chat".into(),
        },
        id: id.into(),
        text: "Do it".into(),
        dictated: false,
        attachment_paths: Vec::new(),
    };
    let mut pending = Some(sent("second"));
    assert!(!drop_refused(&mut pending, &sent("first")));
    assert_eq!(pending, Some(sent("second")), "another message stays");
    assert!(drop_refused(&mut pending, &sent("second")));
    assert_eq!(pending, None);
    assert!(!drop_refused(&mut pending, &sent("second")));
}

#[test]
fn a_message_held_for_credits_offers_try_again_only_when_a_press_sends_it() {
    let chat = ChatState::new(ChatRef {
        project_id: "ws".into(),
        worktree_id: "wt".into(),
        id: "chat-1".into(),
        title: "Chat".into(),
    });
    let shown = |held: &Value| {
        let mut row = json!({"id": "q-1", "text": "Next", "turnPhase": "idle"});
        for (key, value) in held.as_object().unwrap() {
            row[key] = value.clone();
        }
        let queue = [object(&dv(&row)).unwrap().clone()];
        let items = work::project(
            &work::Inputs {
                chat: &chat,
                tasks: &[],
                watchers: &[],
                delegations: &[],
                pipelines: &[],
                agents: &[],
                queue: &queue,
            },
            &|word, _| format!("{word:?}"),
        );
        let [item] = items.as_slice() else {
            panic!("one message, not {}", items.len());
        };
        let forced = item.extra_actions.contains(&WorkAction::ForceQueued);
        let label = item
            .action_labels
            .iter()
            .find(|(action, _)| *action == WorkAction::ForceQueued)
            .map(|(_, label)| label.clone());
        (
            forced.then_some(label).flatten(),
            item.status.clone(),
            item.action_id.clone(),
        )
    };
    let credits = "insufficient_credits";
    let id = Some("q-1".to_owned());
    assert_eq!(
        shown(&json!({"retryable": true, "retryBlockedReason": credits, "heldUntilRetry": true})),
        (
            Some("TryAgain".into()),
            Some("TryAgainWithCredits".into()),
            id.clone()
        ),
        "a press sends it"
    );
    assert_eq!(
        shown(&json!({"retryable": true, "retryBlockedReason": credits})),
        (None, Some("SwitchProvider".into()), id.clone()),
        "its queue goes on by itself"
    );
    assert_eq!(
        shown(&json!({
            "retryable": true, "retryBlockedReason": credits, "heldUntilRetry": true,
            "turnPhase": "foreground",
        })),
        (
            Some("Interrupt".into()),
            Some("TryAgainWithCredits".into()),
            id.clone()
        ),
        "a press would stop the reply that runs"
    );
    assert_eq!(
        shown(&json!({
            "retryable": true, "retryBlockedReason": credits, "heldUntilRetry": true,
            "waitingReason": "remote_held",
        })),
        (None, Some("SwitchProvider".into()), id.clone()),
        "only its own computer can send it"
    );
    assert_eq!(
        shown(&json!({"waitingReason": "background_work"})),
        (
            Some("RunNow".into()),
            Some("WaitingBackgroundWork".into()),
            id
        ),
        "another reason to wait stays as it was"
    );
}

fn visual_ref() -> Value {
    let sha = "ab".repeat(32);
    json!({
        "version": 1, "visualId": "vis_0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b",
        "artifactId": format!("sha256-v1-{sha}"), "byteLength": 4096, "sha256": sha,
        "mediaType": "text/html", "title": "Latency by region", "maxHeight": 480,
        "heights": [[340, 212.5]],
    })
}

fn visual_result(visual: &Value, is_error: bool) -> Value {
    let mut result = json!({"type": "tool_result", "toolUseId": "toolu_1", "output": "Shown."});
    if !visual.is_null() {
        result["visualRef"] = visual.clone();
    }
    if is_error {
        result["isError"] = json!(true);
    }
    result
}

fn visual_rows(result: &Value, apart: bool, streaming: bool, expanded: bool) -> Vec<String> {
    let mut messages = vec![
        json!({"id": "user-1", "role": "user", "timestamp": 1,
            "blocks": [{"type": "text", "text": "Show me"}]}),
        json!({"id": "assistant-1", "role": "assistant", "timestamp": 2, "blocks": [
            {"type": "tool_use", "toolUseId": "toolu_0", "toolName": "Bash",
             "input": "{\"command\":\"ls\"}"},
            {"type": "tool_use", "toolUseId": "toolu_1",
             "toolName": "mcp__canopy__ShowVisual", "input": "{}"},
        ]}),
        json!({"id": "assistant-2", "role": "assistant", "timestamp": 4, "blocks": [
            {"type": "tool_use", "toolUseId": "toolu_2", "toolName": "Bash",
             "input": "{\"command\":\"pwd\"}"},
        ]}),
        json!({"id": "assistant-3", "role": "assistant", "timestamp": 5,
            "isStreaming": streaming, "blocks": [{"type": "text", "text": "Here it is."}]}),
    ];
    if apart {
        messages.insert(
            2,
            json!({"id": "result-1", "role": "user", "timestamp": 3, "blocks": [result]}),
        );
    } else {
        messages[1]["blocks"]
            .as_array_mut()
            .expect("blocks")
            .push(result.clone());
    }
    projected(&messages, streaming, expanded)
        .iter()
        .filter_map(|row| match row {
            Row::Message { .. } => Some("message".to_owned()),
            Row::Steps { .. } => Some("steps".to_owned()),
            Row::Visual { visual, .. } => {
                assert_eq!(visual.heights.as_deref(), Some(&[(340.0, 212.5)][..]));
                row.key()
            }
            _ => None,
        })
        .collect()
}

fn projected(messages: &[Value], streaming: bool, expanded: bool) -> Vec<Row> {
    let page = json!({
        "transcriptRevision": 1, "totalMessages": messages.len(), "messages": messages,
    });
    let snapshot = json!({
        "schemaVersion": 1, "projectId": "ws", "worktreeId": "wt", "revision": 1,
        "tabsFile": {"tabs": [{"id": "chat-v", "title": "Visuals"}]},
        "runtimeByChatId": {"chat-v": {
            "status": if streaming { "streaming" } else { "idle" }, "queuedMessageIds": []}},
    });
    let mut state = ChatState::new(ChatRef {
        project_id: "ws".into(),
        worktree_id: "wt".into(),
        id: "chat-v".into(),
        title: "Visuals".into(),
    });
    let (snapshot, page) = (dv(&snapshot), dv(&page));
    state
        .hydrate(
            object(&snapshot).unwrap(),
            object(&page).unwrap(),
            &mut Uids::default(),
        )
        .expect("hydrates");
    let text = FeedText {
        additional: String::new(),
    };
    let presented: Vec<_> = state
        .messages
        .iter()
        .filter_map(|m| present(m, &text, &BTreeMap::new(), ReplyContext::default()))
        .collect();
    let messages: Vec<_> = presented.iter().collect();
    let open = if expanded {
        HashSet::from(["user-1".to_owned()])
    } else {
        HashSet::new()
    };
    project(&messages, streaming, &open, &HashSet::new()).rows
}

#[test]
fn a_visual_leaves_the_newest_steps_of_a_running_turn_in_view() {
    let mut blocks: Vec<Value> = (2..6)
        .map(|n| {
            json!({"type": "tool_use", "toolUseId": format!("toolu_{n}"),
                "toolName": "Bash", "input": "{\"command\":\"ls\"}"})
        })
        .collect();
    blocks.push(json!({"type": "tool_use", "toolUseId": "toolu_1",
        "toolName": "mcp__canopy__ShowVisual", "input": "{}"}));
    blocks.push(visual_result(&visual_ref(), false));
    let mut messages = vec![
        json!({"id": "user-1", "role": "user", "timestamp": 1,
            "blocks": [{"type": "text", "text": "Show me"}]}),
        json!({"id": "assistant-1", "role": "assistant", "timestamp": 2, "blocks": blocks}),
    ];
    let folded = |messages: &[Value]| {
        let rows = projected(messages, true, false);
        assert!(rows.iter().any(|row| matches!(row, Row::Visual { .. })));
        rows.iter()
            .filter_map(|row| match row {
                Row::Run {
                    steps, shown_from, ..
                } => Some((*shown_from, steps.len())),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(folded(&messages), [(2, 5)], "the newest three stay in view");
    messages.push(
        json!({"id": "assistant-2", "role": "assistant", "timestamp": 3,
        "isStreaming": true, "blocks": [{"type": "text", "text": "Here it is."}]}),
    );
    assert_eq!(folded(&messages), [(5, 5)], "a reply folds them");
}

#[test]
fn a_visual_has_its_own_row_and_only_from_a_valid_reference() {
    const VISUAL: &str = "visual-assistant-1-toolu_1";
    const APART: &str = "visual-result-1-toolu_1";
    let shown = visual_result(&visual_ref(), false);
    assert_eq!(
        visual_rows(&shown, false, false, false),
        ["message", "steps", VISUAL, "message"],
        "a finished turn keeps it out of its closed steps"
    );
    for (streaming, expanded) in [(false, true), (true, false)] {
        let rows = visual_rows(&shown, false, streaming, expanded);
        assert_eq!(rows.iter().filter(|r| *r == VISUAL).count(), 1, "{rows:?}");
        assert_eq!(rows.last().map(String::as_str), Some("message"));
    }
    let rows = visual_rows(&shown, true, false, false);
    assert_eq!(rows.iter().filter(|r| *r == APART).count(), 1, "{rows:?}");

    let none = visual_rows(&visual_result(&Value::Null, false), false, false, false);
    assert_eq!(none, ["message", "steps", "message"]);
    let failed = visual_result(&visual_ref(), true);
    assert_eq!(visual_rows(&failed, false, false, false), none);
    for (field, value) in [
        ("version", json!(2)),
        ("visualId", json!("vis_../../etc")),
        (
            "artifactId",
            json!(format!("sha256-v1-{}", "cd".repeat(32))),
        ),
        ("sha256", json!("AB".repeat(32))),
        ("byteLength", json!(4 * 1024 * 1024 + 1)),
        ("byteLength", json!(-1)),
        ("byteLength", json!(1.5)),
        ("mediaType", json!("image/svg+xml")),
        ("title", json!("")),
        ("title", json!("x".repeat(121))),
        ("maxHeight", json!(79)),
        ("maxHeight", json!(2001)),
        ("heights", json!([[340]])),
        ("heights", json!([[340, 0]])),
        ("heights", json!(vec![[340, 200]; 33])),
    ] {
        let mut invalid = visual_ref();
        invalid[field] = value;
        let invalid = visual_result(&invalid, false);
        assert_eq!(
            visual_rows(&invalid, false, false, false),
            none,
            "{invalid}"
        );
    }
}

fn silence_feed(
    replies: &[Value],
    running: bool,
    bot_chat: bool,
) -> (Vec<String>, Vec<&'static str>) {
    let opening = json!({
        "id": "user-1", "role": "user", "timestamp": 1,
        "blocks": [{"type": "text", "text": "Anything new?"}],
    });
    let (mut shown, others) = silence_feed_after(opening, replies, running, bot_chat);
    assert_eq!(shown.remove(0), "Anything new?");
    (shown, others)
}

fn silence_feed_after(
    opening: Value,
    replies: &[Value],
    running: bool,
    bot_chat: bool,
) -> (Vec<String>, Vec<&'static str>) {
    let mut messages = vec![opening];
    messages.extend_from_slice(replies);
    let snapshot = dv(&json!({
        "schemaVersion": 1, "projectId": "ws", "worktreeId": "wt", "revision": 1,
        "tabsFile": {"tabs": [{"id": "chat-s", "title": "Quiet"}]},
        "runtimeByChatId": {"chat-s": {"status": "idle", "queuedMessageIds": []}},
    }));
    let page = dv(&json!({
        "transcriptRevision": 1, "totalMessages": messages.len(), "messages": messages,
    }));
    let mut state = ChatState::new(ChatRef {
        project_id: "ws".into(),
        worktree_id: "wt".into(),
        id: "chat-s".into(),
        title: "Quiet".into(),
    });
    state
        .hydrate(
            object(&snapshot).unwrap(),
            object(&page).unwrap(),
            &mut Uids::default(),
        )
        .expect("hydrates");
    let text = FeedText {
        additional: "More on your computer.".into(),
    };
    let presented: Vec<_> = state
        .messages
        .iter()
        .zip(reply_contexts(&state.messages, bot_chat, running))
        .filter_map(|(m, context)| present(m, &text, &BTreeMap::new(), context))
        .collect();
    let messages: Vec<_> = presented.iter().collect();
    let mut shown = Vec::new();
    let mut others = Vec::new();
    for row in project(&messages, running, &HashSet::new(), &HashSet::new()).rows {
        match row {
            Row::Message {
                uid, words: false, ..
            } => {
                let message = presented.iter().find(|m| m.uid == uid).unwrap();
                assert!(message.parts.iter().any(|p| p.kind == "tool_use"));
                others.push("card");
            }
            Row::Message { uid, .. } => {
                let message = presented.iter().find(|m| m.uid == uid).unwrap();
                let silent = message.parts.iter().find(|p| p.kind == "silent_turn");
                let input = silent
                    .and_then(|p| p.data.as_ref())
                    .and_then(|d| d.get("input").as_str());
                shown.push(match input {
                    Some(input) => format!("silent:{input}{}", message.text),
                    None => message.text.clone(),
                });
            }
            Row::Run { .. } => others.push("run"),
            Row::Steps { .. } => others.push("steps"),
            Row::Timer { .. } => others.push("working"),
            Row::TurnFooter { .. } => others.push("footer"),
            Row::ResponseActions { .. } => others.push("actions"),
            Row::Visual { .. } => others.push("visual"),
        }
    }
    (shown, others)
}

fn reply(id: &str, text: &str) -> Value {
    json!({"id": id, "role": "assistant", "timestamp": 2,
           "blocks": [{"type": "text", "text": text}]})
}

#[test]
fn a_silent_turn_never_shows_the_silence_token() {
    let stamped = |input: &str| {
        let mut message = reply("a-1", "[SILENCE]");
        message["silent"] = json!(true);
        message["silentInput"] = json!(input);
        message
    };
    for (message, note) in [
        (stamped("person"), "silent:person"),
        (stamped("background"), "silent:background"),
        (reply("a-1", "[SILENCE]"), "silent:person"),
        (reply("a-1", " [SILENCE]\n"), "silent:person"),
    ] {
        assert_eq!(
            silence_feed(&[message], false, true),
            (vec![note.to_owned()], vec![]),
            "a finished silent turn is its note, with nothing to copy"
        );
    }
    let (shown, others) =
        silence_feed(&[reply("a-1", "Checking."), stamped("person")], false, true);
    assert_eq!(shown, ["silent:person"], "the note is the turn's answer");
    assert_eq!(others, ["steps"]);

    let opened = |key: &str, value: Value| {
        let mut opening = json!({
            "id": "user-1", "role": "user", "timestamp": 1,
            "blocks": [{"type": "text", "text": "Task finished"}],
        });
        opening[key] = value;
        let steering = json!({
            "id": "user-2", "role": "user", "timestamp": 2,
            "blocks": [{"type": "text", "text": "More", "steering": {"startsTurn": false}}],
        });
        let replies = [steering, reply("a-1", "[SILENCE]")];
        silence_feed_after(opening, &replies, false, true)
            .0
            .pop()
            .unwrap()
    };
    assert_eq!(opened("userMessageSource", json!("human")), "silent:person");
    for (key, value) in [
        ("userMessageSource", json!("automation")),
        ("watcherFired", json!({"kind": "chat"})),
        ("agentSent", json!({"chatId": "chat-2"})),
        ("autoResume", json!({"attempt": 1})),
        ("hidden", json!(true)),
    ] {
        assert_eq!(opened(key, value), "silent:background", "{key}");
    }

    let steering = json!({
        "id": "user-2", "role": "user", "timestamp": 2,
        "blocks": [{"type": "text", "text": "More", "steering": {"startsTurn": false}}],
    });
    for running in [false, true] {
        let status = if running { "working" } else { "actions" };
        assert_eq!(
            silence_feed(
                &[reply("a-1", "[SILENCE]"), reply("a-2", "Done.")],
                running,
                true
            ),
            (vec!["Done.".to_owned()], vec![status]),
            "a turn that went on to answer has no note"
        );
        let steered = [
            reply("a-1", "[SILENCE]"),
            steering.clone(),
            reply("a-2", "Done."),
        ];
        assert_eq!(
            silence_feed(&steered, running, true),
            (vec!["More".to_owned(), "Done.".to_owned()], vec![status]),
            "nor does one steered to an answer"
        );
    }

    for mut message in [stamped("person"), reply("a-1", "[SILENCE]")] {
        message["blocks"].as_array_mut().unwrap().insert(
            0,
            json!({"type": "thinking", "text": "", "textRef": {"id": "t-1"}}),
        );
        assert_eq!(
            silence_feed(&[message], false, true),
            (
                vec!["silent:personMore on your computer.".to_owned()],
                vec![]
            ),
            "a notice beside the note is nothing to copy"
        );
    }

    let timer = |completed_at: i64| {
        json!({"id": "timer-1", "role": "system", "timestamp": 2,
               "blocks": [{"type": "turn_timer", "startedAt": 0, "completedAt": completed_at}]})
    };
    for message in [stamped("person"), reply("a-1", "[SILENCE]")] {
        assert_eq!(
            silence_feed(&[message, timer(3)], true, true).0,
            ["silent:person"],
            "a finished turn keeps its note while the next message is queued"
        );
    }
    assert!(
        silence_feed(&[timer(0), reply("a-1", "[SILENCE]")], true, true)
            .0
            .is_empty(),
        "an earlier turn's late timer settles nothing"
    );

    let mention = "A Bot ends a turn with [SILENCE].";
    assert_eq!(
        silence_feed(&[reply("a-1", mention)], false, true),
        (vec![mention.to_owned()], vec!["actions"]),
        "words that only mention the token stay"
    );

    let literal = reply("a-1", "[SILENCE]");
    assert_eq!(
        silence_feed(&[literal], false, false),
        (vec!["[SILENCE]".to_owned()], vec!["actions"]),
        "an ordinary chat shows its agent's words"
    );
    assert_eq!(
        silence_feed(&[stamped("person")], false, false).0,
        ["silent:person"],
        "the computer's own mark counts in any chat"
    );
}

#[test]
fn a_streaming_reply_is_held_back_while_it_may_be_the_silence_token() {
    for partial in ["[", "[SIL", "[SILENCE]"] {
        assert_eq!(
            silence_feed(&[reply("a-1", partial)], true, true),
            (vec![], vec!["working"]),
            "{partial} is held back"
        );
        let mut with_step = reply("a-1", partial);
        with_step["blocks"].as_array_mut().unwrap().insert(
            0,
            json!({"type": "tool_use", "toolUseId": "t-1", "toolName": "Bash",
                   "input": "{\"command\":\"ls\"}"}),
        );
        assert_eq!(
            silence_feed(&[with_step], true, true),
            (vec![], vec!["run", "working"]),
            "its steps still show"
        );
        let mut with_question = reply("a-1", partial);
        with_question["blocks"].as_array_mut().unwrap().insert(
            0,
            json!({"type": "tool_use", "toolUseId": "t-1", "toolName": "AskUserQuestion",
                   "input": "{\"questions\":[]}"}),
        );
        assert_eq!(
            silence_feed(&[with_question], true, true),
            (vec![], vec!["card", "working"]),
            "its question still shows"
        );
        assert_eq!(
            silence_feed(&[reply("a-1", partial)], true, false).0,
            [partial],
            "an ordinary chat holds nothing back"
        );
    }
    for text in ["[SILENCE] is a token.", "[Silent] mode is on.", "Done."] {
        assert_eq!(
            silence_feed(&[reply("a-1", text)], true, true),
            (vec![text.to_owned()], vec!["working"])
        );
    }
    assert_eq!(
        silence_feed(&[reply("a-1", "[")], false, true).0,
        ["["],
        "a finished reply is never held back"
    );
}
