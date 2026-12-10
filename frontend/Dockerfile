# syntax=docker/dockerfile:1.7
FROM node:22-alpine AS builder
WORKDIR /app

COPY frontend/package.json frontend/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

COPY frontend/ ./
RUN npm run build

FROM node:22-alpine AS runtime-base
WORKDIR /app

RUN apk add --no-cache nginx curl

COPY deploy/nginx/terminal.conf deploy/nginx/terminal-proxy-headers.conf /etc/nginx/

RUN printf '#!/bin/sh\nset -e\nPORT=3000 HOST=127.0.0.1 node /app/.output/server/index.mjs &\nexec nginx -e /dev/stderr -c /etc/nginx/terminal.conf -g "daemon off;"\n' > /app/start.sh \
    && chmod +x /app/start.sh

# Fast CI target: reuses `.output` already compiled & verified in frontend-checks (zero double build)
FROM runtime-base AS runtime-prebuilt
COPY frontend/.output /app/.output
USER node
EXPOSE 8080
CMD ["/app/start.sh"]

# Default standalone target: builds from source (100% backwards compatible)
FROM runtime-base AS runtime
COPY --from=builder /app/.output /app/.output
USER node
EXPOSE 8080
CMD ["/app/start.sh"]
