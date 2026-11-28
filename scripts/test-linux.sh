#!/bin/bash
# Run in a disposable Node 24 Linux container with the checkout mounted at /source.
set -euo pipefail
work=$(mktemp -d)
cp -a /source/src /source/tests /source/config /source/package.json /source/pnpm-lock.yaml /source/tsconfig.json "$work/"
cd "$work"
npm install -g pnpm@10.28.1
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
node dist/cli.js --config config/config.example.yaml validate
