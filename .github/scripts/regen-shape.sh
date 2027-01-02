#!/usr/bin/env bash
# Contract checks for a fern-api[bot] regeneration PR, run by ci.yml's
# regen-shape job. Tested by test-regen-shape.sh, which CI runs on every PR.
#
# Usage: regen-shape.sh paths|package-json <base-sha>
# Compares <base-sha> (the merge base with main) against HEAD.
set -euo pipefail

# Fern Replay rewrites its ledger on every regeneration despite the
# .fernignore entry. Nothing in build or publish reads it.
replay_ledger=.fern/replay.lock

# Build and publish inputs held for a human on top of .fernignore. Some are
# generator-written (scripts/, pnpm-workspace.yaml), so a generator bump that
# changes them lands by hand in a reviewed PR.
build_inputs=(.fernignore .github/ scripts/ pnpm-lock.yaml pnpm-workspace.yaml .npmrc .pnpmfile.cjs)

# package.json fields a regeneration may move: the version, the spec-version
# description and the generated subpath exports. Everything else (scripts and
# npm lifecycle hooks, files, dependencies, entry points) feeds build and
# publish.
drop_generated_fields='del(.version, .description, .exports)'

# Matched like Fern's protection matcher: an exact path or a directory prefix.
# An entry with glob characters is also matched as a glob.
is_protected() {  # $1 = changed path, $2 = protected entry
  local f="$1" p="${2#/}"
  p="${p%/}"
  if [[ "$f" == "$p" || "$f" == "$p"/* ]]; then return 0; fi
  if [[ "$p" == *[*?[]* ]]; then
    # shellcheck disable=SC2053
    [[ "$f" == $p || "$f" == $p/* ]] && return 0
  fi
  return 1
}

check_paths() {
  local base="$1" fernignore f p fail=0
  local -a changed protected
  # --no-renames so a rename reports its source path too.
  mapfile -t changed < <(git diff --name-only --no-renames "$base" HEAD)
  echo "Changed files (${#changed[@]}):"
  printf '  %s\n' "${changed[@]}"

  # Read from the base so the PR cannot narrow it. Assigned first so a
  # failed read trips errexit instead of leaving only build_inputs.
  fernignore="$(git show "$base:.fernignore")"
  mapfile -t protected < <(
    sed -e 's/[[:space:]]*$//' -e '/^[[:space:]]*#/d' -e '/^!/d' -e '/^[[:space:]]*$/d' <<<"$fernignore"
  )
  protected+=("${build_inputs[@]}")

  for f in "${changed[@]}"; do
    if [[ "$f" == "$replay_ledger" ]]; then continue; fi
    for p in "${protected[@]}"; do
      if is_protected "$f" "$p"; then
        echo "FAIL: regeneration must not touch hand-owned path $f (protected by '$p')"
        fail=1
        break
      fi
    done
  done
  if [[ "$fail" -ne 0 ]]; then
    echo "If the generator changed one of these on purpose, land that change on main in a reviewed PR; the next regeneration then passes."
    return 1
  fi
  echo "OK: no hand-owned path changed."
}

check_package_json() {
  local base="$1" base_rest head_rest
  if ! base_rest="$(git show "$base:package.json" | jq -S "$drop_generated_fields")" \
    || ! head_rest="$(git show HEAD:package.json | jq -S "$drop_generated_fields")"; then
    echo "FAIL: could not parse package.json at the base or the head"
    return 1
  fi
  if [[ "$base_rest" != "$head_rest" ]]; then
    echo "FAIL: regeneration changed package.json outside version/description/exports:"
    diff <(printf '%s\n' "$base_rest") <(printf '%s\n' "$head_rest") || true
    echo "If fern-config's packageJson setting changed this on purpose (e.g. packageManager or name), land the same package.json change on main in a reviewed PR; the next regeneration then passes."
    return 1
  fi
  echo "OK: package.json changed only in version/description/exports."
}

case "${1:-}" in
  paths) check_paths "${2:?base sha required}" ;;
  package-json) check_package_json "${2:?base sha required}" ;;
  *) echo "usage: $0 paths|package-json <base-sha>" >&2; exit 2 ;;
esac
