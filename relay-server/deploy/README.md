# Deploying the Remodex relay (`remodex-relay`)

Self-hostable relay for Remodex pairing, trusted-session lookup and encrypted
forwarding. It is a single Rust binary with no runtime dependencies beyond glibc
(the `gnu` build) or nothing at all (the `musl` build).

## 1. Build (on your Mac / any machine with Rust)

```sh
relay-server/deploy/build-linux.sh                                    # glibc >= 2.17, x86_64
TARGET=x86_64-unknown-linux-musl relay-server/deploy/build-linux.sh  # fully static (Alpine, any glibc)
```

Requires `rustup`, `zig` and `cargo-zigbuild` (`brew install zig cargo-zigbuild`).
The script writes `relay-server/dist/remodex-relay-<version>-<target>.tar.gz` containing:

```
remodex-relay          the binary
relay-server.sh        start/stop/restart/status/health/logs/run/install
relay-server.env       configuration template
relay-server.service   optional systemd unit
README.md              this file
SHA256SUMS
```

## 2. Upload and install

```sh
scp relay-server/dist/remodex-relay-*-linux-x86_64-*.tar.gz user@server:/tmp/
ssh user@server
tar xzf /tmp/remodex-relay-*-x86_64-*.tar.gz -C /opt && cd /opt/remodex-relay-*
sudo ./relay-server.sh install        # /opt/remodex/remodex-relay, /usr/local/bin/remodex-relay-ctl, /etc/remodex/relay-server.env
sudo vi /etc/remodex/relay-server.env # set REMODEX_RELAY_BIND, RELAY_USER, APNs credentials
sudo remodex-relay-ctl start
```

`install` keeps an existing `/etc/remodex/relay-server.env`. Without `install`
you can also run `sudo ./relay-server.sh start` straight from the extracted
directory (the binary next to the script is used).

## 3. Manage

```sh
sudo remodex-relay-ctl start      # background start, waits for GET /health
sudo remodex-relay-ctl stop       # SIGTERM, SIGKILL after RELAY_STOP_TIMEOUT
sudo remodex-relay-ctl restart
sudo remodex-relay-ctl status     # exit 0 running, 1 unhealthy, 3 stopped
sudo remodex-relay-ctl health     # probe /health
sudo remodex-relay-ctl logs       # tail -F /var/log/remodex-relay/relay.log
remodex-relay-ctl run             # foreground (Docker / debugging)
```

What the manager does for you:

- pid file (`/var/run/remodex-relay/relay.pid`) + `/proc` scan, so a relay started by hand
  or with a stale pid file is still found and stopped safely (it refuses to kill a
  process that is not `remodex-relay`);
- waits for `GET /health` after `start` and prints the last log lines if the process died;
- drops to `RELAY_USER` when invoked as root (`runuser`/`su`), creating the pid/log directories;
- rotates `relay.log` to `relay.log.1` when it passes `RELAY_LOG_MAX_BYTES` (50 MiB);
- works as plain non-root user too (pid/log fall back to `~/.remodex-relay/`).

### systemd instead of the script

```sh
sudo ./relay-server.sh install --systemd     # creates RELAY_USER if missing, installs + enables the unit
sudo systemctl start remodex-relay && journalctl -u remodex-relay -f
```

Pick one supervisor (systemd *or* the script) for a host; systemd restarts the
service automatically, so `remodex-relay-ctl stop` would not stick.

### Docker

The relay is stateless, so the smallest image is `FROM scratch` with the static
`musl` build; for the `gnu` build use any glibc base (`debian:bookworm-slim`).

```dockerfile
FROM scratch
COPY remodex-relay /remodex-relay
ENV REMODEX_RELAY_BIND=0.0.0.0:8787
EXPOSE 8787
ENTRYPOINT ["/remodex-relay"]
```

`relay-server.sh run` is the equivalent when you want the env-file handling inside
an image that has a shell (`ENTRYPOINT ["/opt/remodex/relay-server.sh", "run"]`).

## 4. Configuration

Everything is an environment variable (file `/etc/remodex/relay-server.env`, or the
process environment; the environment wins over the file). See `relay-server.env` for
the annotated list:

| Variable | Default | Read by | Meaning |
| --- | --- | --- | --- |
| `REMODEX_RELAY_BIND` | `0.0.0.0:8787` | relay | listen address |
| `REMODEX_RELAY_GRACE_MS` | `15000` | relay | Mac absence grace window |
| `REMODEX_RELAY_DETAILED_HEALTH` | `1` | relay | `0` hides counters from `/health` |
| `REMODEX_APNS_KEY_ID`, `REMODEX_APNS_TEAM_ID`, `REMODEX_APNS_TOPIC`, `REMODEX_APNS_PRIVATE_KEY` or `REMODEX_APNS_PRIVATE_KEY_PATH` | unset | relay | enable APNs push delivery |
| `REMODEX_APNS_BASE_URL` | `https://api.push.apple.com` | relay | sandbox: `https://api.sandbox.push.apple.com` |
| `RELAY_USER` | empty | script | run as this user when started as root |
| `RELAY_BIN`, `RELAY_PID_FILE`, `RELAY_LOG_FILE` | `/opt/remodex/remodex-relay`, `/var/run/remodex-relay/relay.pid`, `/var/log/remodex-relay/relay.log` | script | file locations |
| `RELAY_HEALTH_URL` | derived from `REMODEX_RELAY_BIND` | script | health probe target |
| `RELAY_START_TIMEOUT`, `RELAY_STOP_TIMEOUT` | `15`, `20` | script | seconds |

Point the Mac bridge and the phone apps at `wss://<your-host>/relay/...` through a
TLS reverse proxy (nginx/Caddy) in front of `REMODEX_RELAY_BIND=127.0.0.1:8787`, or
expose the port directly for testing (`ws://host:8787`).

## 5. Troubleshooting

- `start` prints `exited during start-up` with the log tail. Typical causes: the port is in
  use (`Address already in use`), or the `gnu` binary on a musl-only host such as Alpine
  (`not found`) — build the `musl` target instead.
- `status` says `stale pid file ... is not remodex-relay`: the host rebooted and another
  process got the pid; the manager removes the file and continues.
- `permission denied stopping pid`: run the manager as root or as `RELAY_USER`.
