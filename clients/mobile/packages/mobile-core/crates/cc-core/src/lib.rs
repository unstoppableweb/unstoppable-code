//! The composition root of the Computer Connect core: [`open`] builds the
//! runtime, the encrypted store, hosted auth and the relay connector and
//! wires them into the application services. Re-exports `cc_app::api`, the
//! one facade bindings wrap.
pub use cc_app::api::*;
pub use cc_infra::{AppAuthHttp, AppAuthRequest, AppAuthResponse};
use std::{
    collections::HashMap,
    path::Path,
    sync::{LazyLock, Mutex, PoisonError},
};

#[cfg(feature = "test-desktop")]
pub mod test_desktop;

/// Host platform hooks.
pub mod platform {
    /// Registers the Android `Context` for TLS trust evaluation.
    #[cfg(target_os = "android")]
    pub use cc_infra::android_init;
}

fn failure(code: &str) -> CoreFailure {
    CoreFailure {
        kind: FailureKind::Local,
        code: code.into(),
        message: None,
        status: None,
        protocol_version: None,
        retry_after: None,
        step: None,
    }
}
fn required(value: &str) -> Result<&str, CoreFailure> {
    if value.is_empty() || value.len() > 4096 {
        return Err(failure("invalid_input"));
    }
    Ok(value)
}

/// Opens a core with its own runtime (2 workers plus the blocking pool).
/// Fails `invalid_input`, `invalid_origin`, `invalid_key`, `storage_*` or
/// `invalid_platform` before anything runs.
///
/// One core per store per process: a core still open on the same origin
/// and database path is closed first ([`Core::close`]: its records stored,
/// its sessions and relay ended). On Android the activity, and with it the
/// Flutter engine and isolate that held the core, can go while the process
/// stays; the next engine opens the store again. Left open, the old core
/// keeps the device's relay connection under the same device id, and the
/// two replace each other on the relay without end. If that close fails,
/// this fails `runtime_init` or `native_panic` and the old core stays
/// registered, rather than opening a second core beside it.
///
/// Opens are serialized, closes included: an `open` waits while another
/// closes a core (at most the 3 s [`Core::close`] gives its records), so
/// two cores of one store never run at once. The old core's blocking pool
/// is not drained; a store write it still runs overlaps the new core's
/// reads under the store connection's 5 s busy timeout (rusqlite's default).
///
/// The app opens each store from one place (the UI isolate,
/// `rust_computer_connect.dart`, which notes this contract); any other
/// opener of the same store would close the core that place holds. Callers
/// create the store's directory first: the key resolves it, and an open
/// before it exists would key the same store apart.
pub fn open(config: Config) -> Result<Core, CoreFailure> {
    let key = (config.origin.clone(), store_key(&config.database_path));
    let mut open = OPEN.lock().unwrap_or_else(PoisonError::into_inner);
    open.retain(|_, core| core.upgrade().is_some());
    if let Some(previous) = open.get(&key).and_then(WeakCore::upgrade) {
        close_now(previous)?;
        open.remove(&key);
    }
    let (runtime, connectors) = prepare(&config)?;
    let core = assemble(runtime, connectors, config);
    open.insert(key, core.downgrade());
    Ok(core)
}

/// The cores [`open`] opened, by origin and store.
static OPEN: LazyLock<Mutex<HashMap<(String, String), WeakCore>>> = LazyLock::new(Default::default);

/// `path` with its directory resolved, so two spellings of one store (a
/// relative path, a symlinked directory) are one key. The store file may not
/// exist yet; an unresolvable directory keeps the path as given.
fn store_key(path: &str) -> String {
    let path = Path::new(path);
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        return path.to_string_lossy().into_owned();
    };
    let dir = if dir.as_os_str().is_empty() {
        Path::new(".")
    } else {
        dir
    };
    std::fs::canonicalize(dir)
        .map(|dir| dir.join(name))
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

/// Closes `core` before returning, on a thread of its own: the caller may
/// be on an async runtime, where blocking on another is not allowed.
fn close_now(core: Core) -> Result<(), CoreFailure> {
    let closing = std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| failure("runtime_init"))?;
        runtime.block_on(core.close());
        Ok(())
    });
    closing
        .join()
        .unwrap_or_else(|_| Err(failure("native_panic")))
}

/// The runtime and adapters for `config`, checked before anything runs.
fn prepare(
    config: &Config,
) -> Result<(tokio::runtime::Runtime, cc_infra::Connectors), CoreFailure> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("cc-core")
        .enable_all()
        .build()
        .map_err(|_| failure("runtime_init"))?;
    let connectors = cc_infra::open(
        &config.origin,
        &config.database_path,
        &config.wrapping_key,
        config.client_version.as_deref(),
        config.user_agent.as_deref(),
    )?;
    if !matches!(required(&config.platform)?, "darwin" | "linux") {
        return Err(failure("invalid_platform"));
    }
    required(&config.device_name)?;
    Ok((runtime, connectors))
}

fn assemble(
    runtime: tokio::runtime::Runtime,
    connectors: cc_infra::Connectors,
    config: Config,
) -> Core {
    cc_app::ports::assemble(cc_app::ports::Assembly {
        runtime,
        auth: connectors.auth,
        store: connectors.store,
        relays: connectors.relays,
        origin: config.origin,
        device_name: config.device_name,
        platform: config.platform,
    })
}
