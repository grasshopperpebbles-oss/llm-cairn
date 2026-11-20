# syntax=docker/dockerfile:1.7
FROM node:22-bookworm-slim AS build

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
WORKDIR /workspace

RUN corepack enable && corepack prepare pnpm@9.12.0 --activate

# `pnpm fetch` takes only the lockfile, so dependency download is one cache layer keyed
# on pnpm-lock.yaml alone, and the COPYs below need no package list to stay correct.
COPY pnpm-lock.yaml ./
RUN pnpm fetch

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY packages packages
COPY apps apps

RUN pnpm install --offline --frozen-lockfile

# Build every workspace package and the app in dependency order. Concurrency 1 because the
# core package and the providers form a dependency cycle and each tsup config sets
# `clean: true`, so a parallel build can delete dist/index.d.ts while a sibling reads it.
RUN pnpm -r --workspace-concurrency=1 build

FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production
ENV PORT=3000
# The "self" key shells out to the claude CLI, which is not in this image.
ENV LLM_CAIRN_SELF=0
WORKDIR /workspace

COPY --from=build --chown=node:node /workspace /workspace

USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=5 \
  CMD node -e "fetch('http://localhost:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/server/dist/server.js"]
