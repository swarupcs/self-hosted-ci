FROM ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b
ARG TARGETARCH
ARG RUNNER_VERSION
ARG RUNNER_SHA256
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git unzip jq libicu74 libssl3t64 libkrb5-3 zlib1g liblttng-ust1t64 && rm -rf /var/lib/apt/lists/*
RUN --mount=type=secret,id=build_ca \
    if test -r /run/secrets/build_ca; then export CURL_CA_BUNDLE=/run/secrets/build_ca NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
    test -n "$RUNNER_VERSION" && test "${#RUNNER_SHA256}" = 64 && case "$TARGETARCH" in amd64) arch=x64;; arm64) arch=arm64;; *) exit 1;; esac && mkdir /opt/runner && curl -fsSL --retry 3 "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-${arch}-${RUNNER_VERSION}.tar.gz" -o /tmp/runner.tgz && echo "$RUNNER_SHA256  /tmp/runner.tgz" | sha256sum -c - && tar xzf /tmp/runner.tgz -C /opt/runner && rm /tmp/runner.tgz
RUN userdel -r ubuntu 2>/dev/null || true
RUN groupadd -g 1000 runner && useradd -m -u 1000 -g 1000 runner && mkdir /runner && chown 1000:1000 /runner
COPY entrypoint.sh /opt/entrypoint.sh
RUN chmod 0555 /opt/entrypoint.sh
ENV HOME=/runner/home CI=true
WORKDIR /runner
USER 1000:1000
ENTRYPOINT ["/opt/entrypoint.sh"]
