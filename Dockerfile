FROM node:22-bookworm-slim

# Install basic tools needed by Antigravity CLI and developer tasks
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    python3 \
    bash \
    tar \
    gzip \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /app /home/node/workspace /home/node/.local/bin /home/node/.cache \
  && chown -R node:node /app /home/node

WORKDIR /app
COPY --chown=node:node package.json ./

USER node
ENV HOME=/home/node
ENV PATH="/home/node/.local/bin:/home/node/.gemini/bin:${PATH}"

# Install Node dependencies and Antigravity CLI for Linux
RUN npm install --omit=dev --no-audit --no-fund \
  && curl -fsSL https://antigravity.google/cli/install.sh | bash

COPY --chown=node:node bridge.js dashboard.js docker-entrypoint.sh ./
RUN sed -i 's/\r$//' /app/docker-entrypoint.sh && chmod +x /app/docker-entrypoint.sh

ENV PORT=7860
ENV NODE_OPTIONS="--max-old-space-size=256"
ENV DASHBOARD_HOST=0.0.0.0
ENV WORKSPACE_DIR=/home/node/workspace
ENV PERMISSION_MODE=full
ENV AGY_MODEL="Gemini 3.6 Flash (Medium)"
ENV BOT_LABEL="☁️ Cloud"
ENV IGNORE_PREFIXES="!pc"
ENV STREAM_PROGRESS=true

EXPOSE 7860

ENTRYPOINT ["/app/docker-entrypoint.sh"]
