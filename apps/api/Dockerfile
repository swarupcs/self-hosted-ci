FROM postgres:18-bookworm AS postgres-tools
RUN mkdir /ci-pg-libraries && find /usr/lib -name 'libpq.so.5*' -exec cp -L {} /ci-pg-libraries/ \;
FROM node:24-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@10.28.1 --activate
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build:engine && pnpm build:packages && pnpm --filter @self-hosted-ci/api build
FROM node:24-bookworm-slim
ENV NODE_ENV=production PORT=4000
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends libldap-2.5-0 liblz4-1 libzstd1 libssl3 libgssapi-krb5-2 libreadline8 libxml2 openssh-client && rm -rf /var/lib/apt/lists/*
COPY --from=postgres-tools /usr/lib/postgresql/18/bin/pg_dump /usr/local/bin/pg_dump
COPY --from=postgres-tools /usr/lib/postgresql/18/bin/pg_restore /usr/local/bin/pg_restore
COPY --from=postgres-tools /ci-pg-libraries/ /usr/local/lib/
RUN ldconfig && pg_dump --version && pg_restore --version && install -d -m 0700 -o node -g node /var/lib/self-hosted-ci-backups
RUN corepack enable && corepack prepare pnpm@10.28.1 --activate
COPY --from=build --chown=node:node /app /app
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:4000/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node","apps/api/dist/index.js"]
