# The builder's image (ticket 2.9), pushed to ECR `ssd-workshop-builder` by the deploy workflow and run as the Fargate
# task `ssd-workshop-builder`. Build from the repository's root:
#   docker build -f platform/builder/Dockerfile -t ssd-workshop-builder .
# Stage 1 bundles platform/builder/main.ts (./bundle.ts); stage 2 holds only Node.js, the bundle, the Claude Agent SDK
# with its Linux binary and, since ticket 3.37, Chromium for the page check (./page-check.ts). No secret is baked in: the
# task gets its build id and token at start (RunTask override).
FROM public.ecr.aws/docker/library/node:22.21.1-bookworm-slim AS bundle
WORKDIR /src
COPY package.json package-lock.json ./
COPY platform/package.json platform/
COPY infra/package.json infra/
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.base.json ./
COPY platform/builder platform/builder
COPY platform/api platform/api
# Ticket 3.37: the apps' security policy, shared with the infrastructure (a file of constants, no imports).
COPY infra/lib/config.ts infra/lib/config.ts
RUN npx tsx platform/builder/bundle.ts /out/main.mjs

FROM public.ecr.aws/docker/library/node:22.21.1-bookworm-slim
ENV NODE_ENV=production
# Ticket 3.37: Playwright's headless Chromium (chromium-headless-shell, the exact build playwright-core expects, smaller
# than the full browser) and the system libraries it needs, installed as root and readable by everyone; the task runs
# it as `node`, without Chromium's own sandbox (Fargate allows none: accepted risk, phase 3e answer 2).
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
COPY --from=bundle /src/node_modules/playwright-core ./node_modules/playwright-core
RUN node node_modules/playwright-core/cli.js install --with-deps --only-shell --no-progress chromium \
  && rm -rf /var/lib/apt/lists/* \
  && chmod -R a+rX /ms-playwright
COPY --from=bundle /out/main.mjs ./main.mjs
COPY --from=bundle /src/node_modules/@anthropic-ai/claude-agent-sdk ./node_modules/@anthropic-ai/claude-agent-sdk
COPY --from=bundle /src/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64 ./node_modules/@anthropic-ai/claude-agent-sdk-linux-x64
# Ticket 3.37: the platform's current data client, served to the page check in place of the folder's copy (the deployer
# publishes the same file with every app).
COPY templates/basic/workshop-data.js ./workshop-data.js
# The deploy workflow's smoke run: Chromium starts here as `node` (`docker run --rm <image> node /app/chromium-smoke.mjs`).
COPY platform/builder/chromium-smoke.mjs ./chromium-smoke.mjs
USER node
CMD ["node", "/app/main.mjs"]
