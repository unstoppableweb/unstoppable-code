pub use cc_app::api::*;
pub use cc_infra::{AppAuthHttp, AppAuthRequest, AppAuthResponse};
use std::{
    collections::HashMap,
    path::Path,
    sync::{LazyLock, Mutex, PoisonError},
};

#[cfg(feature = "test-desktop")]
pub mod test_desktop;

pub mod platform {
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

static OPEN: LazyLock<Mutex<HashMap<(String, String), WeakCore>>> = LazyLock::new(Default::default);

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
    .with_live_share(connectors.live_share)
}
