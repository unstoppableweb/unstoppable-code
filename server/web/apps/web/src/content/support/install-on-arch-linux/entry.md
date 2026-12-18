---
title: 'Install on Arch Linux'
description: 'Install Unstoppable Code on Arch Linux from the signed pacman repository, keep it updated with pacman, and set up a keyring for your sign-in.'
date: 2026-10-26
updated: 2026-12-07
author: nick-shatilo
category: getting-started
keywords:
  - Arch Linux
  - pacman repository
  - install on Arch Linux
  - Hyprland keyring
  - Secret Service
  - Wayland flags
draft: false
---

Unstoppable Code has a signed pacman repository for Arch Linux. You trust its signing key once, add the repository, and then install and update the app with pacman like any other package.

## Before you start

- You need Arch Linux on x86_64, fully updated. Arch is a rolling release, so only a current system is supported. Partial upgrades (`pacman -Sy <package>` without `-u`) are not supported.
- You need an account that can run `sudo`.
- To save your sign-in, you need a keyring that provides the Secret Service, such as GNOME Keyring, KWallet or KeePassXC. See **Set up a keyring** below.

Arch Linux ARM and distributions based on Arch, such as Manjaro or EndeavourOS, are not supported.

## Install the app

### 1. Update your system

```sh
sudo pacman -Syu
```

### 2. Trust the signing key

The repository and its packages are signed with the Unstoppable Code release signing key, the same key that signs the Unstoppable Code APT repository. The download page shows the same fingerprint:

**Signing key fingerprint:** `EAEE5CCCD96A3DA70419CB615BD91FB78426D5B4`

Set the fingerprint, make sure pacman's keyring is initialized (running this again is safe), and download the public key:

```sh
FINGERPRINT=EAEE5CCCD96A3DA70419CB615BD91FB78426D5B4
sudo pacman-key --init
curl -fsSLO https://releases.unstoppable.ai/arch/unstoppable-code/stable/signing-key.gpg
gpg --show-keys signing-key.gpg | grep -Ex " +$FINGERPRINT"
```

The last command prints the fingerprint. If it prints nothing, stop: the file you downloaded is not the published key. Otherwise add the key to pacman's keyring and sign it locally, which tells pacman you trust it:

```sh
sudo pacman-key --add signing-key.gpg
sudo pacman-key --lsign-key "$FINGERPRINT"
rm signing-key.gpg
```

### 3. Add the repository

```sh
printf '\n[unstoppable-code]\nServer = %s\n' 'https://releases.unstoppable.ai/arch/unstoppable-code/stable/$arch' | sudo tee -a /etc/pacman.conf
```

This adds these two lines to `/etc/pacman.conf`. You can also add them with an editor. Keep `$arch` as written; pacman replaces it. Use this `stable` address: the server's other channels carry unreleased test builds and are not supported.

```ini
[unstoppable-code]
Server = https://releases.unstoppable.ai/arch/unstoppable-code/stable/$arch
```

### 4. Install the keyring and the app

```sh
sudo pacman -Syu unstoppable-code-keyring
sudo pacman -S unstoppable-code-desktop
```

The keyring package adds the repository's keys to pacman. When the signing key changes, a normal update brings the new key, so you never repeat step 2.

Open Unstoppable Code from your app launcher, or run `unstoppable-code-desktop`.

## Update the app

Update the app with the rest of your system. Arch Linux doesn't support updating one package alone. This updates `unstoppable-code-desktop` and `unstoppable-code-keyring` with your other packages:

```sh
sudo -k && sudo -k pacman -Syu
```

When a new version is available, the app shows **Update available**. Select it to open Pamac if it's installed, or to type the command in a new terminal tab in the app. In **Settings**, you can select **Open Pamac** if it's offered, select **Open in terminal**, or copy the command. The app types the command without pressing Enter. Press Enter, then enter your password at the sudo prompt if asked. The app doesn't ask for your password.

A paired computer with full control can type into the app's terminal, so use Pamac or your own terminal if you're paired.

If the package is replaced while the app is running, the app shows **Relaunch to finish**. You can relaunch now or when the app is idle.

The app never installs updates or requests administrator access. Pamac may ask for your password; the app itself never does.

## Install updates automatically (optional)

You can opt in to a daily system service. If the only pending updates are for Unstoppable Code or its optional auto-update package, it runs a full system update. If any other package has an update, even one held back with `IgnorePkg` or `IgnoreGroup`, it does nothing; update as usual instead. Installing the package does not enable its timer.

```sh
sudo -k && sudo -k pacman -Syu unstoppable-code-desktop-auto-update
sudo -k && sudo -k systemctl enable --now unstoppable-code-desktop-auto-update.timer
```

Check the next run and read the service's journal:

```sh
systemctl list-timers unstoppable-code-desktop-auto-update.timer
journalctl -u unstoppable-code-desktop-auto-update.service
```

Each run ends with a `RESULT=` line:

| Result    | Meaning                                                                                               |
| --------- | ----------------------------------------------------------------------------------------------------- |
| `updated` | Unstoppable Code or the optional package was updated.                                                 |
| `none`    | No updates were waiting.                                                                              |
| `skipped` | The app is absent, pacman is busy, another package needs updating, or a check failed. Read `reason=`. |
| `refused` | A safety check failed, including a pending keyring update. Read `reason=`.                            |
| `aborted` | A new change appeared after the check; no package was installed.                                      |
| `stopped` | The service was stopped before upgrading.                                                             |
| `failed`  | Pacman or a post-update check failed; inspect the journal and pacman's log.                           |

If the update installed a new desktop app version while the app was open, it shows **Relaunch to finish**. An update only to this optional package shows nothing in the app. The app never installs updates or asks for a password; the system service does the update.

This service never adds or removes packages, and it never updates `unstoppable-code-keyring`. When a keyring update is waiting, run `sudo -k && sudo -k pacman -Syu` yourself. It only works with pacman's signature checks enabled and the standard file-backed GnuPG setup; it refuses repositories whose `SigLevel` uses `Never`, `TrustAll` or package `Optional`, or a keyboxd or customized GnuPG key store. If an update appears between its check and the upgrade, it aborts without installing anything. The package databases have then been refreshed, so run `sudo -k && sudo -k pacman -Syu` before installing anything else.

The service skips a run when pacman is busy, the network or a repository is down, or the computer is on battery. A normal shutdown or reboot waits for a running update to finish. A forced power-off, or one systemd forces after its shutdown deadline, can leave a pacman lock behind; see [Database lock left behind](#database-lock-left-behind).

To pause automatic updates without removing the package:

```sh
sudo -k && sudo -k systemctl disable --now unstoppable-code-desktop-auto-update.timer
```

To turn them off and remove the optional package:

```sh
sudo -k && sudo -k pacman -Rns unstoppable-code-desktop-auto-update
```

## Uninstall the app

If you turned on [automatic updates](#install-updates-automatically-optional), turn them off first.

Remove the repository's keys, the two packages and the repository section:

```sh
for key in $(cut -d: -f1 /usr/share/pacman/keyrings/unstoppable-code-trusted); do
  sudo pacman-key --delete "$key"
done
sudo pacman -Rns unstoppable-code-desktop unstoppable-code-keyring
sudo sed -i '/^\[unstoppable-code\]$/,/^Server = /d' /etc/pacman.conf
```

Your settings, chats and projects stay on your computer. To delete them too, remove `~/.unstoppable-code`, `~/.unstoppable-code-secure`, `~/.config/Unstoppable Code` and `~/.config/unstoppable-code-desktop-flags.conf`. This deletes the projects the app created.

## Set up a keyring

The app saves your sign-in to a keyring, never as plain text. Without one, it cannot save your sign-in.

- **GNOME:** GNOME Keyring is installed and unlocked when you sign in to your computer.
- **KDE Plasma:** KWallet is installed with Plasma. Keep it enabled in System Settings.
- **KeePassXC:** turn on **Secret Service Integration** in its settings, and keep your database unlocked while the app runs.
- **Hyprland or Sway:** set up GNOME Keyring as below.

On Hyprland or Sway, install GNOME Keyring:

```sh
sudo pacman -S gnome-keyring libsecret
```

It starts when an app first needs it, and asks you to create a keyring and choose its password. On Hyprland, also add this line to `~/.config/hypr/hyprland.conf` so the keyring's password prompt can open:

```ini
exec-once = dbus-update-activation-environment --systemd --all
```

Sway on Arch already does this, as long as your config includes `/etc/sway/config.d/*`.

To unlock the keyring when you sign in to your computer, give it the same password as your account and add these lines to the PAM file of your login program, such as `/etc/pam.d/login`, `/etc/pam.d/greetd` or `/etc/pam.d/sddm`. Put each line after the other lines of its type:

```text
auth       optional     pam_gnome_keyring.so
session    optional     pam_gnome_keyring.so auto_start
```

To check that your keyring works, store, read and remove a test secret. `lookup` must print the value you typed:

```sh
secret-tool store --label='Secret Service test' test unstoppable-code
secret-tool lookup test unstoppable-code
secret-tool clear test unstoppable-code
```

## Run on Wayland

The app runs on Wayland and X11. To pass extra flags, list them one per line in `~/.config/unstoppable-code-desktop-flags.conf`. Lines starting with `#` are ignored. For example, to run natively on Wayland with input method support:

```text
# Run natively on Wayland
--ozone-platform=wayland
--enable-wayland-ime
```

Use `--ozone-platform=x11` to run through XWayland instead. Flags that turn off the app's sandbox, such as `--no-sandbox`, are ignored.

## Fix common problems

### The keyring package is missing

If `unstoppable-code-keyring` or its files are missing, pacman can't check new signing keys. Reinstall the keyring package as part of a full system update:

```sh
sudo -k && sudo -k pacman -Syu unstoppable-code-keyring
```

If pacman reports an unknown or untrusted signature, repeat [step 2: Trust the signing key](#2-trust-the-signing-key).

### Database lock left behind

1. Don't remove the lock while anything might be using it. Removing a lock
   that a running update holds can corrupt pacman's database. The lock's age
   alone doesn't show that it was left behind.
2. Close Pamac and other package tools, and pause any scheduled update
   services or timers. If you can't be sure no new package transaction will
   start, [contact support](https://unstoppable.ai/support/troubleshooting/contact-support)
   instead of removing the lock.
3. Wait for any running package transaction to finish. Don't stop it to free
   the lock.
4. As an administrator, use `fuser` (from `psmisc`) immediately before removing the lock
   to check who holds it. Run it as root so it can see every user's processes:

   ```sh
   sudo -k && sudo -k fuser -v /var/lib/pacman/db.lck
   ```

   Check the result before doing anything else:
   - If `fuser` lists a process, wait for it to finish. Don't remove the lock
     or stop the process. Repeat the holder check after it finishes.
   - If `fuser` prints nothing and exits with status 1, nothing holds the
     lock. Only then remove it with the command below. If any package activity
     starts before removal, stop and repeat the steps above.
   - If `fuser` is missing, the command fails, or you can't interpret its
     output, stop. Restart the computer, start no updates, and check again.
     If you still can't check, [contact support](https://unstoppable.ai/support/troubleshooting/contact-support)
     instead of removing the lock.

   ```sh
   sudo -k && sudo -k rm /var/lib/pacman/db.lck
   ```

   Run the update again after removing the unused lock.

Never kill a running pacman, Pamac or other package process to free the lock.
The app shows the diagnostic and links to this guide. It never removes,
ignores or expires the lock.

### Other problems

- **`unknown trust`, `unknown public key` or `invalid or corrupted package (PGP signature)` for unstoppable-code:** pacman does not trust the key that signed the repository. Repeat [step 2](#2-trust-the-signing-key) with the fingerprint on this page, then run the [update command](#update-the-app). If the error names an official Arch package instead, run `sudo pacman -Sy archlinux-keyring && sudo pacman -Su`.
- **`invalid or corrupted database` right after a new version came out:** the update was being published. Wait a minute and run the [update command](#update-the-app) again. If it keeps failing, run `sudo pacman -Syyu`.
- **The app does not start:** run `unstoppable-code-desktop` in a terminal to see why. If you changed to a kernel that turns off user namespaces, such as `linux-hardened`, reinstall the app with `sudo pacman -S unstoppable-code-desktop`.

The app's log is `~/.config/Unstoppable Code/logs/main.log`. Include it when you [contact support](/support/troubleshooting/contact-support).

## Next steps

[Log in to your account](/support/accounts-and-billing/sign-in-to-your-account), then [start your first project](/support/getting-started/start-your-first-project).
