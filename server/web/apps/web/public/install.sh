#!/bin/sh
# Install Unstoppable Code on Ubuntu:
#
#   curl -fsSL https://unstoppable.ai/install.sh | sh
#
# This script checks for Ubuntu 24.04 or 26.04 LTS on x64 (amd64) or arm64,
# adds the signed Unstoppable Code APT repository, and installs the
# unstoppable-code-desktop package with apt-get. The repository's signing
# keyring is embedded below. The script writes the keyring and the APT source
# file at the paths the package itself uses, with the same contents, and never
# replaces a file it did not write. APT verifies the repository signature,
# downloads the package and installs its dependencies. On any other system the
# script changes nothing.
#
# To read the script before you run it:
#
#   curl -fsSLO https://unstoppable.ai/install.sh
#   less install.sh
#   sh install.sh
#
# Help and manual installation:
# https://unstoppable.ai/support/getting-started/ubuntu-install
#
# All code is inside main(), which the last line calls, so a partial download
# runs nothing.

main() {
  package=unstoppable-code-desktop
  keyring=/usr/share/keyrings/unstoppable-code-desktop-archive-keyring.gpg
  source_file=/etc/apt/sources.list.d/unstoppable-code-desktop.sources
  support=https://unstoppable.ai/support/getting-started/ubuntu-install
  supported="This installer supports Ubuntu 24.04 and 26.04 LTS on x64 and arm64. See $support to install manually."
  set -f

  fail() {
    printf '\nError: %s\n' "$1" >&2
    exit 1
  }

  # 1. Detect the system. Nothing is written before this passes.
  tools="dpkg dpkg-query apt-get base64 cmp"
  [ "$(id -u)" = 0 ] || tools="$tools sudo"
  for tool in $tools; do
    command -v "$tool" >/dev/null 2>&1 ||
      fail "This installer needs $tool, which was not found. $supported"
  done

  # Read /etc/os-release without running it.
  os_id=
  os_version=
  if [ -r /etc/os-release ]; then
    while IFS='=' read -r key value || [ -n "$key" ]; do
      value=${value#[\"\']}
      value=${value%[\"\']}
      case $key in
        ID) os_id=$value ;;
        VERSION_ID) os_version=$value ;;
      esac
    done </etc/os-release
  fi
  arch=$(dpkg --print-architecture)
  kernel=$(cat /proc/sys/kernel/osrelease 2>/dev/null)
  case $os_id/$os_version in
    ubuntu/24.04 | ubuntu/26.04) ;;
    *) fail "$supported" ;;
  esac
  case $arch in
    amd64 | arm64) ;;
    *) fail "$supported" ;;
  esac
  case $kernel in
    *[Mm]icrosoft*) fail "$supported" ;;
  esac

  # 2. Check what is installed. A test build (0.0.0~internal.N or x.y.z~rc.N)
  # ships a disabled source file, so it must be purged first.
  # shellcheck disable=SC2016
  installed=$(dpkg-query -W -f '${Status} ${Version}' "$package" 2>/dev/null)
  # shellcheck disable=SC2086
  set -- $installed
  status="${1-} ${2-} ${3-}"
  version=${4-}
  case $version in
    '' | *.*.*.* | *[!0-9.]* | .* | *. | *..*) stable= ;;
    *.*.*) stable=yes ;;
    *) stable= ;;
  esac
  if [ -n "$version" ] && [ -z "$stable" ]; then
    fail "A test build is installed or was removed without purging. Run 'sudo apt purge $package', then run this again. Your settings and workspaces in your home folder are kept."
  fi
  case $status in
    *' ok installed') echo "Found Unstoppable Code $version. Checking for a newer version." ;;
    '  ' | *' ok not-installed' | *' ok config-files') echo "Installing Unstoppable Code." ;;
    *) fail "The $package package is only partly installed. Run 'sudo dpkg --configure -a', then run this again." ;;
  esac

  # 3. Get root. sudo asks for the password on the terminal, which also works
  # when this script arrives on a pipe.
  sudo=
  if [ "$(id -u)" != 0 ]; then
    sudo=sudo
    if ! sudo -n true 2>/dev/null; then
      (: </dev/tty) 2>/dev/null ||
        fail "Run this from a terminal so sudo can ask for your password."
      echo "Installing needs administrator access. sudo may ask for your password."
      sudo true || fail "Could not get administrator access with sudo."
    fi
  fi

  # 4. Add the repository: the same keyring and source file that the package
  # installs. Check both before writing either.
  keyring_base64='
mQINBGrhXYwBEADGlCwjjx+Jn5vVXVvvhhQiB0mW36h1S4nUGebrUoHC4e79bFoG8ze9Tuy1mvdF
yZMIL4md7Yl16zBy26piDuHefvYAFVax3Fg95xOS70DBgG7hE/2ckFIokIGvmRoJ+u54xTX2jG99
3qt/7lhYt2UQYYGjX4zX8AgRLo7QXWb6pgSCmZip4d37qcoHjp7VI0aJE5TaTv/Aac93GIJmKH6u
7LW82AfvXDmRvMcTWovtSjjkxLuBSDlypEirIQAFg10m5Wa/4Zov6s7X5NscRaPtUEurUT8O8GZP
hbBJc+1Zlgh+H9tkOCqYCtHKuugKo5JA4ZTqhzZElOQRoL9vhO1nrnKoBEVXQkqDpKsfVoofo7w/
4yvYqbR77xtl/jamFTH4AMR37SPCfNLDft+XoqVG2ynygT7uAEOjYPso2VQdhgUwjhvBD8OMeZ7g
q7e2bgvyu4Ur9lOuD3LLqS2IQZ9EuiMGTRxTJaalonacTSpz2AJqJrvUyD/pRliHhFl2q8FJIQeV
hq7H/G+hdk7u7UA+/CXpQe4iPhg0MyxH6nt63ExYTl5qcRztob0JyGL8o7b09+6cIna5UoE1Ovfd
PojxchOKWxdMwcJ3WC79xTlub7VjZX3vAnL64mJ5CHjh62d9Jbk0kIa6eDJ1f65vqJSZ21UGg3G0
IENnhG3CEJqxFwARAQABtElVbnN0b3BwYWJsZSBDb2RlIFJlbGVhc2UgU2lnbmluZyA8cmVsZWFz
ZS1zaWduaW5nQHVuc3RvcHBhYmxlZG9tYWlucy5jb20+iQJtBBMBCABXFiEE6u5czNlqPacEGcth
W9kft4Qm1bQFAmrhXYwbFIAAAAAABAAObWFudTIsMi41KzEuMTIsMCwzAhsDBQsJCAcCAiICBhUK
CQgLAgQWAgMBAh4HAheAAAoJEFvZH7eEJtW0mPgQAJMjkAjiSXVHyEjT27Mjg2t6qmVXx7sPwVCS
2lihxD6jwAOpjoxFnAAzYnV84e0KS47s2WX5h6orPZ8E0pUp1OcV/68lwDos5Ic/8Br89abLtTuR
GoNj78pI6tIV9i4KTMbzN+/tSBC3tigHF4mNSLmG8S1dgWMfR3N9TUpJUJwvJTsA8wP3uKbAhLD0
cCXP5PwJ5QV65xgZqOg8loom/ltwEi+nnypGs+aTwdfiUvYnauHM1HQgU9JFtMnwtt1QBlz/G/iY
WwF0ukd2X4vfJCy0y8eWPWdSpCjUnHJoGZM5AiGKkHPPMxlZpRQX3saYZaBYWKos5zXQ7qENdAVL
AmB6vZQn9OCXnP3zlk6CPjb8xgSaaKFaI5T1SXFtXWVH7U0SiZwbbUIuZGCWFsBQ9Iihf/slZodx
F8qtyo6aATnlncNgHdsK4QY/uosuoApuG+R0rOIO82d2DgPE75PXvOHASUnItonp6byB5YqJkw6f
MCPcr6yV/U/LnbBjdfchlvB3/GZH9EhOAwDyTJ5n3cGf5QrK/sUM11N9nJG1JOvkcLzP23z6L1cS
hWz94xZsLAWuWA/khg3gqWSj0aJTYKWQn320uqEcOqEpdi2Tvl8ivvXU1mgN8aJmbImmIIrWnsED
FXJrmmegAxxlJkGITLHW5PRWOVguHxGcURC3YZ6/
'
  tmp=$(mktemp -d) || fail "Could not create a temporary folder."
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 1' HUP INT TERM
  printf '%s\n' "$keyring_base64" | base64 -d >"$tmp/keyring" ||
    fail "Could not decode the signing keyring."
  cat >"$tmp/source" <<EOF
Types: deb
URIs: https://releases.unstoppable.ai/apt/unstoppable-code
Suites: stable
Components: main
Architectures: $arch
Signed-By: $keyring
Enabled: yes
EOF

  needs_write() {
    [ -e "$2" ] || [ -L "$2" ] || return 0
    cmp -s "$1" "$2" && return 1
    fail "$2 already exists with different contents, so nothing was changed. See $support#fix-a-conflicting-repository-file, then run this again."
  }
  write_keyring=
  write_source=
  needs_write "$tmp/keyring" "$keyring" && write_keyring=yes
  needs_write "$tmp/source" "$source_file" && write_source=yes

  created=
  remove_created() {
    for file in $created; do
      $sudo rm -f "$file"
    done
  }
  if [ -n "$write_keyring" ]; then
    $sudo install -m 0644 "$tmp/keyring" "$keyring" ||
      fail "Could not write $keyring."
    created=$keyring
  fi
  if [ -n "$write_source" ]; then
    if ! $sudo install -m 0644 "$tmp/source" "$source_file"; then
      remove_created
      fail "Could not write $source_file."
    fi
    created="$created $source_file"
  fi

  # 5. Install. Error-Mode=any makes apt-get update fail on any signature or
  # download error instead of keeping old package lists.
  if ! $sudo env DEBIAN_FRONTEND=noninteractive \
    apt-get -o APT::Update::Error-Mode=any update </dev/null; then
    remove_created
    fail "apt-get update failed, so nothing was installed. See the messages from APT above."
  fi
  $sudo env DEBIAN_FRONTEND=noninteractive \
    apt-get -o DPkg::Lock::Timeout=120 install -y "$package" </dev/null ||
    fail "apt-get install failed. See the messages from APT above."

  # 6. Report. The app is never started from here.
  # shellcheck disable=SC2016
  version=$(dpkg-query -W -f '${Version}' "$package")
  cat <<EOF

Unstoppable Code $version is installed.

Open Unstoppable Code from your app menu, or run unstoppable-code-desktop
as your normal user, not with sudo.

Sign-in needs GNOME Keyring. On a desktop without it, run:
  sudo apt install gnome-keyring

Get updates with the rest of your system:
  sudo apt update && sudo apt upgrade

Uninstall:
  sudo apt remove $package

Help: $support
EOF
}

{ main "$@"; exit $?; }
