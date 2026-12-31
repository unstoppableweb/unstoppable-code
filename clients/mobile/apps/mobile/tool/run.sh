#!/usr/bin/env bash
set -uo pipefail

usage() {
  echo "Usage: $0 <ios|android> <device|simulator|emulator>" >&2
  exit 2
}

platform="${1:-}"
kind="${2:-}"

case "$platform" in
  ios | android) ;;
  *) usage ;;
esac
case "$kind" in
  device) want_emulator=false ;;
  simulator | emulator) want_emulator=true ;;
  *) usage ;;
esac

command -v flutter >/dev/null 2>&1 || {
  echo "flutter was not found on PATH. Install Flutter (https://docs.flutter.dev/get-started/install)" >&2
  echo "or add it to PATH, then retry." >&2
  exit 1
}

command -v python3 >/dev/null 2>&1 || {
  echo "python3 is required to detect the target device." >&2
  exit 1
}

cd "$(dirname "$0")/.."

PROD_URL="https://app.unstoppable.ai"
STAGING_URL="https://code.ud-staging.com"

resolve_device() {
  flutter devices --machine 2>/dev/null | python3 -c '
import json, sys
plat, want = sys.argv[1], sys.argv[2] == "true"
try:
    devices = json.load(sys.stdin)
except Exception:
    devices = []
for d in devices:
    if str(d.get("targetPlatform", "")).startswith(plat) \
       and bool(d.get("emulator", False)) == want:
        print(d.get("id", ""))
        break
' "$platform" "$want_emulator"
}

boot_virtual() {
  if [[ "$platform" == "ios" ]]; then
    open -a Simulator
    return
  fi
  local emulator_bin avd
  emulator_bin="$(command -v emulator 2>/dev/null)"
  for candidate in \
    "${ANDROID_HOME:-}/emulator/emulator" \
    "${ANDROID_SDK_ROOT:-}/emulator/emulator" \
    "$HOME/Library/Android/sdk/emulator/emulator"; do
    [[ -n "$emulator_bin" ]] && break
    [[ -x "$candidate" ]] && emulator_bin="$candidate"
  done
  [[ -n "$emulator_bin" ]] || return
  avd="$("$emulator_bin" -list-avds 2>/dev/null | head -1)"
  [[ -n "$avd" ]] && flutter emulators --launch "$avd" >/dev/null 2>&1 || true
}

if [[ "$want_emulator" == true ]]; then
  device_id="$(resolve_device || true)"
  if [[ -z "$device_id" ]]; then
    boot_virtual
    for _ in $(seq 1 60); do
      device_id="$(resolve_device || true)"
      [[ -n "$device_id" ]] && break
      sleep 1
    done
  fi
  if [[ -z "$device_id" ]]; then
    echo "No booted $platform virtual device found. Boot one and retry." >&2
    echo "Available emulators:" >&2
    flutter emulators >&2 || true
    exit 1
  fi
  exec flutter run -d "$device_id" \
    --dart-define=UNSTOPPABLE_CODE_API_BASE_URL_PRODUCTION="$PROD_URL" \
    --dart-define=UNSTOPPABLE_CODE_API_BASE_URL_STAGING="$STAGING_URL"
fi

device_id="$(resolve_device || true)"
if [[ -z "$device_id" ]]; then
  echo "No connected physical $platform device found. Plug in & trust a phone, then retry." >&2
  echo "Connected devices:" >&2
  flutter devices >&2 || true
  exit 1
fi
exec flutter run --profile -d "$device_id" \
  --dart-define=UNSTOPPABLE_CODE_API_BASE_URL_PRODUCTION="$PROD_URL" \
  --dart-define=UNSTOPPABLE_CODE_API_BASE_URL_STAGING="$STAGING_URL"
