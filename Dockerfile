FROM node:22-bookworm-slim AS builder

WORKDIR /app
COPY package.json package-lock.json* tsconfig.json tsconfig.build.json ./
RUN npm ci --ignore-scripts || npm install --ignore-scripts
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    xvfb \
    x11vnc \
    novnc \
    websockify \
    xauth \
    x11-utils \
    fonts-noto-cjk \
    fonts-noto-color-emoji \
    ca-certificates \
    curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --ignore-scripts || npm install --omit=dev --ignore-scripts

COPY --from=builder /app/dist ./dist
COPY config.example.json LICENSE THIRD_PARTY_NOTICES.md ./
COPY deploy/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh /app/dist/cli.js

ENV DOUYIN_DATA_DIR=/data
ENV DOUYIN_CDP_URL=http://127.0.0.1:33818
ENV DOUYIN_BRIDGE_CONFIG=/data/config.json
ENV NOVNC_ENABLED=true
ENV NOVNC_PORT=6080

EXPOSE 6080 18080 18081 18082 18083
VOLUME ["/data"]

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
