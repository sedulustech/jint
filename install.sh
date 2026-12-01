#!/usr/bin/env bash
# Install the jint beta binary.
#
#   curl -fsSL https://raw.githubusercontent.com/sedulustech/jint/main/install.sh | bash
#
# jint is in beta, and the beta channel is the only one. The site keeps one build, in
# download/beta-<sha6>/, and download/beta/COMMIT names its commit. The script reads that pointer,
# downloads the build it names, verifies the sha256 against checksums.txt, and installs the binary
# into ~/.local/bin. The script carries no version.
#
# RELEASE_BASE is the test hook (defaults to https://jint.sh/dl): point it at a local file:// or
# http directory that holds download/beta/COMMIT and download/beta-<sha6>/ to stand in for the site.

set -euo pipefail

usage() {
  cat <<EOF
jint installer

Usage:
  curl -fsSL https://raw.githubusercontent.com/sedulustech/jint/main/install.sh | bash

Installs the current jint beta build from https://jint.sh/dl into ~/.local/bin.
EOF
}

# curl or wget - slim containers sometimes ship only wget
download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -q "$1" -O "$2"
  else
    echo "jint install: needs curl or wget" >&2
    return 1
  fi
}

# The build this machine runs, from uname: sets os and arch, or refuses and names what it found.
target() {
  local machine
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  machine="$(uname -m)"
  case "$machine" in
    x86_64|amd64) arch=x64 ;;
    arm64|aarch64) arch=arm64 ;;
    *) echo "jint install: unsupported architecture: ${machine}" >&2; return 1 ;;
  esac
  case "$os" in
    linux|darwin) ;;
    *) echo "jint install: unsupported os: ${os}" >&2; return 1 ;;
  esac
  # Apple Silicon under Rosetta: a translated shell reports x86_64; the native
  # arm64 build is the right install for that machine
  if [ "$os" = darwin ] && [ "$arch" = x64 ]; then
    local translated=""
    translated="$(sysctl -n sysctl.proc_translated 2>/dev/null || true)"
    if [ "$translated" = 1 ]; then arch=arm64; fi
  fi
}

# Refuses a libc the published builds cannot run under, naming the one it found. Strict: every
# path yields a verdict - a broken or missing ldd refuses the install rather than assuming glibc.
require_glibc() {
  if [ "$os" != linux ]; then return 0; fi
  if [ -f /etc/alpine-release ]; then
    echo "jint install: musl libc (alpine) is not supported yet - no musl build is published" >&2
    return 1
  fi
  if ! command -v ldd >/dev/null 2>&1; then
    echo "jint install: cannot determine the libc: ldd is missing - refusing to guess; report this at https://github.com/sedulustech/jint/issues" >&2
    return 1
  fi
  local ldd_out ldd_status=0
  ldd_out="$(ldd --version 2>&1)" || ldd_status=$?
  case "$ldd_out" in
    *musl*|*MUSL*)
      echo "jint install: musl libc (alpine) is not supported yet - no musl build is published" >&2
      return 1 ;;
    *glibc*|*GLIBC*|*Glibc*|*"GNU libc"*) return 0 ;;
  esac
  echo "jint install: cannot determine the libc: ldd exited ${ldd_status} with output it does not recognise - refusing to guess; report this at https://github.com/sedulustech/jint/issues" >&2
  return 1
}

# Downloads the build the site's pointer names into "$tmp" and verifies it: sets base.
fetch_build() {
  local site="$1" commit="" read_status=0 check
  # one pointer read picks the build; every file then comes from that build's own directory
  download "${site}/download/beta/COMMIT" "${tmp}/COMMIT"
  read -r commit < "${tmp}/COMMIT" || read_status=$?
  commit="${commit:0:6}"
  if [ "${#commit}" -ne 6 ]; then
    echo "jint install: the beta pointer is unreadable: read exited ${read_status}" >&2
    return 1
  fi
  base="${site}/download/beta-${commit}"
  echo "downloading ${base}/${tarball}"
  download "${base}/${tarball}" "${tmp}/${tarball}"
  download "${base}/checksums.txt" "${tmp}/checksums.txt"
  # sha256sum (GNU) or shasum (macOS); pick the checker BEFORE piping - a failed
  # check consumes stdin, so an || fallback would always see an empty stream.
  # Only the downloaded tarball's line, since checksums.txt covers every platform asset.
  if command -v sha256sum >/dev/null 2>&1; then check="sha256sum -c -"; else check="shasum -a 256 -c -"; fi
  local check_out check_status=0
  if check_out="$( cd "$tmp" && grep "  ${tarball}$" checksums.txt | $check 2>&1 )"; then
    :
  else
    check_status=$?
    echo "jint install: ${tarball} failed its checksum (exit ${check_status}): ${check_out:-the check printed nothing}" >&2
    return 1
  fi
}

# Unpacks the verified tarball into ~/.local/bin and reports the binary's own version.
install_binary() {
  local bin_dir="${HOME}/.local/bin"
  tar -xzf "${tmp}/${tarball}" -C "$tmp"
  mkdir -p "$bin_dir"
  mv "${tmp}/jint" "${bin_dir}/jint"
  chmod +x "${bin_dir}/jint"
  echo "installed jint to ${bin_dir}/jint"
  case ":${PATH}:" in
    *":${bin_dir}":*) ;;
    *) echo "note: ${bin_dir} is not on your PATH - add 'export PATH=\"${bin_dir}:\$PATH\"' to your shell profile" ;;
  esac
  "${bin_dir}/jint" --version
}

main() {
  case "${1:-}" in
    -h|--help) usage; return 0 ;;
  esac

  local site="${RELEASE_BASE:-https://jint.sh/dl}"
  # tmp is deliberately NOT global-local: the EXIT trap (below) still needs it after main returns
  os="" arch="" base="" tarball="" tmp=""
  target || return 1
  require_glibc || return 1
  tarball="jint-${os}-${arch}.tar.gz"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  fetch_build "$site" || return 1
  install_binary
}

main "$@"
