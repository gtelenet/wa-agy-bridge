FROM node:22-bookworm-slim

# Install basic tools needed by Antigravity CLI and developer tasks
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    python3 \
    bash \
  && rm -rf /var/lib/apt/lists/*

# Prepare app & workspace owned by UID 1000 (`node` user — compatible with Hugging Face Spaces & Render)
WORKDIR /app
COPY --chown=node:node package.json ./

USER node
ENV HOME=/home/node
ENV PATH="/home/node/.local/bin:/home/node/.gemini/bin:${PATH}"

# Install Node dependencies and Antigravity CLI for Linux
RUN npm install --omit=dev --no-audit --no-fund \
  && curl -fsSL https://antigravity.google/cli/install.sh | bash \
  && mkdir -p /home/node/workspace

COPY --chown=node:node bridge.js dashboard.js docker-entrypoint.sh ./
RUN sed -i 's/\r$//' /app/docker-entrypoint.sh && chmod +x /app/docker-entrypoint.sh

ENV PORT=7860
ENV NODE_OPTIONS="--max-old-space-size=256"
ENV DASHBOARD_HOST=0.0.0.0
ENV WORKSPACE_DIR=/home/node/workspace
ENV PERMISSION_MODE=full
ENV AGY_MODEL="Gemini 3.8 Flash (Medium)"
ENV STREAM_PROGRESS=true

EXPOSE 7860

ENTRYPOINT ["/app/docker-entrypoint.sh"]
