//! Golden: Computer Connect core lifecycle (Rust), one core per store per
//! process.
//!
//! Through the production [`cc_core::open`] over the real encrypted store:
//!
//! - A second open of one store closes the core already open on it (its
//!   calls then fail `shutdown`), also when called from inside an async
//!   runtime, and leaves another store's core open.
//! - Another spelling of the same store (a symlinked directory) is the same
//!   store.
//! - A dropped core leaves nothing to close.
//!
//! On Android the activity and its Flutter engine can go while the process
//! stays, and the next engine opens the store again. Two live cores share a
//! device id, and the relay hands that device's connection back and forth
//! between them without end.
use cc_core::{Config, Core};
use std::{
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

const ORIGIN: &str = "https://app.canopy.invalid";

fn config(dir: &Path) -> Config {
    Config {
        origin: ORIGIN.into(),
        database_path: dir.join("core.sqlite").to_string_lossy().into_owned(),
        // base64url of [0x11; 32].
        wrapping_key: "ERERERERERERERERERERERERERERERERERERERERERE".into(),
        device_name: "Golden Phone".into(),
        platform: "linux".into(),
        client_version: None,
        user_agent: None,
    }
}

/// A path of its own under the temp directory, removed on drop.
struct Temp(PathBuf);
impl Temp {
    fn path(name: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        Self(
            std::env::temp_dir().join(format!("cc-one-core-{name}-{}-{nanos}", std::process::id())),
        )
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A fresh store directory; the app creates it before opening, too.
fn dir(name: &str) -> Temp {
    let dir = Temp::path(name);
    std::fs::create_dir_all(&dir.0).expect("temp dir");
    dir
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime")
}

/// `None` while the core is open, else the code its calls fail with.
fn ended(runtime: &tokio::runtime::Runtime, core: &Core) -> Option<String> {
    runtime.block_on(core.auth().status()).err().map(|e| e.code)
}

#[test]
fn a_second_open_of_one_store_closes_the_first() {
    let runtime = runtime();
    let one = dir("same");
    let other = dir("other");
    let first = cc_core::open(config(&one.0)).expect("first");
    let elsewhere = cc_core::open(config(&other.0)).expect("elsewhere");
    assert_eq!(ended(&runtime, &first), None, "first is open");

    // The next engine's isolate opens the same store.
    let second = cc_core::open(config(&one.0)).expect("second");
    assert_eq!(ended(&runtime, &first), Some("shutdown".into()));
    assert_eq!(ended(&runtime, &second), None, "second is open");
    assert_eq!(ended(&runtime, &elsewhere), None, "another store is kept");

    // From inside an async runtime, as the bindings' executor calls it.
    let third = runtime
        .block_on(async { cc_core::open(config(&one.0)) })
        .expect("third");
    assert_eq!(ended(&runtime, &second), Some("shutdown".into()));
    assert_eq!(ended(&runtime, &third), None);

    // A dropped core leaves nothing to close.
    drop(third);
    let fourth = cc_core::open(config(&one.0)).expect("fourth");
    assert_eq!(ended(&runtime, &fourth), None);
    assert_eq!(ended(&runtime, &elsewhere), None);
}

#[cfg(unix)]
#[test]
fn another_spelling_of_one_store_is_the_same_store() {
    let runtime = runtime();
    let real = dir("spelled");
    let link = Temp::path("link");
    std::os::unix::fs::symlink(&real.0, &link.0).expect("symlink");
    let first = cc_core::open(config(&real.0)).expect("first");
    let second = cc_core::open(config(&link.0)).expect("second");
    assert_eq!(ended(&runtime, &first), Some("shutdown".into()));
    assert_eq!(ended(&runtime, &second), None);
}
