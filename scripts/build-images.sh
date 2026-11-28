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
docker buildx build --builder default "${trust[@]}" --load --platform "$platform" --build-arg RUNNER_VERSION --build-arg RUNNER_SHA256 -t "$prefix/base:build" runner-images/base
docker buildx build --builder default "${trust[@]}" --load --platform "$platform" --build-arg BASE_IMAGE="$prefix/base:build" --build-arg NODE_VERSION --build-arg NODE_SHA256 -t "$prefix/node:build" runner-images/node
for profile in playwright monorepo; do
 docker buildx build --builder default "${trust[@]}" --load --platform "$platform" --build-arg NODE_IMAGE="$prefix/node:build" --build-arg PLAYWRIGHT_VERSION -t "$prefix/$profile:build" "runner-images/$profile"
done
# Exercise the actual architecture and packaged tools before publishing images.
smoke() {
 docker run --rm --network none --read-only --entrypoint /bin/bash "$prefix/$1:build" -euc "$2"
}
# Expressions inside single quotes run in the native container.
# shellcheck disable=SC2016
smoke base 'test "$(id -u):$(id -g)" = "1000:1000"; cd /opt/runner; ./bin/Runner.Listener --version'
smoke node 'node --version; pnpm --version'
# shellcheck disable=SC2016
smoke playwright 'browser=$(find "$PLAYWRIGHT_BROWSERS_PATH" -name chrome -type f -print -quit); test -n "$browser"; "$browser" --version'
smoke monorepo 'node --version; pnpm --version'
echo 'Push reviewed images to your registry, record immutable digests, then pull them into the ci-runtime rootless daemon.'
