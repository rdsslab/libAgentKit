FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json /app/
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY vendor/agentkit/package.json vendor/agentkit/package-lock.json /app/vendor/agentkit/
RUN cd /app/vendor/agentkit && npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY vendor/agentkit/src /app/vendor/agentkit/src
COPY orchestrator.mjs analyze.mjs tasks.json /app/
COPY checks /app/checks
COPY project/package.json /app/project/package.json
RUN mkdir -p /app/state
CMD ["node", "orchestrator.mjs", "status"]
