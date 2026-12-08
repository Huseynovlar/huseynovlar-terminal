# MAIN Host CI/CD & Security Hardening Runbook

> **Rule:** Never disable existing SSH access or modify `sshd_config` / `sudoers` without keeping an active root/admin session open and verifying a new SSH session first. Never touch `mt5-xau` or restart live trading containers.

---

## 1. Initial Atomic Update of `/usr/local/bin/huseynovlar-terminal-deploy` (No `git`, No Container Restarts)

`/opt/huseynovlar-terminal` is not a Git repository, and the self-hosted Runner workdir is stale (`2d4b275`).
`deploy-bot` MUST NOT have write access to `/usr/local/bin/`.

After committing & pushing to `main`, obtain the exact `<COMMIT_SHA>` and `<DEPLOY_SH_SHA256>` / `<INSTALLER_SHA256>` from the release summary, then run as admin on MAIN:

```bash
# 1. Verify current script backup baseline
sha256sum /usr/local/bin/huseynovlar-terminal-deploy

# 2. Download ONLY the two scripts by immutable commit SHA (via gh CLI or curl)
COMMIT_SHA="<40-char-commit-sha>"
TMP_INIT="$(mktemp -d)"
gh api -H "Accept: application/vnd.github.raw" \
  "repos/Huseynovlar/huseynovlar-terminal/contents/deploy/scripts/install-deploy-script.sh?ref=${COMMIT_SHA}" \
  > "${TMP_INIT}/install-deploy-script.sh"
gh api -H "Accept: application/vnd.github.raw" \
  "repos/Huseynovlar/huseynovlar-terminal/contents/deploy/scripts/deploy.sh?ref=${COMMIT_SHA}" \
  > "${TMP_INIT}/deploy.sh"

# 3. Verify exact SHA256 hashes BEFORE installing
echo "<INSTALLER_SHA256>  ${TMP_INIT}/install-deploy-script.sh" | sha256sum -c --strict
echo "<DEPLOY_SH_SHA256>  ${TMP_INIT}/deploy.sh" | sha256sum -c --strict
bash -n "${TMP_INIT}/install-deploy-script.sh" "${TMP_INIT}/deploy.sh"

# 4. Install the root-only atomic promoter to /usr/local/sbin/
sudo install -o root -g root -m 0750 \
  "${TMP_INIT}/install-deploy-script.sh" /usr/local/sbin/huseynovlar-install-deploy-script

# 5. Atomically update /usr/local/bin/huseynovlar-terminal-deploy (TOCTOU-free under shared lock, ZERO extra backups, ZERO container restarts)
sudo /usr/local/sbin/huseynovlar-install-deploy-script \
  --from-file "${TMP_INIT}/deploy.sh" --expected-sha256 "<DEPLOY_SH_SHA256>"

rm -rf "${TMP_INIT}"
```

### Ongoing Updates (Zero `git`, Zero Runner Workdir Dependency)
Every subsequent production deploy verifies `deploy.sh` via `SHA256SUMS` + `release-manifest.json` and stages it atomically to `/opt/huseynovlar-terminal/staged-deploy/`. If the script changed, the deploy log prints the exact promotion command:
```bash
sudo /usr/local/sbin/huseynovlar-install-deploy-script --from-staged --expected-sha256 <SHA256>
```

---

## 2. SSH Hardening for `deploy-bot` (Item 6)

1. Use a **dedicated** `ed25519` key solely for GitHub Actions `production` environment (`secrets.DEPLOY_SSH_KEY`).
2. Restrict `~deploy-bot/.ssh/authorized_keys` to:
   ```text
   restrict,no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty,from="100.104.165.77,127.0.0.1,172.16.0.0/12",command="/usr/local/bin/huseynovlar-terminal-deploy" ssh-ed25519 <DEPLOY_PUBKEY> deploy-bot-ci
   ```
3. Add `/etc/ssh/sshd_config.d/90-deploy-bot.conf` (test with `sudo sshd -t` before `systemctl reload ssh`):
   ```text
   Match User deploy-bot
       PasswordAuthentication no
       KbdInteractiveAuthentication no
       AllowTcpForwarding no
       AllowAgentForwarding no
       X11Forwarding no
       PermitTTY no
       PermitTunnel no
       PermitUserEnvironment no
       ForceCommand /usr/local/bin/huseynovlar-terminal-deploy
   ```

---

## 3. Minimizing `sudo` & Docker Socket Exposure (Item 7)

> **Security Note:** Direct access to `/var/run/docker.sock` (membership in group `docker`) is **equivalent to root** on the host (any user with socket access can bind-mount `/` into a container).

- **`deploy-bot`**:
  - Remove any broad `NOPASSWD: ALL` sudoers rules. Once legacy `terminal-ingest-proxy` is removed, `deploy-bot` requires **zero** `sudo` rules.
  - Never grant `deploy-bot` write access to `/usr/local/bin/`, `/usr/local/sbin/`, `/etc/sudoers.d/`, or `/etc/ssh/`.
  - `deploy-bot` access to Docker is gated exclusively behind `ForceCommand /usr/local/bin/huseynovlar-terminal-deploy` + `from=` IP restriction + mandatory `SHA256SUMS` + `release-manifest.json` + image digest verification.
- **`github-runner` container**:
  - In `hybrid` mode (default), the self-hosted runner **never runs Docker builds** — it only downloads `release.tgz`, checks SHA256, and streams it via SSH to `deploy-bot`.
  - Therefore, in `hybrid` mode `/var/run/docker.sock` can be **unmounted** from `github-runner` entirely (mount it only if/when switching `CI_RUNNER_MODE=self-hosted`).
  - Keep `github-runner` non-root with zero host `sudo` privileges.

---

## 4. Safe Migration of `Haji` from Permanent `sudo -i` to Scoped Admin Access (Item 11)

Perform in this exact order while keeping an existing SSH session open:

1. **Create audited scoped sudoers** (`/etc/sudoers.d/50-haji-ops`, validated via `sudo visudo -cf /etc/sudoers.d/50-haji-ops`):
   ```text
   Defaults:Haji use_pty, timestamp_timeout=5, logfile="/var/log/sudo-haji.log"
   Cmnd_Alias TERMINAL_OPS = \
       /usr/local/sbin/huseynovlar-install-deploy-script, \
       /usr/bin/systemctl status *, \
       /usr/bin/systemctl restart ssh, \
       /usr/bin/systemctl reload ssh, \
       /usr/bin/docker ps *, \
       /usr/bin/docker logs *, \
       /usr/bin/docker inspect *, \
       /usr/bin/docker stats *, \
       /usr/bin/docker update --memory * --memory-swap * mt5-market-feeder, \
       /usr/bin/docker exec mt5-market-feeder supervisorctl *
   Haji ALL=(root) TERMINAL_OPS
   ```
   *(Keep a separate break-glass root/console recovery method or retain standard passworded `sudo` until all daily workflows are verified with `TERMINAL_OPS`.)*
2. **Verify in a NEW terminal window** before changing anything else:
   ```bash
   ssh Haji@100.104.165.77
   sudo -l
   sudo /usr/bin/docker ps
   ```
3. Only after confirming the new SSH session and `sudo -l` work reliably, stop using `sudo -i` in daily operations and ensure `PermitRootLogin no` in `/etc/ssh/sshd_config.d/99-hardening.conf` (after `sudo sshd -t`).
