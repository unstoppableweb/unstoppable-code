---
title: 'Install and troubleshoot the app on Ubuntu'
description: 'Verify and install Unstoppable Code on Ubuntu, trust its signing key, get updates through APT, and solve common installation problems.'
date: 2026-11-05
updated: 2027-01-04
author: anna-nhan
category: getting-started
keywords:
  - Ubuntu installation
  - Linux Debian package
  - GNOME Keyring
  - APT repository updates
  - Linux release signing keys
  - Linux command-line tool
draft: false
---

Install Unstoppable Code on Ubuntu with one command, or with the Debian
package (`.deb`) from the [download page](/download). This guide also covers
sign-in and updates.

## Install with one command

On Ubuntu 24.04 or 26.04 LTS on x64 or arm64, open a terminal and run:

```sh
curl -fsSL https://unstoppable.ai/install.sh | sh
```

If `curl` is not installed, use `wget`:

```sh
wget -qO- https://unstoppable.ai/install.sh | sh
```

The script adds the signed Unstoppable Code APT repository, then installs the
app with APT. It asks for your password only to add the repository and run
APT. Updates then come through APT, as described in
[Update the app](#update-the-app). On other Ubuntu versions and other Linux
distributions the script changes nothing; follow the steps below instead.

To read the script before you run it, download it first:

```sh
curl -fsSLO https://unstoppable.ai/install.sh
less install.sh
sh install.sh
```

Then [set up sign-in](#set-up-sign-in) if you use a desktop without GNOME
Keyring.

### Fix a conflicting repository file

The script stops without changing anything if one of these files already
exists with different contents:

- `/etc/apt/sources.list.d/unstoppable-code-desktop.sources`
- `/usr/share/keyrings/unstoppable-code-desktop-archive-keyring.gpg`

If you installed a test build of the app before, even if you removed it, purge
it. Your settings and projects in your home folder are kept:

```sh
sudo apt purge unstoppable-code-desktop
```

If you edited the file yourself, delete it. Replace `<file>` with the path the
script reported:

```sh
sudo rm <file>
```

Then run the install command again.

## Choose your download

To download, verify and install the Debian package yourself, start here.
Ubuntu Desktop 24.04 LTS or newer is supported.

Check your computer's architecture in a terminal:

```sh
dpkg --print-architecture
```

If the result is `amd64`, choose **Linux (x64)**. If it is `arm64`, choose
**Linux (arm64)**. Package filenames end in `-linux-x64.deb` or
`-linux-arm64.deb`. For example, version 1.2.3 uses
`unstoppable-code-1.2.3-linux-x64.deb` and
`unstoppable-code-1.2.3-linux-arm64.deb`. Download the package that matches your
architecture; do not install a different architecture.

## Verify the download

Download the `.deb` and use the **Checksums** link next to it on the
[download page](/download). Download the **Command-line tool** archive only
if you want to use it. The checksum file also covers the `.tar.zst` app archive;
you do not need that archive to install the `.deb`.
The checksum filename ends in `.sha256` and matches the package's version and
architecture. Keep the checksum file and your downloads in one folder
without changing their names.

### Optional signature verification

Signed releases include a detached Ed25519 signature for the checksum file.
To verify it, download the matching `.sha256.sig` and `-signing-public.pub`
files from the same release address. For example, the signature for
`unstoppable-code-1.19.0-linux-x64.sha256` is
`unstoppable-code-1.19.0-linux-x64.sha256.sig`, and its public key is
`unstoppable-code-1.19.0-linux-x64-signing-public.pub`.

Open **Linux signing keys** on the [download page](/download) and find
**Manifest key**. This identifies the Ed25519 key you should trust.
The public key beside a download does not establish trust by itself.
This key is different from the OpenPGP key used by the APT repository below.

Use OpenSSL 3 or newer. Open a terminal in the download folder and set `BUNDLE`
to your download's exact name without `.sha256`. This example uses 1.19.0 on x64;
change the version and architecture to match your files:

```sh
BUNDLE='unstoppable-code-1.19.0-linux-x64'
MANIFEST="${BUNDLE}.sha256"
PUBLIC_KEY="${BUNDLE}-signing-public.pub"
SIGNATURE="${MANIFEST}.sig"
openssl pkey -pubin -in "$PUBLIC_KEY" -outform DER -out public-key.der
sha256sum public-key.der
rm public-key.der
```

Compare all 64 hex digits with **Manifest key** on the download page,
leaving out its `sha256:` prefix. If the identity is unavailable or does not
match, stop. Once it matches, verify the signature:

```sh
openssl pkeyutl -verify -pubin -inkey "$PUBLIC_KEY" \
  -rawin -in "$MANIFEST" -sigfile "$SIGNATURE"
```

The command must succeed and print `Signature Verified Successfully`.
If verification fails, stop and download the matching files again.
Do not continue with checksum-only verification after a signature failure.

### Check the checksums

Open a terminal in the download folder. Replace `<checksum file>`, including
the angle brackets, with the exact checksum filename:

```sh
sha256sum -c --ignore-missing --strict <checksum file>
```

Files you did not download are skipped. The `.deb` must show `OK`, and so must
the CLI archive if you downloaded it. If a file shows `FAILED`, download the
matching file again before installing. Checksums detect changed files;
signature verification also confirms who signed the checksum file.

## Install and open the app

Open a terminal in the folder containing your download. Replace `<file>.deb`
with the exact package filename:

```sh
sudo apt update
sudo apt install ./<file>.deb
```

APT installs the app and its dependencies.
Keep the `./` before the filename so APT installs the file you downloaded.

Launch the app from your app menu as your normal user, never with `sudo`.

You can also open it from a terminal as your normal user, never with `sudo`:

```sh
unstoppable-code-desktop
```

The `unstoppable-code-desktop` command opens the graphical app.
`unstoppable-code` is the command-line tool described below.

## Set up sign-in

The app stores sign-in tokens in GNOME Keyring and needs it unlocked.

If you use a minimal desktop without GNOME Keyring, install it:

```sh
sudo apt install gnome-keyring
```

Sign out of your Ubuntu desktop and sign back in. Open **Passwords and Keys**,
unlock your login keyring, and try signing in to the app again.

## Use the command-line tool

Open **Settings**, select **Advanced** in the **System** group, and find **Shell integration**.
Select **Install CLI**. The app installs the bundled command-line tool for your
user and creates a launcher at `~/.local/bin/unstoppable-code` by default.
It does not need `sudo` or edit your shell profiles.

Open a terminal and check that it works:

```sh
unstoppable-code --help
```

On Ubuntu, new login shells include `~/.local/bin` in PATH when the directory
exists. If the command is not found, sign out of Ubuntu and sign back in,
or add `~/.local/bin` to your shell's PATH.
If you set `XDG_BIN_HOME`, the launcher uses that directory instead.

**Update CLI** appears when the installed copy is older than the app.
Select it to update the command-line tool to match the app.
**Remove CLI** removes the launcher.

If you want a separate copy, use the standalone archive instead.

Download the matching **Command-line tool** archive from the download page and
verify it as described above. Its filename ends in `-cli-linux-x64.tar.gz` or
`-cli-linux-arm64.tar.gz`; choose the same version and architecture as your
package. Extract it into a folder you own and keep the whole folder together.
Open a terminal there and run:

```sh
./unstoppable-code --help
```

You can add that folder to your shell's PATH.

To use the bundled copy instead, confirm its installed location and check its
version:

```sh
dpkg -L unstoppable-code-desktop | grep resources/cli
"/opt/Unstoppable Code/resources/cli/unstoppable-code" --version
```

Run the command-line tool as your normal user, never with `sudo`. Keep the quotes
around the full path because it contains a space.

## Update the app

Starting with stable release 1.19.0, installing the `.deb` registers the signed
APT repository and installs its trusted signing key. Update the app with the
rest of your system using Ubuntu's Software Updater, or update only the app:

```sh
sudo -k && sudo -k apt update && sudo -k apt install --only-upgrade unstoppable-code-desktop
```

If the app is open during the update and you're running version 1.27.0 or
later, select **Relaunch to finish**.
You can relaunch now or wait until your agents are idle. Save or discard any
workflow edits and wait for updates running in an app terminal to finish first.
When **On this computer** notifications are on and no app window is focused, a
desktop notification also says the app was updated.

Releases before 1.19.0 did not register the repository. If you installed an older
`.deb`, download and verify the current stable `.deb` for your architecture,
then install it once more with `sudo apt install ./<file>.deb`.
Future updates then flow through APT.

When a newer version is available, choose either option in **Settings**:

- **Open Software Updater** to update the app alongside other Ubuntu updates.
  Review and install the updates in Software Updater.
- Use the APT command above to update only Unstoppable Code. Copy it, or select
  **Open in terminal** with a local project selected to have it typed for you.
  Press Enter to run it, then type your password each time sudo asks. It asks
  twice: the `-k` options clear any password sudo saved for this terminal and
  keep it from saving the one you type.

If Software Updater is not installed, **Settings** shows only the APT option.
The app never installs updates or requests administrator access.
Software Updater may ask for your password; the app itself never does.

**Update available** in the sidebar opens Software Updater when it is installed.
Otherwise, it opens the terminal, or **Settings** when no local project is selected.

## Trust the signing key

The package installs the repository's OpenPGP signing key at
`/usr/share/keyrings/unstoppable-code-desktop-archive-keyring.gpg` and its
APT source at `/etc/apt/sources.list.d/unstoppable-code-desktop.sources`.
The source uses `https://releases.unstoppable.ai/apt/unstoppable-code`,
suite `stable`, component `main`, and your package's architecture.
Its `Signed-By` setting limits trust in this key to that source.

This is the same key used by the Arch Linux repository. The
[download page](/download) shows it under **Linux signing keys** and provides
the [public key](https://unstoppable.ai/landing/linux-release-apt-signing.gpg).

**Signing key fingerprint:** `EAEE5CCCD96A3DA70419CB615BD91FB78426D5B4`

Check the installed keyring:

```sh
gpg --show-keys /usr/share/keyrings/unstoppable-code-desktop-archive-keyring.gpg
```

Compare the complete fingerprint, ignoring spaces, with the one above and on
the download page. The key's name is
`Unstoppable Code Release Signing <release-signing@unstoppabledomains.com>`.
If it does not match, stop and contact support. Installing the current `.deb`
sets up the keyring for you; no manual key import is needed.

## Install updates automatically (optional)

Ubuntu installs its own security updates every day with unattended-upgrades.
You can let it install Unstoppable Code updates on the same schedule. You need
administrator access once, and stable version 1.19.0 or newer installed as a
`.deb`, with the signed Unstoppable Code APT repository enabled.

Automatic updates are on by default in Ubuntu Desktop. Check the settings:

```sh
sudo apt-config dump APT::Periodic::Enable APT::Periodic::Update-Package-Lists APT::Periodic::Unattended-Upgrade
```

The `Update-Package-Lists` and `Unattended-Upgrade` lines must end in `"1";`.
If they don't, run `sudo dpkg-reconfigure -plow unattended-upgrades` and answer
**Yes**. You can also turn on automatic security updates in Software & Updates.
Then check the effective settings again:

```sh
sudo apt-config dump APT::Periodic::Enable APT::Periodic::Update-Package-Lists APT::Periodic::Unattended-Upgrade
```

If either interval still does not end in `"1";`, stop and contact your
administrator before continuing.

If an `Enable` line appears, it must end in `"1";` too. No `Enable` line means
APT's daily update script is enabled by default. Check the timers and services:

```sh
sudo systemctl show -p Id -p LoadState -p ActiveState -p UnitFileState apt-daily.timer apt-daily-upgrade.timer apt-daily.service apt-daily-upgrade.service
```

Both timers must show `LoadState=loaded`, `ActiveState=active` and
`UnitFileState=enabled`. Both services must show `LoadState=loaded`, with
neither `masked` nor `masked-runtime` for `UnitFileState`.
If `Enable` is `"0";` or any of these checks fails, stop and contact your
administrator before continuing.

To turn on automatic app updates, run:

```sh
echo 'Unattended-Upgrade::Origins-Pattern:: "origin=Unstoppable,label=Unstoppable Code,codename=stable,site=releases.unstoppable.ai";' \
  | sudo tee /etc/apt/apt.conf.d/52unstoppable-code-desktop-unattended-upgrades \
  && sudo chmod 0644 /etc/apt/apt.conf.d/52unstoppable-code-desktop-unattended-upgrades
```

This adds the app's repository to the sources unattended-upgrades installs
from. Ubuntu's own sources stay as they are. To check that the file is readable, run:

```sh
apt-config dump Unattended-Upgrade::Origins-Pattern
```

It shows the line you added. If it reports `Permission denied` for that file,
run the enable command again to fix its permissions.

Then check the effective setting:

```sh
sudo apt-config dump Unattended-Upgrade::Origins-Pattern
```

If the app's pattern is missing from this output, stop and contact your
administrator before continuing.

To see what the next daily run would install, without installing anything, run:

```sh
sudo apt-get update --error-on=any && sudo env LC_ALL=C LANGUAGE=C unattended-upgrades --dry-run --debug
```

If the refresh fails, fix the reported problem and run the command again.

When an app update is available, `unstoppable-code-desktop` appears after
`Packages that will be upgraded`.

Updates then install once a day, without a password prompt. If the app is
open while an update installs, quit and reopen it when your agents are idle.
It then runs the new version. If the app is closed, it opens on the new
version next time. Updates wait while the computer runs on battery or uses a
metered connection.

To turn automatic app updates off, delete the file:

```sh
sudo rm /etc/apt/apt.conf.d/52unstoppable-code-desktop-unattended-upgrades
```

Removing the app does not delete this file, so delete it yourself.

## Troubleshoot common problems

| Problem                                                                              | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No download or update is available                                                   | Check your connection and try again. Wait for a download matching your architecture.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| APT reports the wrong architecture                                                   | Run `dpkg --print-architecture` again and download the matching package.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| APT cannot install dependencies                                                      | Run `sudo apt update`, check that your Ubuntu software sources are enabled, and retry the install command.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| APT reports `Download is performed unsandboxed as root` and `_apt` permission denied | APT's download helper runs as `_apt`, which cannot read the package inside your home directory. APT falls back to root for that local file. Check whether the install succeeded with `dpkg-query -W -f='${Status}\n' unstoppable-code-desktop`. If it prints `install ok installed`, ignore the warning. Open the app as described above, as your normal user, never with `sudo`. To avoid the warning, or if APT stopped with an error, open a terminal in your download folder. Replace `<file>.deb` with the exact package filename, then run `sudo install -T -m 0644 ./<file>.deb /var/tmp/<file>.deb && sudo apt install /var/tmp/<file>.deb`. Root owns the staged file, and `_apt` can read it. This warning is about APT's download sandbox, not the app's own sandbox. |
| `apt update` reports `NO_PUBKEY` or "not signed" for the Unstoppable Code repository | Download, verify, and reinstall the current stable `.deb` to restore its signing keyring, then run `sudo apt update` again. If the error remains, contact support; do not bypass signature checks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| APT still shows an older version after a release                                     | Run `sudo apt update` to refresh the repository index, then `sudo apt upgrade`. If the installed `.deb` predates 1.19.0, install the current `.deb` once more first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Sign-in cannot save your details                                                     | Install GNOME Keyring if needed, sign out and back in, and unlock it in **Passwords and Keys**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| The window stays minimized after you open a link                                     | On Ubuntu 24.04 with GNOME on Wayland, this happens when you use the command line or Alt+F2 (for example, `xdg-open`). Open the window from the dock. The running app has already opened the linked page. Links from a browser or the app menu bring the window forward.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A sandbox error prevents launch                                                      | Do not disable the sandbox; contact support instead.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

If you still need help, use [Contact support](/support/troubleshooting/contact-support).
Include the app version, architecture, Ubuntu version, and the step that failed.
Remove tokens, credentials, and private paths from any logs you share.
