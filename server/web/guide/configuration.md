# Web configuration reference

<!-- Generated from `apps/web/src/lib/config/env-schema.ts`. Do not edit by hand. -->

Every environment setting the web server reads under the `selfhost` profile. The Docker entrypoint's boot check (`apps/web/docker/start.mjs`) fails on a missing required setting or an invalid value and names each one; it never prints a value. With `NODE_ENV=production` it also refuses every set `CANOPY_PORTAL_E2E*` variable, which only the test harness uses, and the server refuses to start with one set.

## Profiles

`CANOPY_WEB_PROFILE` selects the profile: `hosted` (the default when unset or empty) or `selfhost`. Any other value stops the boot check.

### Required under `selfhost`

- `AUTH_PASSWORD_PEPPER`
- `BETTER_AUTH_SECRET`
- `BETTER_AUTH_URL`
- `DATABASE_URL`
- `SECRET_ENCRYPTION_KEY_V<n>`

`SECRET_ENCRYPTION_KEY_V<n>` means the key for the active version: `SECRET_ENCRYPTION_ACTIVE_VERSION`, default 1. It must decode from base64 to 32 bytes.

Under `selfhost` the boot check also fails when `BETTER_AUTH_URL` is not an absolute `http(s)` URL or `CANOPY_FLAGS_FILE` is unusable, and warns when a hosted-only setting is set, when `BETTER_AUTH_URL` uses `http` on a non-loopback host, and when neither Agentic Core nor the device relay is configured.

### Self-host notes

- **Host.** Under `selfhost` the `BETTER_AUTH_URL` hostname serves the default brand. Only that one name: a `www.` variant, an internal service name or a second domain returns 404 unless `CANOPY_WEB_ALLOW_UNKNOWN_HOST_DEFAULT=true`. A container health check addressed by service name gets a 404 unless it uses a loopback address.
- **Signed-in pages.** With only the required settings, sign-in works but `/chat` returns 404. Remote Control needs `DEVICE_RELAY_URL` and `DEVICE_RELAY_TOKEN_SECRET`; cloud chats need the three Agentic Core connection settings. Without Agentic Core, `/api/cloud/*` answers 501 `{ "error": "capability_unavailable" }` to signed-in callers.
- **Feature flags.** Without `LAUNCHDARKLY_SDK_KEY`, flags take the self-host defaults (`apps/web/config/selfhost-flags.json`), overridden by `CANOPY_FLAGS_FILE`. Values apply to every user, with no targeting; a change needs a restart, and every workload must mount the same file. An unknown key, a wrong type or a relative path stops startup.
- **Web core identity.** Under `selfhost`, `LOGGER_ENV` and `CANOPY_WEB_CORE_{RUNTIME_ID,HOST_ID}` default to `selfhost` and `CANOPY_WEB_CORE_DATA_AUTHORITY` to the `BETTER_AUTH_URL` origin. A set value wins. While the data authority is unset, changing `BETTER_AUTH_URL` changes the authority ID.
- **Client addresses.** `CANOPY_TRUSTED_PROXY_HOPS` is how many addresses your proxies add to `X-Forwarded-For` after the visitor's: `0` for one proxy that writes the visitor's address last, `1` when it writes its own address after that. Too low puts unrelated visitors under one rate limit. Too high trusts an address the caller wrote. `2` or more works only behind Fastly.
- **Marketing pages.** `CANOPY_WEB_MARKETING_SITE` defaults to `on`, but marketing pages render only for a brand with a marketing block (`CANOPY_WEB_DEFAULT_BRAND`).

## Settings

### Core and database

| Setting                                     | Self-host | Default        | Secret file | Description                                                                                           |
| ------------------------------------------- | --------- | -------------- | ----------- | ----------------------------------------------------------------------------------------------------- |
| `CANOPY_DB_POOL_CONNECTION_TIMEOUT_MS`      | Optional  |                |             | Database pool connection timeout, in milliseconds.                                                    |
| `CANOPY_DB_POOL_MAX`                        | Optional  |                |             | Maximum database pool connections.                                                                    |
| `CANOPY_DB_QUERY_CONCURRENCY`               | Optional  |                |             | Maximum concurrent database queries per fan-out.                                                      |
| `CANOPY_REALTIME_MAX_SUBSCRIBERS_PER_SCOPE` | Optional  |                |             | Maximum realtime subscribers per scope.                                                               |
| `CANOPY_REALTIME_STREAM_ENABLED`            | Optional  | `true`         |             | Enables realtime event streams over PostgreSQL LISTEN. Off, web /chat has no cloud chats.             |
| `CANOPY_SECRET_FILES_DIR`                   | Optional  | `/run/secrets` |             | Directory the Docker entrypoint loads secret files from.                                              |
| `CANOPY_TRUSTED_PROXY_HOPS`                 | Optional  |                |             | Number of trusted reverse proxies in front of the app, for client IP resolution.                      |
| `DATABASE_HOST`                             | Optional  |                |             | Database host, used to assemble `DATABASE_URL`.                                                       |
| `DATABASE_NAME`                             | Optional  |                |             | Database name, used to assemble `DATABASE_URL`.                                                       |
| `DATABASE_PASSWORD`                         | Optional  |                | Yes         | Database password, used to assemble `DATABASE_URL`.                                                   |
| `DATABASE_PORT`                             | Optional  | `5432`         |             | Database port.                                                                                        |
| `DATABASE_SCHEMA`                           | Optional  | `public`       |             | Database schema.                                                                                      |
| `DATABASE_SSL_MODE`                         | Optional  |                |             | libpq `sslmode` for the assembled URL.                                                                |
| `DATABASE_URL`                              | Required  |                | Yes         | PostgreSQL connection URL. The Docker entrypoint assembles it from the `DATABASE_*` parts when unset. |
| `DATABASE_USER`                             | Optional  |                |             | Database user, used to assemble `DATABASE_URL`.                                                       |
| `PGPORT`                                    | Optional  |                |             | PostgreSQL port for the realtime listener, when it is not in the URL.                                 |

### Authentication

| Setting                                     | Self-host | Default  | Secret file | Description                                                                                                                                                   |
| ------------------------------------------- | --------- | -------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APPLE_CLIENT_ID`                           | Optional  |          |             | Sign in with Apple client ID, also used as the iOS app bundle identifier for native sign-in. Unset turns Apple sign-in off.                                   |
| `AUTH_EMAIL_CRON_SECRET`                    | Optional  |          | Yes         | Shared secret for the email-auth maintenance job.                                                                                                             |
| `AUTH_PASSWORD_PEPPER`                      | Required  |          | Yes         | Pepper mixed into password hashes. Never change it after users sign up.                                                                                       |
| `AUTH_SECRET`                               | Optional  |          |             | Legacy session secret read by the OAuth token backfill.                                                                                                       |
| `BETTER_AUTH_SECRET`                        | Required  |          | Yes         | Session signing secret.                                                                                                                                       |
| `BETTER_AUTH_SECRETS`                       | Optional  |          |             | Versioned signing secrets for rotation, newest first. The first one signs.                                                                                    |
| `BETTER_AUTH_URL`                           | Required  |          |             | The app's public origin, for example `https://canopy.example.com`. Under `selfhost` its hostname serves the default brand.                                    |
| `CANOPY_BEARER_AUTH_FAILURE_MAX_GLOBAL`     | Optional  | `600`    |             | Failed bearer authentications allowed within the window, together, from requests with no resolvable client IP. Tokens that authenticated recently are exempt. |
| `CANOPY_BEARER_AUTH_FAILURE_MAX_PER_IP`     | Optional  | `60`     |             | Failed bearer authentications allowed per trusted client IP within the window. Tokens that authenticated recently are exempt.                                 |
| `CANOPY_BEARER_AUTH_FAILURE_MAX_PER_TOKEN`  | Optional  | `20`     |             | Failed bearer authentications allowed per token within the window.                                                                                            |
| `CANOPY_BEARER_AUTH_FAILURE_WINDOW_SECONDS` | Optional  | `60`     |             | Window, in seconds, over which failed bearer authentications are counted before further attempts get 429.                                                     |
| `CANOPY_SIGN_UP`                            | Optional  | `closed` |             | `closed`: only people with an invite can create an account. `open`: anyone can sign up. Wins over the auto-activate sign-ups flag.                            |
| `CANOPY_WEB_OIDC_AUTHORIZATION_URL`         | Optional  |          |             | OIDC authorization endpoint.                                                                                                                                  |
| `CANOPY_WEB_OIDC_CLIENT_ID`                 | Optional  |          |             | OIDC client ID.                                                                                                                                               |
| `CANOPY_WEB_OIDC_CLIENT_SECRET`             | Optional  |          | Yes         | OIDC client secret.                                                                                                                                           |
| `CANOPY_WEB_OIDC_DISCOVERY_URL`             | Optional  |          |             | OIDC discovery document URL.                                                                                                                                  |
| `CANOPY_WEB_OIDC_ISSUER`                    | Optional  |          |             | OIDC sign-in issuer.                                                                                                                                          |
| `CANOPY_WEB_OIDC_JWKS_URL`                  | Optional  |          |             | OIDC JWKS endpoint.                                                                                                                                           |
| `CANOPY_WEB_OIDC_TOKEN_URL`                 | Optional  |          |             | OIDC token endpoint.                                                                                                                                          |
| `CANOPY_WEB_OIDC_USERINFO_URL`              | Optional  |          |             | OIDC userinfo endpoint.                                                                                                                                       |
| `CANOPY_WEB_SIGN_IN_MODE`                   | Optional  |          |             | Which web sign-in flow the app offers.                                                                                                                        |
| `GITHUB_CLIENT_ID`                          | Optional  |          | Yes         | GitHub OAuth client ID.                                                                                                                                       |
| `GITHUB_CLIENT_SECRET`                      | Optional  |          | Yes         | GitHub OAuth client secret.                                                                                                                                   |
| `GOOGLE_CLIENT_ID`                          | Optional  |          |             | Google OAuth client ID.                                                                                                                                       |
| `GOOGLE_CLIENT_SECRET`                      | Optional  |          | Yes         | Google OAuth client secret.                                                                                                                                   |
| `OAUTH_TOKEN_STORAGE_MODE`                  | Optional  |          |             | How connected-account OAuth tokens are stored.                                                                                                                |
| `PWNED_PASSWORDS_API_URL`                   | Optional  |          |             | Breached-password range API URL. Unset uses the public Pwned Passwords API under hosted; under selfhost the check runs only when this is set.                 |

### Secret encryption

| Setting                            | Self-host | Default | Secret file | Description                                                                                                                                                                             |
| ---------------------------------- | --------- | ------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SECRET_ENCRYPTION_ACTIVE_VERSION` | Optional  | `1`     |             | Version of the active encryption key, `1` or `v1`. Selects `SECRET_ENCRYPTION_KEY_V<n>`.                                                                                                |
| `SECRET_ENCRYPTION_KEY_V<n>`       | Required  |         | Yes         | Base64-encoded 32-byte encryption key for version `<n>`. The key for the active version is required under `selfhost`. Keep earlier versions set while data encrypted with them remains. |

### Profile and hosts

| Setting                                 | Self-host | Default  | Secret file | Description                                                                                                                                               |
| --------------------------------------- | --------- | -------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CANOPY_WEB_ALLOW_UNKNOWN_HOST_DEFAULT` | Optional  |          |             | Set to `true` to serve the default brand on every unknown host in production. Under `selfhost` only the `BETTER_AUTH_URL` hostname is trusted without it. |
| `CANOPY_WEB_DEFAULT_BRAND`              | Optional  |          |             | Brand served on loopback and trusted unknown hosts.                                                                                                       |
| `CANOPY_WEB_PROFILE`                    | Optional  | `hosted` |             | Deployment profile: `hosted` or `selfhost`. Unset or empty means `hosted`. Any other value stops the boot check.                                          |
| `CANOPY_WEB_SEARCH_INDEXING`            | Optional  |          |             | Allows search engines to index the site.                                                                                                                  |
| `CSP_MODE`                              | Optional  |          |             | Content Security Policy mode.                                                                                                                             |

### Feature flags

| Setting                              | Self-host | Default | Secret file | Description                                                                                                                                                                                          |
| ------------------------------------ | --------- | ------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CANOPY_FLAGS_FILE`                  | Optional  |         |             | Absolute path to a JSON file of flag values, keyed by flag key. Applies to every user, needs a restart to change, and must be mounted in every workload. Ignored when `LAUNCHDARKLY_SDK_KEY` is set. |
| `CANOPY_MODEL_LIBRARY_PURCHASE_GATE` | Optional  |         |             | Local override for the model library purchase gate.                                                                                                                                                  |
| `LAUNCHDARKLY_SDK_KEY`               | Optional  |         | Yes         | LaunchDarkly server SDK key. When set, LaunchDarkly evaluates every flag and `CANOPY_FLAGS_FILE` is ignored.                                                                                         |

### AI gateway and model routing

| Setting                               | Self-host | Default | Secret file | Description                                     |
| ------------------------------------- | --------- | ------- | ----------- | ----------------------------------------------- |
| `AI_GATEWAY_API_KEY`                  | Optional  |         | Yes         | AI gateway API key for the LLM proxy.           |
| `AI_GATEWAY_BASE_URL`                 | Optional  |         |             | AI gateway base URL.                            |
| `LLM_PROXY_CODEX_OPENAI_ONLY_ENABLED` | Optional  |         |             | Routes Codex requests to OpenAI only.           |
| `LLM_PROXY_SAFETY_IDENTIFIER_ENABLED` | Optional  |         |             | Sends a safety identifier with OpenAI requests. |

### AI credits and billing

| Setting                                          | Self-host | Default | Secret file | Description                                      |
| ------------------------------------------------ | --------- | ------- | ----------- | ------------------------------------------------ |
| `AI_CREDITS_SESSION_CEILING_CREDITS`             | Optional  |         |             | Per-session credit ceiling.                      |
| `AI_CREDITS_SESSION_CONCURRENCY_LIMIT`           | Optional  |         |             | Concurrent sessions per credit token.            |
| `AI_CREDITS_SESSION_MISSING_USAGE_FLOOR_CREDITS` | Optional  |         |             | Credits charged when a session reports no usage. |
| `AI_CREDITS_SESSION_TOKEN_RETENTION_HOURS`       | Optional  |         |             | Hours to keep session credit tokens.             |
| `AI_CREDITS_USER_CONCURRENCY_LIMIT`              | Optional  |         |             | Concurrent sessions per user.                    |
| `CANOPY_AI_CREDIT_TOP_UP_FEE_PERCENT`            | Optional  |         |             | Fee percentage on credit top-ups.                |
| `CANOPY_BILLING_CREDIT_EXPIRY_DISABLED`          | Optional  |         |             | Disables credit expiry.                          |
| `CANOPY_BILLING_CRON_SECRET`                     | Optional  |         | Yes         | Shared secret for the internal billing jobs.     |
| `CANOPY_BILLING_SANDBOX_SETTLEMENT_DISABLED`     | Optional  |         |             | Disables sandbox spend settlement.               |
| `CANOPY_DEFAULT_TRIAL_DAYS`                      | Optional  |         |             | Default trial length, in days.                   |
| `STRIPE_PUBLISHABLE_KEY`                         | Optional  |         |             | Stripe publishable key.                          |
| `STRIPE_SECRET_KEY`                              | Optional  |         | Yes         | Stripe secret key.                               |
| `STRIPE_WEBHOOK_SECRET`                          | Optional  |         | Yes         | Stripe webhook signing secret.                   |

### Object storage

| Setting                                        | Self-host | Default     | Secret file | Description                                                                                                                                                                                                                             |
| ---------------------------------------------- | --------- | ----------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CANOPY_IMAGE_MODERATION`                      | Optional  | `off`       |             | Moderation of uploaded avatars and logos: `vision` (Cloud Vision SafeSearch) or `off`. Unset means `vision` under `hosted` and `off` under `selfhost`. With `off`, or off GCS, uploads are still checked to be PNG, JPEG or GIF images. |
| `CANOPY_LIVE_ARTIFACTS_DISABLED`               | Optional  |             |             | Turns live artifacts off: creating, re-pointing and connecting refuse, viewers see the offline state, and the artifact gateway is told to close every connection it is asked about.                                                     |
| `CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED` | Optional  |             |             | Pauses every shared artifact public link.                                                                                                                                                                                               |
| `CANOPY_SHARED_ARTIFACT_PUBLICATION_DISABLED`  | Optional  |             |             | Disables shared artifact publication (stage, upload, commit, republish).                                                                                                                                                                |
| `CANOPY_SHARED_CONTAINER_GC_DISABLED`          | Optional  |             |             | Disables shared-container and shared artifact garbage collection, including retirement of legacy worktree and Cowork shares. Expired owner-departure notices are still pruned.                                                          |
| `CANOPY_STORAGE_BACKEND`                       | Optional  | `local`     |             | Object storage backend: `gcs` (Google Cloud Storage), `s3` (any S3-compatible store) or `local` (a directory on disk). Unset means `gcs` under `hosted` and `local` under `selfhost`.                                                   |
| `CANOPY_STORAGE_LOCAL_DIR`                     | Optional  |             |             | Directory the `local` backend stores objects in; must be an absolute path. Unset means `.data/storage` under the working directory; the Docker image sets `/var/lib/canopy/storage`. The web server and the workers must share it.      |
| `CANOPY_STORAGE_S3_ACCESS_KEY_ID`              | Optional  |             |             | Static access key id for the `s3` backend. Ambient AWS credentials are never used.                                                                                                                                                      |
| `CANOPY_STORAGE_S3_BUCKET`                     | Optional  |             |             | Bucket of the `s3` backend. Each logical store uses its own key prefix in it.                                                                                                                                                           |
| `CANOPY_STORAGE_S3_ENDPOINT`                   | Optional  |             |             | Endpoint of the S3-compatible store for the `s3` backend (for example MinIO or R2). Unset means AWS S3.                                                                                                                                 |
| `CANOPY_STORAGE_S3_FORCE_PATH_STYLE`           | Optional  |             |             | Address the `s3` backend bucket path-style (`<endpoint>/<bucket>`), as MinIO needs.                                                                                                                                                     |
| `CANOPY_STORAGE_S3_REGION`                     | Optional  | `us-east-1` |             | Region of the `s3` backend bucket.                                                                                                                                                                                                      |
| `CANOPY_STORAGE_S3_SECRET_ACCESS_KEY`          | Optional  |             | Yes         | Static secret access key for the `s3` backend.                                                                                                                                                                                          |
| `CANOPY_STORAGE_TRANSCRIPTS_ENABLED`           | Optional  |             |             | Lets transcript archive and export use the `local` or `s3` backend. Set the same value on the web server and both transcript workers; turning it off after bodies were archived makes them unreadable. Ignored on `gcs`.                |
| `GCS_PUBLIC_ASSETS_BUCKET`                     | Optional  |             |             | Bucket for public user assets on the `gcs` backend. No default.                                                                                                                                                                         |
| `GCS_RUNTIME_SERVICE_ACCOUNT`                  | Optional  |             |             | Service account used to sign storage URLs and call Cloud Vision on the `gcs` backend.                                                                                                                                                   |
| `GCS_SHARED_CONTAINERS_BUCKET`                 | Optional  |             |             | Bucket of the `shared-containers` object store, which holds shared artifacts, on the `gcs` backend.                                                                                                                                     |
| `GCS_SHARED_CONTAINERS_SIGNED_URL_TTL_SECONDS` | Optional  |             |             | Lifetime of shared-container upload and download URLs, in seconds. Applies to every backend despite its `GCS_` name.                                                                                                                    |
| `GCS_TRANSCRIPT_ARCHIVE_BUCKET`                | Optional  |             |             | Bucket for transcript archives and exports on the `gcs` backend.                                                                                                                                                                        |
| `GCS_USER_IMAGES_QUARANTINE_BUCKET`            | Optional  |             |             | Bucket for uploaded images awaiting moderation on the `gcs` backend. No default.                                                                                                                                                        |
| `LOCAL_GS_UPLOAD_KEY`                          | Optional  |             |             | Local Google Cloud service-account key for storage and Cloud Vision on the `gcs` backend.                                                                                                                                               |

### Email delivery

| Setting                     | Self-host | Default    | Secret file | Description                                                                                                                                                                                                                              |
| --------------------------- | --------- | ---------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CANOPY_EMAIL_FROM_ADDRESS` | Optional  |            |             | The From address on every email the app sends over SMTP or the console.                                                                                                                                                                  |
| `CANOPY_EMAIL_FROM_NAME`    | Optional  |            |             | The From display name. Defaults to the brand's display name.                                                                                                                                                                             |
| `CANOPY_EMAIL_TRANSPORT`    | Optional  | `smtp`     |             | How the app sends email: `smtp`, `console` (development only: it logs messages, including verification codes, and is refused in production) or `pubsub` (hosted only).                                                                   |
| `CANOPY_SMTP_HOST`          | Optional  |            |             | SMTP server host. Without it (and `CANOPY_EMAIL_FROM_ADDRESS`) no verification, invite or password reset email is sent, and only admins created with `selfhost:create-admin` can sign in.                                                |
| `CANOPY_SMTP_PASSWORD`      | Optional  |            | Yes         | SMTP authentication password.                                                                                                                                                                                                            |
| `CANOPY_SMTP_PORT`          | Optional  |            |             | SMTP server port. Defaults to `587`, or `465` when `CANOPY_SMTP_SECURE` is `tls`.                                                                                                                                                        |
| `CANOPY_SMTP_SECURE`        | Optional  | `starttls` |             | SMTP connection security: `starttls` (upgrade required), `tls` (implicit TLS) or `none` (never upgrades; refused with credentials on a non-loopback host). Certificates are always verified; use `NODE_EXTRA_CA_CERTS` for a private CA. |
| `CANOPY_SMTP_TIMEOUT_MS`    | Optional  | `10000`    |             | Deadline for one email submission, in milliseconds, also used as the connection, greeting and socket timeouts.                                                                                                                           |
| `CANOPY_SMTP_USERNAME`      | Optional  |            |             | SMTP authentication username.                                                                                                                                                                                                            |

### Agentic Core (cloud chats)

| Setting                             | Self-host | Default | Secret file | Description                                                                                 |
| ----------------------------------- | --------- | ------- | ----------- | ------------------------------------------------------------------------------------------- |
| `AGENTIC_CORE_AUTH_TOKEN`           | Optional  |         | Yes         | Agentic Core bearer token.                                                                  |
| `AGENTIC_CORE_BASE_URL`             | Optional  |         |             | Agentic Core API base URL. Cloud chats need all three `AGENTIC_CORE_*` connection settings. |
| `AGENTIC_CORE_CLOUD_AGENT_ID`       | Optional  |         |             | Agent definition used for cloud chats.                                                      |
| `AGENTIC_CORE_ENABLED`              | Optional  |         |             | Helm's cloud kill switch. `false` closes the cloud surface even when it is configured.      |
| `AGENTIC_CORE_SANDBOX_SPEND_MARKUP` | Optional  | `1.2`   |             | Sandbox spend multiplier.                                                                   |

### Web core identity

| Setting                               | Self-host | Default | Secret file | Description                                                                                                                                                         |
| ------------------------------------- | --------- | ------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CANOPY_WEB_CORE_DATA_AUTHORITY`      | Optional  |         |             | Canonical data authority of the web core (the database). Required in production under `hosted`; `selfhost` derives the `BETTER_AUTH_URL` origin.                    |
| `CANOPY_WEB_CORE_HOST_ID`             | Optional  |         |             | Web core host ID (the cluster or region). Required in production under `hosted`; `selfhost` derives `selfhost`.                                                     |
| `CANOPY_WEB_CORE_OPEN_MAX_PER_CLIENT` | Optional  | `60`    |             | Web core connections one client (desktop key or browser session) may open within the window, per server process, before further opens get 429. 0 turns the cap off. |
| `CANOPY_WEB_CORE_OPEN_WINDOW_SECONDS` | Optional  | `60`    |             | Window, in seconds, over which web core connection opens are counted per client, per server process.                                                                |
| `CANOPY_WEB_CORE_RUNTIME_ID`          | Optional  |         |             | Web core runtime ID (the release). Required in production under `hosted`; `selfhost` derives `selfhost`.                                                            |

### Device and pipeline relays

| Setting                                | Self-host | Default | Secret file | Description                                                                                                                                                                                              |
| -------------------------------------- | --------- | ------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ARTIFACT_GATEWAY_ACCESS_SECRET`       | Optional  |         | Yes         | Bearer token the artifact gateway presents on its access checks and presence reports, and the web app presents on revoke calls; at least 32 characters.                                                  |
| `ARTIFACT_GATEWAY_TOKEN_SECRET`        | Optional  |         | Yes         | HMAC secret that signs live artifact connector tokens and viewer codes, shared with the artifact gateway; at least 32 characters.                                                                        |
| `CANOPY_ARTIFACT_GATEWAY_INTERNAL_URL` | Optional  |         |             | Origin of the artifact gateway's internal service, reachable only from the web app. Unshare and takedown call its revoke route there; without it they rely on the access re-check interval.              |
| `CANOPY_LIVE_ARTIFACT_SHARE_DOMAIN`    | Optional  |         |             | Share domain live artifacts are served from, such as `live.example.com`: a host name with no scheme, port or path that never carries the web sign-in cookies. Without it live artifacts are unavailable. |
| `DEVICE_RELAY_REVOCATIONS_SECRET`      | Optional  |         | Yes         | Bearer secret the device relay presents to pull the revoked-token list. Unset, the pull route refuses and the relay keeps checking tokens only at connect.                                               |
| `DEVICE_RELAY_TOKEN_SECRET`            | Optional  |         | Yes         | HMAC secret shared with the device relay.                                                                                                                                                                |
| `DEVICE_RELAY_URL`                     | Optional  |         |             | Device relay URL. Remote Control, and so `/chat` without cloud, needs it and `DEVICE_RELAY_TOKEN_SECRET`.                                                                                                |
| `PIPELINE_RELAY_TOKEN_SECRET`          | Optional  |         | Yes         | HMAC secret shared with the pipeline relay.                                                                                                                                                              |
| `PIPELINE_RELAY_URL`                   | Optional  |         |             | Pipeline relay URL for cloud runs.                                                                                                                                                                       |
| `PIPELINE_RUNNER_LAYER_DIGEST`         | Optional  |         |             | Cloud runner layer digest.                                                                                                                                                                               |
| `PIPELINE_RUNNER_LAYER_URL`            | Optional  |         |             | Cloud runner layer download URL.                                                                                                                                                                         |
| `PIPELINE_RUNNER_SESSION_SECRET`       | Optional  |         | Yes         | Cloud runner session secret.                                                                                                                                                                             |
| `VOICE_TURN_HOST`                      | Optional  |         |             | TURN server hostname for phone voice calls, without scheme or port. Phone call TURN credentials need it and `VOICE_TURN_SECRET`.                                                                         |
| `VOICE_TURN_SECRET`                    | Optional  |         | Yes         | Shared secret of the TURN server (coturn `static-auth-secret`), at least 32 characters.                                                                                                                  |

### Mobile push

| Setting                    | Self-host | Default | Secret file | Description                                    |
| -------------------------- | --------- | ------- | ----------- | ---------------------------------------------- |
| `FCM_SERVICE_ACCOUNT_JSON` | Optional  |         | Yes         | Firebase Cloud Messaging service account JSON. |

### Slack

| Setting                              | Self-host | Default | Secret file | Description                                     |
| ------------------------------------ | --------- | ------- | ----------- | ----------------------------------------------- |
| `SLACK_APP_CLIENT_SECRET`            | Optional  |         | Yes         | Slack app client secret.                        |
| `SLACK_APP_ID`                       | Optional  |         |             | Slack app ID.                                   |
| `SLACK_APP_INSTALL_URL`              | Optional  |         |             | Slack app install URL.                          |
| `SLACK_APP_SIGNING_SECRET`           | Optional  |         | Yes         | Slack request signing secret.                   |
| `SLACK_DISPATCH_PUBSUB_SUBSCRIPTION` | Optional  |         |             | Pub/Sub subscription for Slack dispatch.        |
| `SLACK_DISPATCH_PUBSUB_TOPIC`        | Optional  |         |             | Pub/Sub topic for Slack dispatch.               |
| `SLACK_REPLY_PUBSUB_SUBSCRIPTION`    | Optional  |         |             | Pub/Sub subscription for Slack replies.         |
| `SLACK_REPLY_PUBSUB_TOPIC`           | Optional  |         |             | Pub/Sub topic for Slack replies.                |
| `SLACK_WORKER_SHUTDOWN_CLEANUP_MS`   | Optional  |         |             | Slack worker shutdown cleanup, in milliseconds. |
| `SLACK_WORKER_SHUTDOWN_DRAIN_MS`     | Optional  |         |             | Slack worker shutdown drain, in milliseconds.   |

### Discord

| Setting                                | Self-host | Default | Secret file | Description                                                                         |
| -------------------------------------- | --------- | ------- | ----------- | ----------------------------------------------------------------------------------- |
| `DISCORD_APPLICATION_ID`               | Optional  |         |             | Discord application ID; also the bot user ID.                                       |
| `DISCORD_BOT_TOKEN`                    | Optional  |         | Yes         | Discord bot token.                                                                  |
| `DISCORD_CLIENT_SECRET`                | Optional  |         | Yes         | Discord OAuth client secret, for Discord sign-in.                                   |
| `DISCORD_DISPATCH_PUBSUB_SUBSCRIPTION` | Optional  |         |             | Pub/Sub subscription for Discord dispatch.                                          |
| `DISCORD_DISPATCH_PUBSUB_TOPIC`        | Optional  |         |             | Pub/Sub topic for Discord dispatch.                                                 |
| `DISCORD_PUBLIC_KEY`                   | Optional  |         |             | Discord application public key (64 hex characters) that verifies /ask interactions. |
| `DISCORD_REPLY_PUBSUB_SUBSCRIPTION`    | Optional  |         |             | Pub/Sub subscription for Discord replies.                                           |
| `DISCORD_REPLY_PUBSUB_TOPIC`           | Optional  |         |             | Pub/Sub topic for Discord replies.                                                  |
| `DISCORD_WORKER_SHUTDOWN_CLEANUP_MS`   | Optional  |         |             | Discord worker shutdown cleanup, in milliseconds.                                   |
| `DISCORD_WORKER_SHUTDOWN_DRAIN_MS`     | Optional  |         |             | Discord worker shutdown drain, in milliseconds.                                     |

### Telegram

| Setting                                          | Self-host | Default | Secret file | Description                                                                 |
| ------------------------------------------------ | --------- | ------- | ----------- | --------------------------------------------------------------------------- |
| `MESSAGING_CHANNEL_DISPATCH_PUBSUB_SUBSCRIPTION` | Optional  |         |             | Pub/Sub subscription for messaging channel dispatch jobs.                   |
| `MESSAGING_CHANNEL_DISPATCH_PUBSUB_TOPIC`        | Optional  |         |             | Pub/Sub topic for messaging channel dispatch jobs on the channel tables.    |
| `MESSAGING_CHANNEL_REPLY_PUBSUB_SUBSCRIPTION`    | Optional  |         |             | Pub/Sub subscription for messaging channel reply jobs.                      |
| `MESSAGING_CHANNEL_REPLY_PUBSUB_TOPIC`           | Optional  |         |             | Pub/Sub topic for messaging channel reply jobs on the channel tables.       |
| `TELEGRAM_BOT_TOKEN`                             | Optional  |         | Yes         | Telegram bot token from BotFather.                                          |
| `TELEGRAM_BOT_USERNAME`                          | Optional  |         |             | The Telegram bot username, without the @.                                   |
| `TELEGRAM_WEBHOOK_SECRET`                        | Optional  |         | Yes         | Secret Telegram sends in X-Telegram-Bot-Api-Secret-Token with each webhook. |

### Linear app

| Setting                                    | Self-host | Default | Secret file | Description                                                                           |
| ------------------------------------------ | --------- | ------- | ----------- | ------------------------------------------------------------------------------------- |
| `LINEAR_APP_CLIENT_ID`                     | Optional  |         |             | Linear OAuth app client ID.                                                           |
| `LINEAR_APP_CLIENT_SECRET`                 | Optional  |         | Yes         | Linear OAuth app client secret, for linking and installing the app.                   |
| `LINEAR_APP_WEBHOOK_SECRET`                | Optional  |         | Yes         | Linear OAuth app webhook signing secret.                                              |
| `LINEAR_APP_WEBHOOK_SECRET_PREVIOUS`       | Optional  |         | Yes         | Previous Linear webhook signing secret, accepted during a rotation.                   |
| `LINEAR_APP_WEBHOOK_SECRET_PREVIOUS_UNTIL` | Optional  |         |             | ISO time the previous Linear webhook secret stops verifying (at most 24 hours ahead). |

### GitHub App

| Setting                  | Self-host | Default | Secret file | Description                                                                                     |
| ------------------------ | --------- | ------- | ----------- | ----------------------------------------------------------------------------------------------- |
| `GITHUB_APP_ID`          | Optional  |         | Yes         | GitHub App ID.                                                                                  |
| `GITHUB_APP_PRIVATE_KEY` | Optional  |         | Yes         | GitHub App private key (PEM).                                                                   |
| `GITHUB_APP_SLUG`        | Optional  |         |             | GitHub App slug, used in install links. No default: required once the GitHub App is configured. |

### Logging and observability

| Setting                  | Self-host | Default | Secret file | Description                                                                                   |
| ------------------------ | --------- | ------- | ----------- | --------------------------------------------------------------------------------------------- |
| `APP_TYPE`               | Optional  |         |             | Application type label for logs.                                                              |
| `APP_VERSION`            | Optional  |         |             | Application version label.                                                                    |
| `COMMIT_SHA`             | Optional  |         |             | Commit the image was built from.                                                              |
| `LOGGER_CONSOLE_ENABLED` | Optional  |         |             | Writes logs to the console.                                                                   |
| `LOGGER_ENV`             | Optional  |         |             | Environment name for logs. Also part of the web core identity; `selfhost` derives `selfhost`. |
| `LOGGER_LEVEL`           | Optional  |         |             | Minimum log level.                                                                            |
| `LOGGER_SERVICE`         | Optional  |         |             | Service name for logs.                                                                        |

### Marketing site

| Setting                     | Self-host | Default | Secret file | Description                                                                                                                                                                                                                                |
| --------------------------- | --------- | ------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CANOPY_WEB_MARKETING_SITE` | Optional  | `on`    |             | Serves the marketing pages: `on` or `off`. Under `off`, `/` redirects to sign-in or chat and the marketing routes return 404; Terms, Privacy, `/download` and `/changelog` stay. Marketing pages also need a brand with a marketing block. |

### Memory

| Setting                              | Self-host | Default | Secret file | Description                                        |
| ------------------------------------ | --------- | ------- | ----------- | -------------------------------------------------- |
| `MEMORY_AI_GATEWAY_API_KEY`          | Optional  |         | Yes         | AI gateway key for memory embedding and reranking. |
| `MEMORY_AUTO_CALIBRATION_APPLY`      | Optional  |         |             | Applies memory auto-calibration results.           |
| `MEMORY_AUTO_CALIBRATION_ENABLED`    | Optional  |         |             | Enables memory auto-calibration.                   |
| `MEMORY_INGEST_PAUSED`               | Optional  |         |             | Pauses memory ingestion.                           |
| `MEMORY_RERANK_SKIP_COSINE_MARGIN`   | Optional  |         |             | Cosine margin above which reranking is skipped.    |
| `MEMORY_SEARCH_DEBUG`                | Optional  |         |             | Logs memory search diagnostics.                    |
| `MEMORY_SEARCH_RATE_LIMIT_MAX_USERS` | Optional  |         |             | Users tracked by the memory search rate limiter.   |
| `MEMORY_TAU_COSINE_OUTAGE`           | Optional  |         |             | Cosine threshold used during a reranker outage.    |
| `MEMORY_USEFULNESS_JUDGE_ENABLED`    | Optional  |         |             | Enables the memory usefulness judge.               |
| `MEMORY_WORKER_SHUTDOWN_CLEANUP_MS`  | Optional  |         |             | Memory worker shutdown cleanup, in milliseconds.   |
| `MEMORY_WORKER_SHUTDOWN_DRAIN_MS`    | Optional  |         |             | Memory worker shutdown drain, in milliseconds.     |

### Work digests

| Setting                                 | Self-host | Default | Secret file | Description                                      |
| --------------------------------------- | --------- | ------- | ----------- | ------------------------------------------------ |
| `DIGEST_CLAIM_LEASE_MS`                 | Optional  |         |             | Digest claim lease, in milliseconds.             |
| `DIGEST_LLM_ATTEMPT_TIMEOUT_MS`         | Optional  |         |             | Digest model attempt timeout.                    |
| `DIGEST_LLM_CHUNKED_ATTEMPT_TIMEOUT_MS` | Optional  |         |             | Chunked digest attempt timeout.                  |
| `DIGEST_LLM_CHUNKED_REQUEST_TIMEOUT_MS` | Optional  |         |             | Chunked digest request timeout.                  |
| `DIGEST_LLM_MAX_MODELS`                 | Optional  |         |             | Maximum digest models to try.                    |
| `DIGEST_LLM_MODEL`                      | Optional  |         |             | Digest model.                                    |
| `DIGEST_LLM_MODEL_LADDER`               | Optional  |         |             | Comma-separated digest model fallbacks.          |
| `DIGEST_LLM_REQUEST_TIMEOUT_MS`         | Optional  |         |             | Digest model request timeout.                    |
| `DIGEST_LLM_TOTAL_TIMEOUT_MS`           | Optional  |         |             | Digest total timeout.                            |
| `DIGEST_MAX_ATTEMPTS`                   | Optional  |         |             | Maximum digest generation attempts.              |
| `DIGEST_MIN_TURNS`                      | Optional  |         |             | Minimum chat turns for a digest.                 |
| `DIGEST_NARRATIVE_CHUNK_CONCURRENCY`    | Optional  |         |             | Digest narrative chunk concurrency.              |
| `DIGEST_NARRATIVE_REDUCE_FAN_IN`        | Optional  |         |             | Digest narrative reduce fan-in.                  |
| `DIGEST_PUBLISH_ENABLED`                | Optional  |         |             | Publishes digest jobs.                           |
| `DIGEST_PUBSUB_SUBSCRIPTION`            | Optional  |         |             | Pub/Sub subscription for digest jobs.            |
| `DIGEST_PUBSUB_TOPIC`                   | Optional  |         |             | Pub/Sub topic for digest jobs.                   |
| `DIGEST_SEND_HOUR_UTC`                  | Optional  |         |             | Hour (UTC) the digest fan-out job runs.          |
| `DIGEST_WORKER_CONCURRENCY`             | Optional  |         |             | Digest worker concurrency.                       |
| `DIGEST_WORKER_ENABLED`                 | Optional  |         |             | Runs the digest worker.                          |
| `DIGEST_WORKER_SHUTDOWN_CLEANUP_MS`     | Optional  |         |             | Digest worker shutdown cleanup, in milliseconds. |
| `DIGEST_WORKER_SHUTDOWN_DRAIN_MS`       | Optional  |         |             | Digest worker shutdown drain, in milliseconds.   |

### Transcript archive and export

| Setting                                      | Self-host | Default | Secret file | Description                                         |
| -------------------------------------------- | --------- | ------- | ----------- | --------------------------------------------------- |
| `CANOPY_ORG_TRANSCRIPT_EXPORT_DISABLED`      | Optional  |         |             | Disables the organization transcript export worker. |
| `CANOPY_TRANSCRIPT_ARCHIVE_DISABLED`         | Optional  |         |             | Disables the transcript archiver.                   |
| `TRANSCRIPT_ARCHIVE_BYTE_LIMIT`              | Optional  |         |             | Bytes archived per run.                             |
| `TRANSCRIPT_ARCHIVE_CLAIM_WORK_MEM`          | Optional  |         |             | PostgreSQL `work_mem` for archive claims.           |
| `TRANSCRIPT_ARCHIVE_DEADLINE_MARGIN_SECONDS` | Optional  |         |             | Archive deadline margin, in seconds.                |
| `TRANSCRIPT_ARCHIVE_DEADLINE_SECONDS`        | Optional  |         |             | Archive run deadline, in seconds.                   |
| `TRANSCRIPT_ARCHIVE_HOT_DAYS`                | Optional  |         |             | Days transcripts stay in the database.              |
| `TRANSCRIPT_ARCHIVE_MAX_ITERATIONS`          | Optional  |         |             | Archive iterations per run.                         |
| `TRANSCRIPT_ARCHIVE_MODE`                    | Optional  |         |             | Transcript archiver mode.                           |
| `TRANSCRIPT_ARCHIVE_SESSION_LIMIT`           | Optional  |         |             | Sessions archived per run.                          |
| `TRANSCRIPT_ARCHIVE_STATEMENT_TIMEOUT_MS`    | Optional  |         |             | Archive statement timeout.                          |
| `TRANSCRIPT_ARCHIVE_TRANSACTION_MAX_WAIT_MS` | Optional  |         |             | Archive transaction wait.                           |
| `TRANSCRIPT_ARCHIVE_TRANSACTION_TIMEOUT_MS`  | Optional  |         |             | Archive transaction timeout.                        |

### Desktop downloads and releases

| Setting                  | Self-host | Default | Secret file | Description                                                                                  |
| ------------------------ | --------- | ------- | ----------- | -------------------------------------------------------------------------------------------- |
| `CANOPY_RELEASE_STREAM`  | Optional  |         |             | Desktop release stream offered for download.                                                 |
| `CANOPY_UPDATE_BASE_URL` | Optional  |         |             | Base URL of desktop release artifacts. No default: unset means downloads answer unavailable. |

### MCP and capabilities

| Setting                            | Self-host | Default | Secret file | Description                                                        |
| ---------------------------------- | --------- | ------- | ----------- | ------------------------------------------------------------------ |
| `CANOPY_WEB_MCP_CANONICAL_ORIGINS` | Optional  |         |             | Comma-separated canonical origins for the hosted MCP OAuth issuer. |
| `CAPABILITY_MCP_PROXY_ORIGIN`      | Optional  |         |             | Origin of the capability MCP proxy.                                |
| `CAPABILITY_MCP_PROXY_ORIGINS`     | Optional  |         |             | Comma-separated capability MCP proxy origins.                      |

### Cloud runs and workspaces

| Setting                                    | Self-host | Default | Secret file | Description                                  |
| ------------------------------------------ | --------- | ------- | ----------- | -------------------------------------------- |
| `CLOUD_MULTI_REPO_PROJECTS_ENABLED`        | Optional  |         |             | Allows multi-repository cloud projects.      |
| `CLOUD_OWN_KEY_COMPUTE_USD_PER_MONTH`      | Optional  |         |             | Monthly own-key compute allowance, in USD.   |
| `CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP`      | Optional  |         |             | Default sandbox-hours cap per cloud run.     |
| `CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS`      | Optional  |         |             | Default credit cap per cloud run.            |
| `CLOUD_RUN_SUPERVISOR_POLL_MS`             | Optional  |         |             | Cloud run supervisor poll interval.          |
| `CLOUD_RUN_SUPERVISOR_SHUTDOWN_CLEANUP_MS` | Optional  |         |             | Cloud run supervisor shutdown cleanup.       |
| `CLOUD_RUN_SUPERVISOR_SHUTDOWN_DRAIN_MS`   | Optional  |         |             | Cloud run supervisor shutdown drain.         |
| `CLOUD_WORKTREE_COMBINE_ENABLED`           | Optional  |         |             | Allows combining cloud worktrees.            |
| `CLOUD_WORKTREE_CREATION_ENABLED`          | Optional  |         |             | Allows cloud worktree creation.              |
| `WORKSPACE_FILES_ENABLED`                  | Optional  |         |             | Enables cloud workspace files on the server. |

### Internal jobs

| Setting                 | Self-host | Default | Secret file | Description                                                                                                                                                                                                                                    |
| ----------------------- | --------- | ------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CANOPY_SCHEDULE_<JOB>` | Optional  |         |             | Schedule for one scheduled job, named by its ID in upper case with underscores (for example `CANOPY_SCHEDULE_CREDIT_EXPIRY`): a five-field cron expression in the job's time zone, or `off`. Read by the scheduler (`node dist/scheduler.js`). |

### Local development

| Setting               | Self-host | Default | Secret file | Description                                   |
| --------------------- | --------- | ------- | ----------- | --------------------------------------------- |
| `GITHUB_API_BASE_URL` | Optional  |         |             | GitHub API base URL for dev GitHub App setup. |
| `GITHUB_WEB_BASE_URL` | Optional  |         |             | GitHub web base URL for dev GitHub App setup. |

## Build-time settings

Read by `next build`, not at runtime: set them when building the image.

| Setting                                           | Description                                                                                                                                                                                                     |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CANOPY_WEB_IMAGE_BUCKETS`                        | Comma-separated Cloud Storage buckets whose user assets `next/image` may optimize, read by `next build`. Bucket names only (no `/` or `*`). Empty means none; the hosted image build fails without it.          |
| `NEXT_PUBLIC_CANOPY_MARKETING_IMAGES_UNOPTIMIZED` | Serves the marketing artwork straight from its bucket instead of through the image optimizer, so the server never fetches it. Read by `next build`. The public self-host build sets it; hosted leaves it unset. |
| `NEXT_PUBLIC_CANOPY_VERSION`                      | Version baked into the browser bundle.                                                                                                                                                                          |
| `NEXT_PUBLIC_WORKSPACE_FILES_ENABLED`             | Enables cloud workspace files in the browser bundle.                                                                                                                                                            |

## Secret files

Settings marked as secret files can also come from a file named after the setting in `CANOPY_SECRET_FILES_DIR`. An environment value wins over a file. The Docker entrypoint loads them before the boot check. Of the encryption keys, only `SECRET_ENCRYPTION_KEY_V1` works as a file: set later versions in the environment.
