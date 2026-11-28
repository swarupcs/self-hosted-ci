ARG NODE_IMAGE
FROM ${NODE_IMAGE}
USER root
ARG PLAYWRIGHT_VERSION
RUN test -n "$PLAYWRIGHT_VERSION" && npx --yes "playwright@${PLAYWRIGHT_VERSION}" install-deps chromium && rm -rf /var/lib/apt/lists/* /root/.npm
# Project-pinned Chromium downloads into the ephemeral home in the workflow.
USER 1000:1000
