#!/usr/bin/env bash
set -euo pipefail

# Prepare a release: bump every published package to <version>, and the
# tutorial's (packages/template) dependencies on them, make the pages that
# copy the tutorial (README.md and the tutorial's) copy it at the tag, commit
# and tag.
# Nothing is pushed: push the commit and the tag yourself (the script
# prints the command), which triggers .github/workflows/release.yml. That
# workflow checks the tagged commit, builds the addon for every platform,
# and publishes the packages to npm.
#
# The published packages are the workspace's packages without `private`:
# the libraries (packages/*) and the addon's package per platform
# (packages/sessions/npm/*). They are always released together, with the
# same version.
#
# Usage:
#   ./.tools/prepare-release.sh 0.2.0
#   ./.tools/prepare-release.sh 0.3.0-rc.1

SELF_PATH=${BASH_SOURCE[0]:-"$(command -v -- "$0")"}
PROJECT_ROOT="$(cd "$(dirname "$SELF_PATH")/.." && pwd)"
cd "$PROJECT_ROOT"

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <version>" >&2
  exit 1
fi

VERSION="${1#v}"
TAG="v$VERSION"

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "Invalid version '$VERSION', expected e.g. 0.2.0 or 0.3.0-rc.1" >&2
  exit 1
fi

BRANCH="$(git branch --show-current)"
if [[ -z "$BRANCH" ]]; then
  echo "Not on a branch, checkout the branch to release from first" >&2
  exit 1
fi

if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "Working tree is not clean, commit or stash your changes first" >&2
  exit 1
fi

if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  echo "Tag $TAG already exists" >&2
  exit 1
fi

# The packages published: every package.json of the workspace without `private`.
PACKAGES=()
for pkg in packages/*/package.json packages/sessions/npm/*/package.json; do
  if [[ "$(jq -r '.private // false' "$pkg")" != true ]]; then
    PACKAGES+=("$pkg")
  fi
done
if [[ ${#PACKAGES[@]} -eq 0 ]]; then
  echo "No package to publish: every package.json is private" >&2
  exit 1
fi

for pkg in "${PACKAGES[@]}"; do
  jq --arg ver "$VERSION" '.version = $ver' "$pkg" >"$pkg.tmp" && mv "$pkg.tmp" "$pkg"
  echo "$(jq -r '.name' "$pkg") $VERSION ($pkg)"
done

# The tutorial, which a reader copies and installs with npm, depends on the two libraries by range: ^<version>, or
# the exact version for a pre-release (a caret on a pre-release would also take the line's later pre-releases).
# In the workspace the range links the tree's packages (linkWorkspacePackages), and the lockfile records it.
TEMPLATE=packages/template/package.json
RANGE="^$VERSION"
if [[ "$VERSION" == *-* ]]; then RANGE="$VERSION"; fi
jq --arg range "$RANGE" '.dependencies["@restatedev/sessions"] = $range | .dependencies["@restatedev/agents"] = $range' \
  "$TEMPLATE" >"$TEMPLATE.tmp" && mv "$TEMPLATE.tmp" "$TEMPLATE"
echo "the tutorial's @restatedev/sessions and @restatedev/agents: $RANGE ($TEMPLATE)"
pnpm install --lockfile-only --reporter=silent

# The pages that tell a reader to copy the tutorial take it at this release's tag, so that the copy and the packages
# npm installs for it are of one version, whatever main has become since.
COPY='restatedev/sdk-sessions/packages/template'
for doc in README.md packages/template/README.md; do
  sed -E "s|($COPY)(#v[0-9A-Za-z.-]+)?( wallet)|\\1#$TAG\\3|" "$doc" >"$doc.tmp" && mv "$doc.tmp" "$doc"
  if ! grep -q "$COPY#$TAG wallet" "$doc"; then
    echo "$doc has no command that copies the tutorial ($COPY … wallet)" >&2
    exit 1
  fi
done
echo "the tutorial is copied at $TAG (README.md, packages/template/README.md)"

# Their formatting, as `pnpm lint` checks it.
pnpm exec oxfmt "${PACKAGES[@]}" "$TEMPLATE" >/dev/null

# The packages at the version already (the first release, say): the tag goes
# on HEAD, without a commit.
if git diff --quiet; then
  echo "Every package is at $VERSION already: tagging HEAD"
  CREATED="tag $TAG"
else
  git commit -aqm "Release $TAG"
  CREATED="commit and tag $TAG"
fi
git tag -a "$TAG" -m "Release $TAG"

if UPSTREAM="$(git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null)"; then
  REMOTE="${UPSTREAM%%/*}"
  BRANCH="${UPSTREAM#*/}"
else
  REMOTE="origin"
fi

echo
echo "Created $CREATED. To release, push:"
echo
echo "  git push --atomic $REMOTE HEAD:$BRANCH $TAG"
