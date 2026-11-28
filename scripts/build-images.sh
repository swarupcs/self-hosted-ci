#!/bin/bash
set -euo pipefail
: "${RUNNER_VERSION:?Pin a runner release}"
: "${RUNNER_SHA256:?Pin its native architecture checksum}"
: "${NODE_VERSION:?Pin a Node.js 24 release}"
: "${NODE_SHA256:?Pin its native architecture checksum}"
: "${PLAYWRIGHT_VERSION:?Pin the project Playwright version}"
case "$(uname -m)" in x86_64) platform=linux/amd64;; aarch64) platform=linux/arm64;; *) exit 1;; esac
prefix=${IMAGE_PREFIX:-personal-ci}
trust=()
if [[ -n "${BUILD_CA_BUNDLE:-}" ]]; then
  trust=(--secret "id=build_ca,src=$BUILD_CA_BUNDLE")
fi

build() {
  local profile=$1
  shift
  docker buildx build --builder default "${trust[@]}" --load --platform "$platform" "$@" -t "$prefix/$profile:build" "runner-images/$profile"
}
smoke() {
  docker run --rm --network none --read-only --tmpfs /runner:rw,exec,nosuid,nodev,uid=1000,gid=1000,size=2g --entrypoint /bin/bash "$prefix/$1:build" -euc "$2"
}
build base --build-arg RUNNER_VERSION --build-arg RUNNER_SHA256
# Runner.Listener writes diagnostics adjacent to the installation, like a live runner.
# shellcheck disable=SC2016
smoke base 'test "$(id -u):$(id -g)" = "1000:1000"; cp -a /opt/runner/. /runner/; ./bin/Runner.Listener --version'
build node --build-arg BASE_IMAGE="$prefix/base:build" --build-arg NODE_VERSION --build-arg NODE_SHA256
smoke node 'node --version; pnpm --version'
build playwright --build-arg NODE_IMAGE="$prefix/node:build" --build-arg PLAYWRIGHT_VERSION
# shellcheck disable=SC2016
smoke playwright 'browser=$(find "$PLAYWRIGHT_BROWSERS_PATH" -name chrome -type f -print -quit); test -n "$browser"; "$browser" --version'
build monorepo --build-arg NODE_IMAGE="$prefix/node:build"
smoke monorepo 'node --version; pnpm --version'
echo 'Push reviewed images to your registry, record immutable digests, then pull them into the ci-runtime rootless daemon.'
