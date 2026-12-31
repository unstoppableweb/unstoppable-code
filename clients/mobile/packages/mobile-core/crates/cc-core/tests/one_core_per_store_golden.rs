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
        wrapping_key: "ERERERERERERERERERERERERERERERERERERERERERE".into(),
        device_name: "Golden Phone".into(),
        platform: "linux".into(),
        client_version: None,
        user_agent: None,
    }
}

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

    let second = cc_core::open(config(&one.0)).expect("second");
    assert_eq!(ended(&runtime, &first), Some("shutdown".into()));
    assert_eq!(ended(&runtime, &second), None, "second is open");
    assert_eq!(ended(&runtime, &elsewhere), None, "another store is kept");

    let third = runtime
        .block_on(async { cc_core::open(config(&one.0)) })
        .expect("third");
    assert_eq!(ended(&runtime, &second), Some("shutdown".into()));
    assert_eq!(ended(&runtime, &third), None);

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
