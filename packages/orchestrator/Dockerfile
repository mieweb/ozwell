# Build with the ozwell repository root as the context.
FROM node:26-trixie-slim AS build
WORKDIR /src/packages/orchestrator
COPY packages/orchestrator/package*.json ./
RUN npm ci --no-audit --no-fund
# NodeNext reads the nearest package.json to classify the shared protocol as ESM.
COPY packages/neb/package.json ../neb/package.json
COPY packages/neb/src/device/protocol.ts ../neb/src/device/protocol.ts
COPY packages/neb/src/session.ts ../neb/src/session.ts
COPY packages/neb/src/web/viewer.ts ../neb/src/web/viewer.ts
COPY packages/neb/src/web/static ../neb/src/web/static
COPY packages/orchestrator/tsconfig*.json ./
COPY packages/orchestrator/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:26-trixie-slim
WORKDIR /app/orchestrator
COPY --from=build /src/packages/orchestrator/node_modules ./node_modules
COPY --from=build /src/packages/orchestrator/dist ./dist
COPY packages/orchestrator/package.json ./
# Set for provider-backed deployments. The device-only image omits the VM plugin.
ARG OZWELL_COMPUTER_PROVIDER
RUN if [ -n "$OZWELL_COMPUTER_PROVIDER" ]; then npm install --omit=dev --ignore-scripts --no-save --no-package-lock "$OZWELL_COMPUTER_PROVIDER"; fi
COPY packages/orchestrator/bin/ozwell-orchestrator ./bin/ozwell-orchestrator
COPY packages/orchestrator/installers/standalone-release.json ./installers/standalone-release.json
RUN node ./bin/ozwell-orchestrator installers
ENV NODE_ENV=production ORCHESTRATOR_DATA_DIR=/var/lib/ozwell-orchestrator
RUN mkdir -p /var/lib/ozwell-orchestrator && chown node:node /var/lib/ozwell-orchestrator
USER node
EXPOSE 8080 8091
CMD ["node", "./bin/ozwell-orchestrator"]
