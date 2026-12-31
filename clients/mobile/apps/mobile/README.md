# Canopy mobile

The Flutter phone app. It reaches a person's computers through Computer Connect,
whose Rust core is in `packages/mobile-core`. Contributor rules are in
[`AGENTS.md`](AGENTS.md).

- [Computer Connect data](../../docs/mobile-computer-connect.md): storage,
  drafts, credentials, project adding and feedback
- [Remote-control protocol](../../docs/remote-control-protocol.md): messages and
  reply limits
- [Mobile releases](../../docs/mobile-release.md): SDK selection, signing, stores
- [Phone design](DESIGN.md)

## Build notes

- iOS builds need Rust 1.86 or later on PATH, because `icu_kit` builds its iOS
  library from source. An older Homebrew `cargo` earlier on PATH wins over
  rustup, so check `cargo --version`. The first build needs network access.
- After changing the CocoaPods post-install hook, run `flutter pub get` and then
  `ruby ios/test/podfile_test.rb`.
- `flutter_inappwebview` stays on `6.2.0-beta.3` until a stable release builds
  with AGP 9 and has `javaScriptBridgeEnabled`.
- `ImeInsetsRecovery` works around
  [Flutter #191156](https://github.com/flutter/flutter/issues/191156). Recheck it
  on an Android emulator with Gboard, in gesture and three-button navigation,
  before removing it.

## File viewer security

`lib/ui/core/file_viewer/` renders untrusted worktree HTML. Keep every one of
these:

- Scripts never run. A script on the page's origin could read other files under
  the root, and no webview setting closes every way to send them out.
- The page loads from a private random origin, and the webview refuses every
  request off it. Each document starts with a Content-Security-Policy.
- Dotfiles and `.git` are never served. Only a link the person taps opens the
  browser.
- `desktopMaxMessageBytes` stays above the size of a 5 MiB file sent as UTF-16.

## Artifact viewer security

`lib/ui/core/artifacts/` renders HTML an agent wrote, with scripts on. It is
separate from the file viewer, whose scripts stay off. Keep every one of these:

- Artifact HTML runs only in the inner `sandbox="allow-scripts"` frame of the
  shell in `assets/artifact_host/`. `pnpm run mobile:artifact-host:generate`
  writes that shell from the one desktop and web use, and CI fails when it is
  stale.
- The webview has no JavaScript bridge, cookies, storage, file access or session
  token. The app fetches the bytes, checks their size and SHA-256, hands them in,
  and reads the page's state back by asking for it.
- Android's private mode (`incognito`) deletes every page's cookies, live shares
  and web previews included, so artifacts use it on iOS only. On Android their
  requests carry and keep no cookies, because third-party ones are off and every
  artifact frame counts as one. Downloads there reach the shared web cache, which
  the app clears when access ends.
- An SVG artifact runs as a page, with the scripts and `https:` access an HTML
  artifact has, as on desktop and web.
- The webview refuses every navigation. A page can only request a link. After a
  real tap the app shows the link's address and asks before opening it, because a
  page can change a link under the finger. It never opens the app's own origin,
  and says when a link can't be opened.
  A screen reader's activation leaves no tap to see, so it asks for those too.
  A link whose hostname isn't plain ASCII never opens, because a browser can turn
  one into the app's own address.
- Chat visuals keep `connect-src 'none'`, the level desktop and web give them.
  They can still load scripts, styles and fonts from the three hosts in
  `AGENT_VISUAL_CDN_HOSTS`, which charts need. That policy doesn't cover WebRTC, so a
  start script removes it from every frame. An Android WebView that can't run
  one in every frame, or can't end a stuck page, shows no artifact and asks for
  an update.
- No content policy stops a page's `preconnect` or `dns-prefetch` hints, so chat
  visuals also need a block on the platform. iOS uses content rules. Android has
  one proxy setting for every web view: `WebPageRoutes` points it at a dead
  address, with the three hosts exempt, while visuals run. Artifacts with `https:`
  access and live shares need another setting, so `WebPageRoutes` closes the
  visuals first and waits until Android has really ended them. A web preview's
  route and saved data stay until its own page has ended. Every new web view that
  needs the network on Android must hold a route there.
- When any artifact read or availability check says the session is refused or the
  feature is off, `ArtifactsSession` ends at once: the lists, chat visuals and
  every open viewer close and reads in progress stop. They come back only when a
  later check succeeds: on resume, 30 seconds after a refusal, or five minutes
  after a check that says the feature is off.
- A page never gets a file from the phone, or its name. Android and iOS 18.4 or
  later cancel the file picker; on iOS `ArtifactFilePicker.swift` does so for
  every web view with private storage, which proxied pages don't use. Older iOS
  has no such switch, so a start script (`artifactNoFilesScript`) stops the usual
  ways to open the picker and leaves every way to read a choice empty. It
  leaves the color picker alone. After changing the script, check it in Chromium
  and WebKit.
- `ArtifactsSession` holds the account and `canopy-web-mobile-artifacts`. Signing
  out, switching account or turning the flag off closes open viewers. The app
  asks for the flag again on resume and every five minutes in the foreground.
  Each sign-in reads through its own `SharedArtifactSource`. When the account
  changes, that source ends its reads and refuses new ones, so nothing it started
  runs as the next person.
- A server gives each person four artifact reads at once, posters included. The
  app reads two posters at a time, so opening an artifact has room. Every read
  waits as long as a full or failing server asks, up to five seconds. Asked for
  longer, it stops, and the list or viewer offers "Try again". Closing an
  artifact or the list ends what it was reading.
- An artifact that doesn't load or answer within ten seconds offers "Try again".
  Time the app spends in the background doesn't count. On Android every web view
  shares one process, so a stuck page would stop them all: `WebPagesBridge.kt`
  ends that process, also three seconds after a stuck page closes. Android kills
  the app when a web view doesn't handle that, so every `InAppWebView` reports
  itself through `WebPageProcess` and sets `onRenderProcessGone`. Test a change
  here on an emulator with a page that runs `while(true){}`.
- A PDF opens in another app from a temporary file with an address of its own.
  When its viewer closes or access ends, the app closes the iOS preview, revokes
  Android's read grant and deletes the file. Each launch does the same for a file
  a killed app left, signed in or not. An open that was still waiting then writes
  nothing. The app keeps asking for the flag while a PDF is open, because the
  app counts as paused behind it. Failure reports carry a code, never the file
  name.
- Only visuals on screen load or run, at most three at once, and none behind a
  full screen page. One that leaves the screen stops at once, even while a finger
  still drags the chat. A computer is asked for at most two visual ranges at once
  across all its chats, and a request already sent keeps its place until it's
  answered, because chat shares that queue. The rest show a picture of themselves
  or an empty card of the same height.
- A Markdown artifact's pictures share one limit on count, bytes and pixels,
  checked before anything is decoded (`ArtifactImages`). Closing the artifact ends
  its requests, a redirect included.
- A Markdown artifact is read away from the UI thread for at most ten seconds, and
  only the blocks near the screen are built (`artifact_markdown.dart`). One that
  takes longer, or has a block with too many links, styles or formulas to lay out,
  opens in the browser.

## Limits to keep in mind

- Setup never creates a second API key after losing its response. Unreadable
  saved state is preserved, not reset.
- `MessageMarkdown` reads no files. Without an `imageResolver` images show only
  their alt text; a caller that supplies one owns validation and authorization.
