# Running llm-cairn as a macOS service

`deploy/macos/` has scripts that run llm-cairn as a launchd login job, keep SSH tunnels open between machines, and
remove either again. They are for the free `self` mode on your own Macs: no provider keys (the installer refuses them).

## Why a login job

`self` runs CLI providers such as `claude`, which keep their sign-in in the user's keychain. A boot-time daemon can't
read it, so the service runs as a login job of the signed-in user. After a restart nothing runs until that user logs in.

## Scripts

| Script | What it does |
|---|---|
| `install-service.sh <tag>` | Clones (or updates) a checkout at `~/llm-cairn`, checks out the release tag, builds it, copies the kinds file, writes the launchd job and waits until `/health` reports that version. Re-run with a new tag to update. |
| `install-tunnel.sh` | A launchd job that keeps `ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>` open, with keep-alives, restarted when it drops. Adds a `Host` entry to `~/.ssh/config`. |
| `uninstall.sh <label>` | Stops a job installed by either script and removes its plist. |
| `env.example` | The settings file for `install-service.sh`. |

`install-service.sh` options: `--env <file>` (default `~/.config/llm-cairn/llm-cairn.env`), `--label <launchd label>`
(default `com.grasshopperpebbles.llm-cairn`), `--kinds <file>` (copied to `~/.config/llm-cairn/kinds.json`; without it
the existing one is kept), `--repo-dir <dir>` (default `~/llm-cairn`). The port is `PORT` from the settings file.
It refuses to start if another process already listens on that port, or if `node` on PATH is older than 22 (the job runs the `node` found at install time). Log: `~/Library/Logs/<last part of the label>.log`.

`install-tunnel.sh` options: `--label`, `--user`, `--host`, `--key` (an SSH private key whose public key is in the
remote `authorized_keys`), `--local-port`, `--remote-port`, optional `--ssh-alias` (default: the label's last part) and
`--check-path` (default `/health`). The remote host key must already be in `~/.ssh/known_hosts`; the script tells you
the one command to run if it isn't.

Updating: make a new tag (never move an existing one; `git fetch --tags` refuses to overwrite it), then re-run
`install-service.sh <new-tag>` on each machine.

## Main machine plus a backup

A setup that keeps AI work off a laptop: llm-cairn runs on an always-on machine, and the laptop runs its own llm-cairn
that forwards to it and works locally only when it can't be reached. Callers on the laptop keep one address.

On the main machine (`LLM_CAIRN_MAX_CLI=2`):

```sh
deploy/macos/install-service.sh --kinds ./kinds.main.json v0.3.1
```

On the laptop: a tunnel to the main machine's engine, then the backup engine with
`LLM_CAIRN_UPSTREAM_URL=http://127.0.0.1:3012` and `LLM_CAIRN_MAX_CLI=1` in its settings file:

```sh
deploy/macos/install-tunnel.sh --label com.example.llm-cairn-tunnel --user me --host main-mac \
  --key ~/.ssh/id_ed25519_llm --local-port 3012 --remote-port 3002
deploy/macos/install-service.sh --env ~/.config/llm-cairn/laptop.env \
  --label com.example.llm-cairn-laptop --kinds ./kinds.laptop.json v0.3.1
```

Each machine's engine listens on `127.0.0.1` only. The tunnel's requests arrive on the main machine from its own
loopback, so the `self` key still works there and stays closed to the rest of the network.

## Reaching a model server on another Mac

macOS Local Network privacy blocks a background `node` (a launchd job) from reaching other machines on the LAN
(`EHOSTUNREACH`), and gives command-line tools no switch for it in System Settings. `/usr/bin/ssh` is not blocked. So
tunnel the model server's port to the engine's machine and point the kind at `127.0.0.1`:

```sh
deploy/macos/install-tunnel.sh --label com.example.models-tunnel --user me --host models-mac \
  --key ~/.ssh/id_ed25519_models --local-port 1234 --remote-port 1234 --check-path /v1/models
```

```json
{ "light": { "type": "openai-compatible", "baseUrl": "http://127.0.0.1:1234/v1", "model": "your-model" } }
```

LM Studio on the other Mac must have "Serve on Local Network" on.

## Rolling back

Run `uninstall.sh <label>` for each job, then run llm-cairn by hand from a checkout:
`node apps/server/dist/cli.js --env-file <settings file>`.
