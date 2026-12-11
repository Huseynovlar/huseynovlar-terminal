#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ "$#" != 2 || ( "$1" != "--verify" && "$1" != "--apply" ) ]]; then
  printf 'Usage: %s --verify|--apply EXISTING_TERMINAL_REPOSITORY\n' "$0" >&2
  exit 2
fi
action="$1"
package_dir="$(cd -- "$(dirname -- "$0")" && pwd -P)"
repository="$(git -C "$2" rev-parse --show-toplevel)"
patch="$package_dir/huseynovlar-native-account-gateway.patch"

(
  cd "$package_dir"
  if command -v sha256sum >/dev/null; then
    sha256sum --quiet --check SHA256SUMS
  else
    shasum -a 256 --check SHA256SUMS
  fi
)

read -r base expected_tree < "$package_dir/REVISION"
if [[ ! "$base" =~ ^[0-9a-f]{40}$ || ! "$expected_tree" =~ ^[0-9a-f]{40}$ ||
      "$(git -C "$repository" branch --show-current)" != main ||
      "$(git -C "$repository" rev-parse HEAD)" != "$base" ]]; then
  printf 'Use the existing main branch at the exact base revision recorded in REVISION.\n' >&2
  exit 1
fi

scratch="$(mktemp -d "${TMPDIR:-/tmp}/native-account-index.XXXXXXXX")"
trap 'rm -rf "$scratch"' EXIT
git_index() {
  GIT_INDEX_FILE="$scratch/index" git -C "$repository" "$@"
}
git_index read-tree "$base"
git_index apply --cached --whitespace=error-all -- "$patch"
if [[ "$(git_index write-tree)" != "$expected_tree" ]]; then
  printf 'Patched source tree differs from the package.\n' >&2
  exit 1
fi
printf 'Verified base %s and source tree %s\n' "$base" "$expected_tree"

if [[ "$action" == "--apply" ]]; then
  if [[ -n "$(GIT_OPTIONAL_LOCKS=0 git -C "$repository" status --porcelain=v1 --untracked-files=all)" ]]; then
    printf 'The existing working tree or index has local changes. Patch application requires a clean tree.\n' >&2
    exit 1
  fi
  git -C "$repository" apply --check --whitespace=error-all -- "$patch"
  git -C "$repository" apply --whitespace=error-all -- "$patch"
  git_index add --all -- .
  if [[ "$(git_index write-tree)" != "$expected_tree" ]]; then
    printf 'Applied files differ from the verified tree. Preserve the changes for review.\n' >&2
    exit 1
  fi
  printf 'Applied the package to the existing main working tree at %s\n' "$repository"
fi
