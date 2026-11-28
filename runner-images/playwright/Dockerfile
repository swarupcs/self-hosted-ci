ARG NODE_IMAGE=personal-ci/node:build
FROM ${NODE_IMAGE}
USER root
ARG PLAYWRIGHT_VERSION
ENV CI_BUNDLED_PLAYWRIGHT_VERSION=${PLAYWRIGHT_VERSION}
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ci-browsers
RUN --mount=type=secret,id=build_ca \
    if test -r /run/secrets/build_ca; then export CURL_CA_BUNDLE=/run/secrets/build_ca NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
    test -n "$PLAYWRIGHT_VERSION" && \
    HOME=/root npx --yes "playwright@${PLAYWRIGHT_VERSION}" install --with-deps chromium && \
    chmod -R a+rX /opt/ci-browsers && \
    rm -rf /var/lib/apt/lists/* /root/.npm
USER 1000:1000
