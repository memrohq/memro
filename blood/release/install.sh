#!/bin/sh
# Copyright 2027 Memro (https://memro.co)
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Keep the portable installer in sync with cli/src/blood-release.json.
set -eu
umask 077

install_memro_blood() {
  tag=memro-blood-v0.1.0
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64|Linux-amd64) asset=memro-blood-linux-x64
      expected=c1e75955011c2ad0ec94f38c4b436e9668ad4cb1208762f9f8bb6ee1a810becd ;;
    Linux-aarch64|Linux-arm64) asset=memro-blood-linux-arm64
      expected=233d54394b1543681a97090a708c1cef132ae318e92963b9a3b7408fdcd700a8 ;;
    Darwin-arm64) asset=memro-blood-darwin-arm64
      expected=14f7aa6d635d91f5b2c334e80ef6c943377cf54b3bde23c216a2f9269298eab8 ;;
    *) echo "No reviewed Blood build for this platform. Use the Node CLI." >&2; exit 1 ;;
  esac

  root=${MEMRO_HOME:-${HOME:?Set HOME or MEMRO_HOME}}
  case "$root" in /*) ;; *) echo "Use an absolute home path." >&2; exit 1 ;; esac
  dir=$root/.memro/bin
  dest=$dir/memro-blood
  if [ -L "$root/.memro" ] || [ -L "$dir" ] || [ -L "$dest" ]; then
    echo "Refusing a linked profile, bin directory or executable." >&2; exit 1
  fi
  mkdir -p "$dir"
  if [ -e "$dest" ]; then
    if [ ! -f "$dest" ] || [ ! -x "$dest" ] || ! verify_memro_blood "$dest"; then
      echo "Existing $dest does not match the reviewed executable. Move it aside before retrying." >&2
      exit 1
    fi
  else
    tmp=$(mktemp "$dir/.memro-blood.XXXXXXXX")
    trap 'rm -f "$tmp"' EXIT
    trap 'exit 1' HUP INT TERM
    curl -fsSL --proto '=https' --proto-redir '=https' --max-time 90 --max-filesize 33554432 \
      "https://github.com/memrohq/memro/releases/download/$tag/$asset" -o "$tmp"
    if ! verify_memro_blood "$tmp"; then
      echo "Blood checksum mismatch. Nothing installed." >&2; exit 1
    fi
    chmod 700 "$tmp"
    if [ "$("$tmp" --version)" != "memro-blood 1" ]; then
      echo "Cannot run the verified binary. Linux builds require glibc." >&2; exit 1
    fi
    ln "$tmp" "$dest"
  fi
  printf 'Verified %s at %s\n' "$tag" "$dest"
  echo 'No engine was started or switched. For an existing offline Node profile, run npx memro-cli@latest local on --fast while agents are idle.'
}

verify_memro_blood() {
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum < "$1") || return 1
  else
    actual=$(shasum -a 256 < "$1") || return 1
  fi
  [ "${actual%% *}" = "$expected" ]
}

# Invoke only after the complete script has arrived, including when piped to sh.
install_memro_blood
