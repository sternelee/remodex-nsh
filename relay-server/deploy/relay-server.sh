#!/bin/sh
# =============================================================================
# remodex-relay service manager
#
#   relay-server.sh start | stop | restart | status | health | logs | run
#   relay-server.sh install [--systemd]
#
# Pure POSIX sh: works with dash, busybox ash and bash on any Linux (and macOS
# for local testing). Configuration lives in /etc/remodex/relay-server.env (see
# relay-server.env) and every setting can also be passed through the
# environment. Run `relay-server.sh help` for the full reference.
# =============================================================================
set -u
umask 022

PROG="remodex-relay"

# --- locate ourselves ---------------------------------------------------------
self="${0#./}"
case "$self" in
    */*) ;;
    *) self="$(command -v "$self" 2>/dev/null || printf '%s' "$self")" ;;
esac
case "$self" in
    /*) ;;
    *) self="$PWD/$self" ;;
esac
SCRIPT_PATH="$self"
SCRIPT_DIR="$(dirname -- "$SCRIPT_PATH")"

# --- settings (env file > defaults, caller's environment > env file) ----------
RELAY_ENV_FILE="${RELAY_ENV_FILE:-/etc/remodex/relay-server.env}"
RELAY_BIN=""                             # default: next to this script, else /opt/remodex/remodex-relay
RELAY_USER=""                            # drop to this user when started as root ("" = keep the current user)
RELAY_PID_FILE=""                        # default: /var/run/remodex-relay/relay.pid
RELAY_LOG_FILE=""                        # default: /var/log/remodex-relay/relay.log
RELAY_HEALTH_URL=""                      # default: derived from REMODEX_RELAY_BIND
RELAY_START_TIMEOUT=""                   # seconds to wait for /health after start (default 15)
RELAY_STOP_TIMEOUT=""                    # seconds to wait after SIGTERM before SIGKILL (default 20)
RELAY_LOG_MAX_BYTES=""                   # rotate relay.log -> relay.log.1 above this size (default 50 MiB)
RELAY_LOG_LINES=""                       # lines shown by `logs` (default 100)

DEFAULT_BIN_DIR="/opt/remodex"
DEFAULT_PID_FILE="/var/run/remodex-relay/relay.pid"
DEFAULT_LOG_FILE="/var/log/remodex-relay/relay.log"

# These keep the caller's value when the env file also sets them.
PROTECTED_VARS="RELAY_BIN RELAY_USER RELAY_PID_FILE RELAY_LOG_FILE RELAY_ENV_FILE \
RELAY_HEALTH_URL RELAY_START_TIMEOUT RELAY_STOP_TIMEOUT RELAY_LOG_MAX_BYTES RELAY_LOG_LINES \
REMODEX_RELAY_BIND REMODEX_RELAY_GRACE_MS REMODEX_RELAY_DETAILED_HEALTH \
REMODEX_APNS_KEY_ID REMODEX_APNS_TEAM_ID REMODEX_APNS_TOPIC REMODEX_APNS_PRIVATE_KEY \
REMODEX_APNS_PRIVATE_KEY_PATH REMODEX_APNS_BASE_URL"

# --- output helpers -----------------------------------------------------------
info() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
hint() { printf '       %s\n' "$*" >&2; }
as_root() { [ "$(id -u)" = "0" ]; }
# "configured" = set to a non-empty value (empty and unset are both "use the default").
is_set() { eval "test -n \"\${$1+1}\" && test -n \"\$$1\""; }

require_binary() {
    [ -x "$RELAY_BIN" ] && return 0
    hint "expected the binary at $RELAY_BIN"
    hint "upload it next to this script, run '$PROG install', or set RELAY_BIN"
    die "binary not found or not executable"
}

# --- configuration ------------------------------------------------------------
# Source the env file (if readable) and export everything it defines. Values the
# caller already exported win over the file, so `REMODEX_RELAY_BIND=... relay-server.sh run`
# behaves the way you would expect.
load_env_file() {
    [ -r "$RELAY_ENV_FILE" ] || return 0
    __saved=""
    for __name in $PROTECTED_VARS; do
        if is_set "$__name"; then
            eval "__SAVED_$__name=\"\$$__name\""
            __saved="$__saved $__name"
        fi
    done
    set -a
    . "$RELAY_ENV_FILE"
    set +a
    for __name in $__saved; do
        eval "$__name=\"\$__SAVED_$__name\""
        eval "unset __SAVED_$__name"
    done
    unset __saved __name
}

# Fill in the defaults that are still empty after loading the environment.
resolve_defaults() {
    if [ -z "$RELAY_BIN" ]; then
        if [ -x "$SCRIPT_DIR/remodex-relay" ]; then
            RELAY_BIN="$SCRIPT_DIR/remodex-relay"
        elif [ -x "$SCRIPT_DIR/bin/remodex-relay" ]; then
            RELAY_BIN="$SCRIPT_DIR/bin/remodex-relay"
        else
            RELAY_BIN="$DEFAULT_BIN_DIR/remodex-relay"
        fi
    fi
    case "$RELAY_BIN" in
        /*) ;;
        *) RELAY_BIN="$PWD/${RELAY_BIN#./}" ;;
    esac
    [ -n "$RELAY_PID_FILE" ] || RELAY_PID_FILE="$DEFAULT_PID_FILE"
    [ -n "$RELAY_LOG_FILE" ] || RELAY_LOG_FILE="$DEFAULT_LOG_FILE"
    [ -n "$RELAY_START_TIMEOUT" ] || RELAY_START_TIMEOUT=15
    [ -n "$RELAY_STOP_TIMEOUT" ] || RELAY_STOP_TIMEOUT=20
    [ -n "$RELAY_LOG_MAX_BYTES" ] || RELAY_LOG_MAX_BYTES=$((50 * 1024 * 1024))
    [ -n "$RELAY_LOG_LINES" ] || RELAY_LOG_LINES=100
    BIN_NAME="${RELAY_BIN##*/}"
    BIN_NAME15="$(printf '%.15s' "$BIN_NAME")"   # /proc/<pid>/comm is truncated to 15 chars
}

bind_address() { printf '%s' "${REMODEX_RELAY_BIND:-0.0.0.0:8787}"; }

health_url() {
    if [ -n "$RELAY_HEALTH_URL" ]; then
        printf '%s\n' "$RELAY_HEALTH_URL"
        return 0
    fi
    bind="$(bind_address)"
    host="${bind%:*}"
    port="${bind##*:}"
    case "$host" in
        ""|0.0.0.0|"*"|"::"|"::0") host="127.0.0.1" ;;
        "[::]") host="[::1]" ;;
    esac
    printf 'http://%s:%s/health\n' "$host" "$port"
}

# 0 = healthy, 1 = unhealthy, 2 = no HTTP client available.
check_http() {
    if command -v curl >/dev/null 2>&1; then
        curl -fsS -m 3 -o /dev/null "$1" 2>/dev/null && return 0
        return 1
    fi
    if command -v wget >/dev/null 2>&1; then
        wget -q -T 3 -t 1 -O /dev/null "$1" 2>/dev/null && return 0
        wget -q -T 3 -O /dev/null "$1" 2>/dev/null && return 0   # busybox wget has no -t
        return 1
    fi
    return 2
}

# --- process helpers ------------------------------------------------------------
# Process name (comm) of a pid: Linux reads /proc, elsewhere falls back to ps.
proc_name() {
    if [ -d "/proc/$1" ]; then
        IFS= read -r n <"/proc/$1/comm" 2>/dev/null && printf '%s' "$n"
        return 0
    fi
    ps -o comm= -p "$1" 2>/dev/null | tr -d ' \n'
}

# Guard against killing an unrelated process that reused a stale pid.
pid_is_relay() {
    found="$(proc_name "$1")"
    [ -n "$found" ] || return 1
    found="${found##*/}"
    [ "$found" = "$BIN_NAME" ] || [ "$found" = "$BIN_NAME15" ]
}

pid_alive() {
    if kill -0 "$1" 2>/dev/null; then :; else
        { [ -d "/proc/$1" ] || ps -p "$1" >/dev/null 2>&1; } || return 1   # exists but owned by someone else
    fi
    if [ -r "/proc/$1/stat" ]; then
        # State letter after the closing parenthesis of the comm field; Z = zombie.
        IFS= read -r st <"/proc/$1/stat" 2>/dev/null || return 0
        st="${st##*) }"
        [ "${st%% *}" = "Z" ] && return 1
    else
        st="$(ps -o stat= -p "$1" 2>/dev/null | tr -d ' \n')"
        case "$st" in Z*) return 1 ;; esac
    fi
    return 0
}

# "user uptime" of a pid for `status`.
proc_details() {
    if [ -r "/proc/$1/stat" ] && [ -r /proc/uptime ]; then
        user="$(ls -ld "/proc/$1" 2>/dev/null | awk '{print $3}')"
        IFS= read -r st <"/proc/$1/stat" 2>/dev/null
        # shellcheck disable=SC2086
        set -- ${st##*) }
        start_ticks="${20:-0}"
        now="$(cut -d. -f1 /proc/uptime 2>/dev/null)"
        tck="$(getconf CLK_TCK 2>/dev/null)"
        case "$start_ticks$now$tck" in *[!0-9]*) start_ticks=0; now=0; tck=100 ;; esac
        [ -n "$tck" ] || tck=100
        secs=$((now - start_ticks / tck))
        [ "$secs" -ge 0 ] || secs=0
        if [ "$secs" -ge 86400 ]; then up="$((secs / 86400))d$((secs % 86400 / 3600))h"
        elif [ "$secs" -ge 3600 ]; then up="$((secs / 3600))h$((secs % 3600 / 60))m"
        else up="$((secs / 60))m$((secs % 60))s"; fi
    else
        user="$(ps -o user= -p "$1" 2>/dev/null | tr -d ' \n')"
        up="$(ps -o etime= -p "$1" 2>/dev/null | tr -d ' \n')"
    fi
    printf '%s %s' "$user" "$up"
}

read_pidfile() {
    [ -r "$RELAY_PID_FILE" ] || return 0
    read -r pid _ <"$RELAY_PID_FILE" 2>/dev/null && printf '%s' "$pid"
    return 0
}

write_pidfile() {
    printf '%s\n' "$1" >"$RELAY_PID_FILE.tmp.$$" && mv -f "$RELAY_PID_FILE.tmp.$$" "$RELAY_PID_FILE"
}

# Every live instance of the binary, space separated. Scans /proc so it also
# finds a relay that was started by hand or whose pid file was deleted.
find_relay_pids() {
    found=""
    if [ -d /proc ]; then
        for d in /proc/[0-9]*; do
            p="${d#/proc/}"
            [ "$p" = "$$" ] && continue
            IFS= read -r n <"$d/comm" 2>/dev/null || continue
            if [ "$n" = "$BIN_NAME" ] || [ "$n" = "$BIN_NAME15" ]; then
                found="$found $p"
            fi
        done
    elif command -v pgrep >/dev/null 2>&1; then
        found=" $(pgrep -x "$BIN_NAME" 2>/dev/null | tr '\n' ' ')"
    fi
    printf '%s' "$found"
}

# Populate RELAY_PIDS with every running instance; the pid-file process comes first.
relay_pids() {
    RELAY_PIDS=""
    pid="$(read_pidfile)"
    if [ -n "$pid" ] && pid_alive "$pid"; then
        if pid_is_relay "$pid"; then
            RELAY_PIDS="$pid"
        else
            warn "stale pid file $RELAY_PID_FILE: pid $pid is not $PROG, removing it"
            rm -f "$RELAY_PID_FILE"
        fi
    fi
    for p in $(find_relay_pids); do
        [ "$p" = "$RELAY_PIDS" ] || RELAY_PIDS="$RELAY_PIDS $p"
    done
    RELAY_PIDS="${RELAY_PIDS# }"
    [ -n "$RELAY_PIDS" ]
}

first_pid() { printf '%s' "${RELAY_PIDS%% *}"; }

# --- privileges and directories -----------------------------------------------
shell_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# When invoked as root with RELAY_USER configured, re-exec as that user so the
# daemon never runs as root. Runtime directories are created and handed over first.
drop_privileges() {
    as_root || return 0
    [ -n "$RELAY_USER" ] || return 0
    [ "$RELAY_USER" != "root" ] || return 0
    if ! id -u "$RELAY_USER" >/dev/null 2>&1; then
        hint "create it with: useradd --system --no-create-home --shell /usr/sbin/nologin $RELAY_USER"
        die "RELAY_USER=$RELAY_USER does not exist"
    fi
    mkdir -p "${RELAY_PID_FILE%/*}" "${RELAY_LOG_FILE%/*}" 2>/dev/null
    chown -R "$RELAY_USER" "${RELAY_PID_FILE%/*}" "${RELAY_LOG_FILE%/*}" 2>/dev/null
    for v in RELAY_BIN RELAY_USER RELAY_PID_FILE RELAY_LOG_FILE RELAY_ENV_FILE RELAY_HEALTH_URL \
             RELAY_START_TIMEOUT RELAY_STOP_TIMEOUT RELAY_LOG_MAX_BYTES RELAY_LOG_LINES; do
        eval "if [ -n \"\$$v\" ]; then export $v; fi"
    done
    cmd="exec $(shell_quote "$SCRIPT_PATH")"
    for a in "$@"; do cmd="$cmd $(shell_quote "$a")"; done
    info "switching to user $RELAY_USER"
    if command -v runuser >/dev/null 2>&1; then
        exec runuser -u "$RELAY_USER" -- "$SCRIPT_PATH" "$@"
    fi
    exec su -p -s /bin/sh -c "$cmd" "$RELAY_USER"
}

# Create (or fall back from) the pid/log directories. Called for every command
# so that `status`, `logs`, ... look at the same files `start` writes.
#   prepare_dirs        read-only commands keep the system paths when files exist there
#   prepare_dirs write  commands that write fall back to ~/.remodex-relay when needed
prepare_dirs() {
    DIRS_WRITABLE=1
    pid_dir="${RELAY_PID_FILE%/*}"
    log_dir="${RELAY_LOG_FILE%/*}"
    mkdir -p "$pid_dir" "$log_dir" 2>/dev/null
    if [ -w "$pid_dir" ] && [ -w "$log_dir" ]; then
        if as_root && [ -n "$RELAY_USER" ] && [ "$RELAY_USER" != "root" ]; then
            chown -R "$RELAY_USER" "$pid_dir" "$log_dir" 2>/dev/null
        fi
        return 0
    fi
    if [ "${1-}" = "write" ] || { [ ! -e "$RELAY_PID_FILE" ] && [ ! -e "$RELAY_LOG_FILE" ]; }; then
        # Cannot use the system paths: use the user's home instead.
        fallback="${HOME:-/tmp}/.remodex-relay"
        mkdir -p "$fallback" || die "cannot create $fallback"
        DIRS_FALLBACK="$fallback"
        DIRS_SYSTEM="$pid_dir or $log_dir"
        RELAY_PID_FILE="$fallback/relay.pid"
        RELAY_LOG_FILE="$fallback/relay.log"
        return 0
    fi
    # Read-only observer (another user's relay): keep the system paths.
    DIRS_WRITABLE=""
}

rotate_log() {
    [ -f "$RELAY_LOG_FILE" ] || return 0
    size="$(wc -c <"$RELAY_LOG_FILE" 2>/dev/null | tr -d ' \n')"
    case "$size" in ''|*[!0-9]*) return 0 ;; esac
    [ "$size" -ge "$RELAY_LOG_MAX_BYTES" ] || return 0
    mv -f "$RELAY_LOG_FILE" "$RELAY_LOG_FILE.1"
    info "rotated $RELAY_LOG_FILE -> $RELAY_LOG_FILE.1"
}

# --- commands -----------------------------------------------------------------
cmd_start() {
    if [ -n "${DIRS_FALLBACK-}" ]; then
        warn "cannot write to $DIRS_SYSTEM; using $DIRS_FALLBACK for the pid and log files"
    fi
    if [ -z "${DIRS_WRITABLE-}" ]; then
        die "pid/log directories are not writable; run as root, as RELAY_USER, or set RELAY_PID_FILE and RELAY_LOG_FILE"
    fi
    if relay_pids; then
        pid="$(first_pid)"
        [ "$(read_pidfile)" = "$pid" ] || write_pidfile "$pid"
        info "$PROG already running (pid $pid)"
        return 0
    fi
    require_binary
    rotate_log
    rm -f "$RELAY_PID_FILE"
    if as_root && [ -z "$RELAY_USER" ]; then
        warn "starting as root; set RELAY_USER in $RELAY_ENV_FILE to run unprivileged"
    fi
    info "starting $PROG ($RELAY_BIN, bind $(bind_address))"
    launcher=""
    command -v nohup >/dev/null 2>&1 && launcher="nohup"
    # shellcheck disable=SC2086
    ( cd / && exec $launcher "$RELAY_BIN" ) </dev/null >>"$RELAY_LOG_FILE" 2>&1 &
    pid=$!
    write_pidfile "$pid"
    if ! wait_healthy "$pid"; then
        rm -f "$RELAY_PID_FILE"
        if pid_alive "$pid"; then
            warn "$PROG (pid $pid) is running but did not become healthy within ${RELAY_START_TIMEOUT}s"
            hint "check $RELAY_LOG_FILE and $(health_url)"
            exit 1
        fi
        printf 'error: %s exited during start-up; last log lines from %s:\n' "$PROG" "$RELAY_LOG_FILE" >&2
        tail -n 20 "$RELAY_LOG_FILE" >&2
        exit 1
    fi
    info "$PROG started (pid $pid)"
    info "  health: $(health_url)"
    info "  log:    $RELAY_LOG_FILE"
}

wait_healthy() {
    pid="$1"
    url="$(health_url)"
    waited=0
    while :; do
        pid_alive "$pid" || return 1
        check_http "$url"; rc=$?
        [ "$rc" -eq 0 ] && return 0
        if [ "$rc" -eq 2 ] && [ "$waited" -ge 1 ]; then
            warn "health check skipped (install curl or wget to probe /health)"
            return 0
        fi
        [ "$waited" -ge "$RELAY_START_TIMEOUT" ] && return 1
        sleep 1
        waited=$((waited + 1))
    done
}

cmd_stop() {
    if ! relay_pids; then
        rm -f "$RELAY_PID_FILE"
        info "$PROG is not running"
        return 0
    fi
    for pid in $RELAY_PIDS; do
        info "stopping $PROG (pid $pid)"
        if ! kill -TERM "$pid" 2>/dev/null; then
            die "permission denied stopping pid $pid (run as root or the service user)"
        fi
    done
    waited=0
    while :; do
        alive=""
        for pid in $RELAY_PIDS; do pid_alive "$pid" && alive="$alive $pid"; done
        [ -n "$alive" ] || break
        if [ "$waited" -ge "$RELAY_STOP_TIMEOUT" ]; then
            warn "still running after ${RELAY_STOP_TIMEOUT}s, sending SIGKILL to$alive"
            # shellcheck disable=SC2086
            kill -KILL $alive 2>/dev/null
            sleep 1
            break
        fi
        sleep 1
        waited=$((waited + 1))
    done
    rm -f "$RELAY_PID_FILE"
    alive=""
    for pid in $RELAY_PIDS; do pid_alive "$pid" && alive="$alive $pid"; done
    [ -z "$alive" ] || die "could not stop pid$alive"
    info "$PROG stopped"
}

# `restart` stops with the current privileges (root can stop any instance) and
# only then drops to RELAY_USER for the start, see main().
cmd_restart() {
    cmd_stop
    drop_privileges start
    cmd_start
}

cmd_status() {
    if ! relay_pids; then
        info "$PROG is stopped"
        info "  binary: $RELAY_BIN"
        return 3
    fi
    count=0
    for p in $RELAY_PIDS; do count=$((count + 1)); done
    pid="$(first_pid)"
    set -- $(proc_details "$pid")
    info "$PROG is running (pid $pid${1:+, user $1}${2:+, up $2})"
    [ "$count" -le 1 ] || warn "multiple instances running:$RELAY_PIDS"
    info "  binary: $RELAY_BIN"
    info "  bind:   $(bind_address)"
    info "  log:    $RELAY_LOG_FILE"
    url="$(health_url)"
    check_http "$url"; rc=$?
    case "$rc" in
        0) info "  health: OK ($url)"; return 0 ;;
        1) warn "health check FAILED ($url)"; return 1 ;;
        2) info "  health: unknown (install curl or wget to probe $url)"; return 0 ;;
    esac
}

cmd_health() {
    if ! relay_pids; then
        info "$PROG is not running"
        return 1
    fi
    url="$(health_url)"
    check_http "$url"; rc=$?
    case "$rc" in
        0) info "healthy ($url)"; return 0 ;;
        1) info "unhealthy ($url)"; return 1 ;;
        2) info "unknown: no curl or wget available to probe $url"; return 0 ;;
    esac
}

cmd_logs() {
    [ -f "$RELAY_LOG_FILE" ] || die "log file does not exist: $RELAY_LOG_FILE"
    exec tail -n "$RELAY_LOG_LINES" -F "$RELAY_LOG_FILE"
}

# Foreground run (Docker, debugging). Inherits the environment loaded above.
cmd_run() {
    require_binary
    exec "$RELAY_BIN" "$@"
}

# Copy the binary, this script and the example config into their system locations.
cmd_install() {
    as_root || die "install must run as root (try: sudo $SCRIPT_PATH install)"
    with_systemd=0
    for arg in "$@"; do
        case "$arg" in
            --systemd) with_systemd=1 ;;
            *) die "unknown install option: $arg (only --systemd is supported)" ;;
        esac
    done
    [ -f "$RELAY_BIN" ] || die "binary not found: $RELAY_BIN (run install from the extracted release directory)"
    if [ -f "$SCRIPT_DIR/relay-server.env" ]; then env_src="$SCRIPT_DIR/relay-server.env"; else env_src=""; fi
    dst_bin="$DEFAULT_BIN_DIR/remodex-relay"
    dst_ctl="/usr/local/bin/remodex-relay-ctl"
    dst_env="$RELAY_ENV_FILE"

    install_file() {   # mode src dst
        if command -v install >/dev/null 2>&1; then
            install -m "$1" "$2" "$3"
        else
            cp -f "$2" "$3" && chmod "$1" "$3"
        fi
    }

    mkdir -p "$DEFAULT_BIN_DIR" /usr/local/bin "$(dirname -- "$dst_env")" "$(dirname -- "$DEFAULT_LOG_FILE")"
    if [ "$RELAY_BIN" != "$dst_bin" ]; then
        info "installing binary  -> $dst_bin"
        install_file 0755 "$RELAY_BIN" "$dst_bin"
    fi
    if [ "$SCRIPT_PATH" != "$dst_ctl" ]; then
        info "installing manager  -> $dst_ctl"
        install_file 0755 "$SCRIPT_PATH" "$dst_ctl"
    fi
    if [ ! -f "$dst_env" ]; then
        if [ -n "$env_src" ]; then
            info "installing config   -> $dst_env"
            install_file 0644 "$env_src" "$dst_env"
        else
            info "creating config     -> $dst_env"
            : >"$dst_env"
        fi
    else
        info "keeping config      $dst_env"
    fi

    if [ "$with_systemd" -eq 1 ]; then
        [ -d /run/systemd/system ] || die "systemd is not running on this host"
        unit_src="$SCRIPT_DIR/relay-server.service"
        [ -f "$unit_src" ] || die "unit template not found: $unit_src"
        if [ -n "$RELAY_USER" ]; then
            if ! id -u "$RELAY_USER" >/dev/null 2>&1; then
                info "creating user       $RELAY_USER"
                useradd --system --no-create-home --shell /usr/sbin/nologin "$RELAY_USER"
            fi
            sed -e "s|^User=.*|User=$RELAY_USER|" -e "s|^Group=.*|Group=$RELAY_USER|" "$unit_src" >"/etc/systemd/system/remodex-relay.service"
        else
            sed -e '/^User=/d' -e '/^Group=/d' "$unit_src" >"/etc/systemd/system/remodex-relay.service"
            warn "RELAY_USER is empty; the systemd service will run as root"
        fi
        chmod 0644 /etc/systemd/system/remodex-relay.service
        systemctl daemon-reload
        systemctl enable remodex-relay
        info "installed systemd unit /etc/systemd/system/remodex-relay.service (enabled, not started)"
    fi

    info ""
    info "installed. Next:"
    if [ "$with_systemd" -eq 1 ]; then
        info "  1. edit $dst_env"
        info "  2. systemctl start remodex-relay && journalctl -u remodex-relay -f"
    else
        info "  1. edit $dst_env"
        info "  2. remodex-relay-ctl start && remodex-relay-ctl status"
    fi
}

usage() {
    cat <<EOF
$PROG service manager

Usage: $(basename -- "$SCRIPT_PATH") <command> [options]

Commands:
  start            Start the relay in the background (waits for /health)
  stop             Stop every running instance (SIGTERM, then SIGKILL)
  restart          stop + start
  status           Show pid, uptime, bind address and health (exit 3 when stopped)
  health           Probe /health (exit 0 healthy, 1 unhealthy)
  logs             Follow the log file (tail -F)
  run              Run in the foreground (Docker / debugging); extra args are passed to the binary
  install [--systemd]
                   Copy binary, manager and config into place:
                   $DEFAULT_BIN_DIR/remodex-relay, /usr/local/bin/remodex-relay-ctl,
                   $RELAY_ENV_FILE. --systemd also installs and enables a systemd unit.

Settings (env file $RELAY_ENV_FILE, or the environment):
  RELAY_BIN=$DEFAULT_BIN_DIR/remodex-relay
  RELAY_USER=                 user to run as when started as root ("" = keep current)
  RELAY_PID_FILE=$DEFAULT_PID_FILE
  RELAY_LOG_FILE=$DEFAULT_LOG_FILE
  RELAY_HEALTH_URL=           derived from REMODEX_RELAY_BIND when empty
  RELAY_START_TIMEOUT=15  RELAY_STOP_TIMEOUT=20
  REMODEX_RELAY_BIND=0.0.0.0:8787     plus REMODEX_RELAY_GRACE_MS, REMODEX_RELAY_DETAILED_HEALTH,
  REMODEX_APNS_*                       read by the relay itself (see relay-server.env)
EOF
}

# --- main ------------------------------------------------------------------------
load_env_file
resolve_defaults

cmd="${1-}"
[ $# -gt 0 ] && shift

case "$cmd" in
    start|run) drop_privileges "$cmd" "$@" ;;
esac
case "$cmd" in
    install|help|-h|--help|"") ;;
    start|restart) prepare_dirs write ;;
    *) prepare_dirs ;;
esac

case "$cmd" in
    start)    cmd_start ;;
    stop)     cmd_stop ;;
    restart)  cmd_restart ;;
    status)   cmd_status ;;
    health)   cmd_health ;;
    logs)     cmd_logs ;;
    run)      cmd_run "$@" ;;
    install)  cmd_install "$@" ;;
    help|-h|--help) usage ;;
    ""|*)     usage >&2; exit 2 ;;
esac
