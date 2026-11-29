export function guardedWorkflow(flag: string) {
  return `
on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:
jobs:
  check:
    if: github.event_name == 'pull_request' || (github.event_name == 'push' && vars.${flag} != 'true')
    runs-on: ubuntu-latest
  native:
    if: github.ref == 'refs/heads/main' && (github.event_name == 'workflow_dispatch' || (github.event_name == 'push' && vars.${flag} == 'true'))
    runs-on: [self-hosted, linux, personal-ci, monorepo]
`;
}
