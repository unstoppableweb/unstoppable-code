use base64::{Engine, engine::general_purpose::STANDARD};
use cc_protocol::{
    FailureKind,
    rpc::{self, MIN_PROTOCOL},
    v8::{Assembler, encode},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::Write;

const FRAGMENT: usize = 65_470;

fn vectors() -> Value {
    let mut de = serde_json::Deserializer::from_str(include_str!("fixtures/v8_vectors.json"));
    de.disable_recursion_limit();
    serde::Deserialize::deserialize(&mut de).expect("fixture parses")
}

fn with_stack(f: impl FnOnce() + Send + 'static) {
    std::thread::Builder::new()
        .stack_size(256 << 20)
        .spawn(f)
        .expect("thread")
        .join()
        .expect("no panic");
}

fn frames(case: &Value) -> Vec<Vec<u8>> {
    case["frames"]
        .as_array()
        .expect("frames")
        .iter()
        .map(|f| {
            STANDARD
                .decode(f.as_str().expect("base64"))
                .expect("base64")
        })
        .collect()
}

fn read(frames: &[Vec<u8>]) -> Value {
    let mut assembler = Assembler::default();
    for (i, frame) in frames.iter().enumerate() {
        match assembler.push(frame) {
            Ok(Some(value)) => {
                assert_eq!(i + 1, frames.len(), "value before the final fragment");
                return json!({ "ok": value });
            }
            Ok(None) => {}
            Err(error) => return json!({ "error": error.code }),
        }
    }
    panic!("no final fragment");
}

#[test]
fn desktop_messages_read_as_bridge_values() {
    with_stack(|| {
        let vectors = vectors();
        let cases = vectors["decode"].as_array().expect("decode cases");
        assert!(cases.len() >= 30);
        for case in cases {
            let name = case["name"].as_str().expect("name");
            let result = read(&frames(case));
            match case.get("result_json") {
                Some(expected) => {
                    assert_eq!(serde_json::to_string(&result).unwrap(), *expected, "{name}")
                }
                None => {
                    let digest: String = Sha256::digest(serde_json::to_string(&result).unwrap())
                        .iter()
                        .map(|b| format!("{b:02x}"))
                        .collect();
                    assert_eq!(digest, case["result_sha256"], "{name}");
                }
            }
        }
    });
}

#[test]
fn phone_messages_are_written_as_the_desktop_reads_them() {
    with_stack(|| {
        let vectors = vectors();
        for case in vectors["encode"].as_array().expect("encode cases") {
            let name = case["name"].as_str().expect("name");
            let written = encode(&case["bridge"]).unwrap_or_else(|e| panic!("{name}: {e:?}"));
            assert_eq!(written, frames(case), "{name}");
            for (i, fragment) in written.iter().enumerate() {
                let last = i + 1 == written.len();
                assert_eq!(fragment[0], u8::from(last), "{name} flags");
                if !last {
                    assert_eq!(fragment.len(), FRAGMENT + 1, "{name} size");
                }
            }
        }
    });
}

fn deflate(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
    encoder.write_all(bytes).expect("deflate");
    encoder.finish().expect("deflate")
}

#[test]
fn fragment_and_size_bounds() {
    let small = encode(&json!({"v": 1})).expect("encodes");
    let body = &small[0][1..];
    for bad in [
        vec![],
        [vec![4], body.to_vec()].concat(),
        [vec![0], body.to_vec()].concat(),
    ] {
        assert_eq!(
            Assembler::default().push(&bad).err().map(|e| e.code),
            Some("malformed_v8".to_owned())
        );
    }
    let compressed = vectors()["decode"]
        .as_array()
        .expect("decode cases")
        .iter()
        .find(|case| case["name"] == "size.compressed_fragments")
        .map(frames)
        .expect("compressed fragments case");
    assert_eq!(
        compressed.iter().map(|f| f[0]).collect::<Vec<_>>(),
        [2, 3],
        "compressed, then compressed and final"
    );
    assert!(read(&compressed).get("ok").is_some());
    let mut mixed = compressed.clone();
    mixed[0][0] = 0;
    assert_eq!(read(&mixed)["error"], "malformed_v8", "mixed flags refused");
    assert_eq!(
        Assembler::default()
            .push(&[vec![3u8], deflate(body)].concat())
            .expect("compressed message"),
        Some(json!({"v": 1}))
    );
    let padded = deflate(&[body, &vec![0u8; 1024]].concat());
    assert_eq!(
        Assembler::default()
            .push(&[vec![3u8], padded].concat())
            .expect("padded message"),
        Some(json!({"v": 1}))
    );
    let bomb = deflate(&[body, &vec![0u8; 13 * 1024 * 1024]].concat());
    assert!(bomb.len() < FRAGMENT);
    assert!(
        Assembler::default()
            .push(&[vec![3u8], bomb].concat())
            .is_err()
    );
    assert!(encode(&json!({"v": "x".repeat(17 * 1024 * 1024)})).is_err());
}

#[test]
fn refusals_envelopes_and_versions() {
    let long = format!("{}🦀tail", "a".repeat(4095));
    let refused = rpc::refusal(&json!({"code": "remote_channel_unavailable", "message": long}));
    assert_eq!(refused.kind, FailureKind::Refused);
    assert_eq!(refused.code, "remote_channel_unavailable");
    assert_eq!(refused.message.as_deref(), Some("a".repeat(4095).as_str()));
    let bare = rpc::refusal(&json!({}));
    assert_eq!(bare.code, "desktop_refused");
    assert_eq!(
        bare.message.as_deref(),
        Some("The desktop refused the request.")
    );

    let session = [7u8; 16];
    let frame = rpc::envelope("AAAAAAAAAAAAAAAAAAAAAA", &session, 32, b"body").expect("frame");
    assert_eq!(&frame[..2], &[1, 22]);
    assert_eq!(&frame[2..24], b"AAAAAAAAAAAAAAAAAAAAAA");
    assert_eq!(frame[24], 32);
    assert_eq!(&frame[25..41], &session);
    assert_eq!(&frame[41..], b"body");
    assert!(rpc::envelope("short", &session, 32, b"").is_err());
    assert!(rpc::envelope("AAAAAAAAAAAAAAAAAAAAAA", &session, 32, &[0; 65_500]).is_err());

    assert_eq!(
        rpc::hello_params(MIN_PROTOCOL),
        json!({
            "version": {"protocolVersion": 7, "appVersion": "mobile-prototype"},
            "webPreview": {"version": 1},
        })
    );
    let offered =
        |v: Value| json!({"version": {"protocolVersion": 22}, "features": {"webPreview": v}});
    assert!(rpc::offers_web_preview(&offered(
        json!({"version": 1, "maxStreams": 256})
    )));
    assert!(!rpc::offers_web_preview(&offered(json!({"version": 0}))));
    assert!(!rpc::offers_web_preview(
        &json!({"version": {"protocolVersion": 22}, "features": {}})
    ));
    let hello = |v: Value| json!({"version": {"protocolVersion": v}});
    assert_eq!(rpc::read_version(&hello(json!(22))).expect("version"), 22);
    let old = rpc::read_version(&hello(json!(6))).expect_err("too old");
    assert_eq!(
        (old.code.as_str(), old.protocol_version),
        ("desktop_update_required", Some(6))
    );
    assert_eq!(
        rpc::read_version(&hello(json!("x")))
            .expect_err("unreadable")
            .code,
        "unreadable_version"
    );
    assert_eq!(
        rpc::check_version(&hello(json!(21)), 22)
            .expect_err("changed")
            .code,
        "protocol_changed"
    );
}
