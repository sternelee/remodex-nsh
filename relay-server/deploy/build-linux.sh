#!/bin/sh
# Cross-compile remodex-relay for Linux x86_64 and package it for upload.
#
#   deploy/build-linux.sh                                    # glibc build, runs on glibc >= 2.17
#   TARGET=x86_64-unknown-linux-musl deploy/build-linux.sh  # fully static build (Alpine, any glibc)
#   TOOLCHAIN=1.97.1 deploy/build-linux.sh                   # pin the rustup toolchain
#
# Needs rustup, zig and cargo-zigbuild (brew install zig cargo-zigbuild, or
# pip install cargo-zigbuild). Works from macOS, Linux or Windows(WSL).
#
# Output: dist/remodex-relay-<version>-<target>.tar.gz containing
#   remodex-relay  relay-server.sh  relay-server.env  relay-server.service  README.md  SHA256SUMS
set -eu

here="$(cd "$(dirname -- "$0")" && pwd)"
crate_dir="$(cd "$here/.." && pwd)"
TARGET="${TARGET:-x86_64-unknown-linux-gnu.2.17}"
DIST_DIR="${DIST_DIR:-$crate_dir/dist}"
TOOLCHAIN="${TOOLCHAIN:-}"
case "$TARGET" in
    x86_64-unknown-linux-gnu*) ;;
    x86_64-unknown-linux-musl) ;;
    *) echo "unsupported TARGET: $TARGET (expected x86_64-unknown-linux-gnu[.<glibc>] or x86_64-unknown-linux-musl)" >&2; exit 2 ;;
esac
rust_target="${TARGET%%.*}"          # rustup name without the glibc version suffix
cargo_args=""
[ -n "$TOOLCHAIN" ] && cargo_args="+$TOOLCHAIN"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

command -v rustup >/dev/null 2>&1 || die "rustup is required (https://rustup.rs)"
command -v zig >/dev/null 2>&1 || die "zig is required (brew install zig, or https://ziglang.org/download)"
command -v cargo-zigbuild >/dev/null 2>&1 || die "cargo-zigbuild is required (brew install cargo-zigbuild or pip install cargo-zigbuild)"

version="$(sed -n 's/^version = "\(.*\)"$/\1/p' "$crate_dir/Cargo.toml" | head -n 1)"
[ -n "$version" ] || die "cannot read the package version from $crate_dir/Cargo.toml"
case "$TARGET" in
    *-musl) label="linux-x86_64-musl" ;;
    *-gnu) label="linux-x86_64-gnu" ;;
    *-gnu.*) label="linux-x86_64-glibc-${TARGET##*-gnu.}" ;;
esac
name="remodex-relay-$version-$label"
# cargo-zigbuild writes to target/<rust target>/release (without the glibc suffix).
binary="$crate_dir/target/$rust_target/release/remodex-relay"

# Make sure the standard library for the target is available for the toolchain
# we are going to use (rustup refuses to re-add a target whose files are already
# on disk, so a failure here is fine as long as the library exists).
libdir="$(rustc $cargo_args --print target-libdir --target "$rust_target" 2>/dev/null)" \
    || die "target $rust_target is not available for the selected toolchain"
if ! ls "$libdir"/libstd-*.rlib >/dev/null 2>&1 && ! ls "$libdir"/libstd-*.so >/dev/null 2>&1; then
    rustup target add ${TOOLCHAIN:+"--toolchain" "$TOOLCHAIN"} "$rust_target" || true
    ls "$libdir"/libstd-*.rlib "$libdir"/libstd-*.so >/dev/null 2>&1 \
        || die "could not install rust-std for $rust_target (try: rustup target add $rust_target)"
fi

say "building $name with $(rustc $cargo_args --version) / $(zig version)"
cd "$crate_dir"
# shellcheck disable=SC2086
cargo $cargo_args zigbuild --release --target "$TARGET" \
    --config 'profile.release.strip="symbols"' \
    --config 'profile.release.lto="fat"' \
    --config 'profile.release.codegen-units=1' \
    || die "build failed (E0514 'found crate core compiled by an incompatible version of rustc' means the target's rust-std does not match rustc: pass TOOLCHAIN=<version>, e.g. TOOLCHAIN=1.97.1)"
[ -x "$binary" ] || die "build did not produce $binary"

if command -v file >/dev/null 2>&1; then
    file "$binary" | grep -q 'ELF 64-bit.*x86-64' || die "unexpected binary format: $(file "$binary")"
    say "built: $(file "$binary" | cut -d: -f2 | sed 's/^ *//')"
fi
if command -v strings >/dev/null 2>&1; then
    glibc="$(strings -n 8 "$binary" | grep -oE 'GLIBC_[0-9.]+' | sort -t. -k2,2n -u | tail -n 1)"
    [ -z "$glibc" ] || say "requires glibc >= ${glibc#GLIBC_}"
fi

# --- package -------------------------------------------------------------------
stage="$DIST_DIR/$name"
rm -rf "$stage"
mkdir -p "$stage"
cp "$binary" "$stage/remodex-relay"
chmod 0755 "$stage/remodex-relay"
cp "$here/relay-server.sh" "$here/relay-server.env" "$here/relay-server.service" "$here/README.md" "$stage/"
chmod 0755 "$stage/relay-server.sh"
if command -v sha256sum >/dev/null 2>&1; then
    (cd "$stage" && sha256sum remodex-relay >SHA256SUMS)
else
    (cd "$stage" && shasum -a 256 remodex-relay >SHA256SUMS)
fi
tar -czf "$DIST_DIR/$name.tar.gz" -C "$DIST_DIR" "$name"
rm -rf "$stage"

archive="$DIST_DIR/$name.tar.gz"
if command -v sha256sum >/dev/null 2>&1; then
    archive_sha="$(sha256sum "$archive" | cut -d' ' -f1)"
else
    archive_sha="$(shasum -a 256 "$archive" | cut -d' ' -f1)"
fi
say ""
say "package: $archive ($(du -h "$archive" | cut -f1))"
say "binary:  $binary ($(du -h "$binary" | cut -f1))"
say "sha256:  $archive_sha"
say ""
say "next steps:"
say "  scp $archive user@server:/tmp/"
say "  ssh user@server"
say "  tar xzf /tmp/$name.tar.gz -C /opt && cd /opt/$name"
say "  sudo ./relay-server.sh install          # or: sudo ./relay-server.sh start  (run in place)"
say "  sudo remodex-relay-ctl start && sudo remodex-relay-ctl status"
