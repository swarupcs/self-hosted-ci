#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
shopt -s nullglob
files=(scripts/*.sh runner-images/*/*.sh .husky/pre-commit)
for file in "${files[@]}"; do
  bash -n "$file"
done
shellcheck -s bash "${files[@]}"
