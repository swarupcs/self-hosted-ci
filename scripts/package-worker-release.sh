#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
output=$(realpath -m -- "${1:?Supply an output directory outside the checkout}")
case "$output/" in "$PWD/"*) echo 'Use an output directory outside the checkout' >&2; exit 2 ;; esac
[[ -z $(git status --porcelain) ]] || { echo 'Use a clean release checkout' >&2; exit 2; }

commit=$(git rev-parse HEAD)
architecture=$(node -p '({x64:"amd64",arm64:"arm64"})[process.arch] || ""')
[[ -n "$architecture" && $(node -p 'process.platform') == linux ]] || {
  echo 'Use a native Linux amd64 or arm64 builder' >&2; exit 2;
}
node -e 'if (process.versions.node.split(".")[0] !== "24" || !process.report.getReport().header.glibcVersionRuntime) process.exit(1)'
[[ $(pnpm --version) == 10.28.1 ]] || { echo 'Use pnpm 10.28.1' >&2; exit 2; }
mkdir -p -- "$output"
stage=$(mktemp -d)
pending=$(mktemp "$output/.worker-release.XXXXXXXX")
trap 'rm -rf -- "$stage"; rm -f -- "$pending"' EXIT

mkdir "$stage/source" "$stage/worker"
git archive "$commit" | tar -xf - -C "$stage/source"
(
  cd "$stage/source"
  pnpm install --frozen-lockfile
  pnpm lint
  pnpm typecheck
  pnpm test
  if [[ -n ${TEST_DATABASE_URL:-} ]]; then pnpm test:postgres; fi
  pnpm build:engine
  pnpm build:packages
  pnpm --filter @self-hosted-ci/agent build

  for manifest in package.json apps/*/package.json packages/*/package.json; do
    install -D -m 0644 "$manifest" "$stage/worker/$manifest"
  done
  cp pnpm-lock.yaml pnpm-workspace.yaml "$stage/worker/"
  cp -a dist scripts systemd config "$stage/worker/"
  cp -a apps/agent/dist apps/agent/broker.mjs "$stage/worker/apps/agent/"
  cp -a packages/shared/dist "$stage/worker/packages/shared/"
)

(
  cd "$stage/worker"
  pnpm --filter @self-hosted-ci/agent... install --prod --frozen-lockfile
  node --input-type=module <<'JS'
import Database from "better-sqlite3";
const db = new Database(":memory:");
if (db.prepare("SELECT 1 AS ok").get().ok !== 1) process.exit(1);
db.close();
JS
  node apps/agent/dist/index.js --help >/dev/null
  node --check apps/agent/broker.mjs
  node dist/cli.js --help >/dev/null
  node --input-type=module - "$commit" "$architecture" > worker-build.json <<'JS'
const [commit, architecture] = process.argv.slice(2);
console.log(JSON.stringify({
  commit,
  architecture,
  nodeMajor: Number(process.versions.node.split(".")[0]),
  nodeAbi: Number(process.versions.modules),
  glibc: process.report.getReport().header.glibcVersionRuntime
}));
JS
  tar --hard-dereference --sort=name --owner=0 --group=0 --numeric-owner -czf "$pending"     --exclude=node_modules/.pnpm-workspace-state-v1.json     --exclude=node_modules/.modules.yaml .
)
[[ $(stat -c %s "$pending") -le $((100 * 1024 * 1024)) ]] || {
  echo 'Worker package exceeds the agent download limit' >&2; exit 1;
}
artifact="$output/self-hosted-ci-worker-$commit-linux-$architecture.tar.gz"
# Link publishes the complete archive atomically and refuses to replace an existing artifact.
ln -- "$pending" "$artifact"
printf '%s\n' "$artifact"
