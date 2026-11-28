ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root
ARG TARGETARCH
ARG NODE_VERSION
ARG NODE_SHA256
ARG PNPM_VERSION=10.28.1
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ xz-utils && rm -rf /var/lib/apt/lists/*
RUN --mount=type=secret,id=build_ca \
    if test -r /run/secrets/build_ca; then export CURL_CA_BUNDLE=/run/secrets/build_ca NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
    test -n "$NODE_VERSION" && test "${#NODE_SHA256}" = 64 && case "$TARGETARCH" in amd64) arch=x64;; arm64) arch=arm64;; *) exit 1;; esac && curl -fsSL --retry 3 "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.xz" -o /tmp/node.tar.xz && echo "$NODE_SHA256  /tmp/node.tar.xz" | sha256sum -c - && tar xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 && rm /tmp/node.tar.xz && npm install -g "pnpm@${PNPM_VERSION}"
USER 1000:1000
