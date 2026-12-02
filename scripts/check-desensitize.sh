#!/usr/bin/env bash
# Desensitisation gate (working rules §10.3).
#
# Run before any publication. Exits non-zero when a tracked file contains private
# infrastructure, a personal home directory, a personal email address or credential-shaped
# material. The check uses documentation ranges (192.0.2.0/24, 198.51.100.0/24,
# 203.0.113.0/24) and example.com/example.invalid placeholders in fixtures.
#
# Project-specific hostnames (a LAN machine name, an internal domain, a private nickname)
# must NOT be hard-coded here: put one regular expression per line in the untracked file
# `scripts/.private-hosts`. This keeps the gate useful without publishing the names it
# protects.
set -euo pipefail
cd "$(dirname "$0")/.."

status=0

report() {
  local label=$1
  local hits=$2
  if [[ -n "$hits" ]]; then
    echo "FAIL [$label]" >&2
    echo "$hits" >&2
    status=1
  fi
}

scan() {
  local label=$1
  local pattern=$2
  local hits
  # The gate's own patterns are not content; exclude it so a pattern cannot flag itself.
  hits=$(git grep -n -I -E -e "$pattern" -- . ':!pnpm-lock.yaml' ':!scripts/check-desensitize.sh' 2>/dev/null || true)
  report "$label" "$hits"
}

# RFC1918 addresses other than loopback; tests must use documentation ranges.
scan 'private IPv4 range' \
  '(^|[^0-9])(10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3}|192\.168\.[0-9]{1,3}\.[0-9]{1,3})([^0-9]|$)'

# Personal home directories (generic /root and /srv paths are deployment examples, not people).
scan 'personal home directory' '/home/[A-Za-z0-9._-]+/'
scan 'personal home directory' '/Users/[A-Za-z0-9._-]+/'
scan 'windows user path' '[A-Za-z]:\\\\Users\\\\'

# Personal email providers.
scan 'personal email address' \
  '[A-Za-z0-9._%+-]+@(gmail|googlemail|qq|163|126|outlook|hotmail|yahoo)\.[A-Za-z]{2,}'

# Credential-shaped material.
scan 'private key' 'BEGIN [A-Z ]*PRIVATE KEY'
scan 'AWS access key' 'AKIA[0-9A-Z]{16}'
scan 'GitHub token' 'ghp_[A-Za-z0-9]{20,}'
scan 'API secret' 'sk-[A-Za-z0-9]{20,}'

# Internal specification filename/attachment naming, if it must not be public.
scan 'internal spec filename' 'AI_World_OS_'

# Project-specific names live outside git, so the gate can protect them without printing them.
if [[ -f scripts/.private-hosts ]]; then
  while IFS= read -r pattern; do
    [[ -z "$pattern" || "$pattern" == \#* ]] && continue
    scan "private host pattern" "$pattern"
  done < scripts/.private-hosts
fi

if [[ "$status" -ne 0 ]]; then
  echo "desensitisation gate FAILED" >&2
  exit 1
fi

echo "desensitisation gate passed ($(git ls-files | wc -l | tr -d ' ') tracked files)"