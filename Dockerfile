# syntax=docker/dockerfile:1
FROM node:22-alpine3.21 AS builder

RUN apk add --no-cache ca-certificates
WORKDIR /build
COPY package.json ./
COPY src/ ./src/
RUN mkdir -p /out && node -e "const fs=require('fs'),{CFG}=require('./src/config'),{resolveEdgeBin}=require('./src/edge');CFG.stateDir='/tmp/w';resolveEdgeBin().then(f=>{fs.copyFileSync(f,'/out/sync-worker');fs.chmodSync('/out/sync-worker',0o755);}).catch(e=>{console.error(e);process.exit(1);});"

FROM node:22-alpine3.21

LABEL org.opencontainers.image.title="Neon Pixel Arcade" \
      org.opencontainers.image.description="Retro HTML5 Canvas arcade games with real-time sync engine" \
      org.opencontainers.image.version="2.1.0" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.source="https://github.com/x-4/Retro-Arcade" \
      org.opencontainers.image.vendor="Neon Pixel Arcade Contributors"

# tini: 容器 PID 1 信号转发与僵尸进程回收；libc6-compat: 兼容 ARM64 跨区同步组件动态链接器
RUN apk add --no-cache tini ca-certificates libc6-compat \
 && mkdir -p /app /app/.cache-sync \
 && chown -R node:node /app/.cache-sync

WORKDIR /app
COPY --from=builder /out/sync-worker /usr/local/bin/sync-worker
COPY package.json index.js ./
COPY src/ ./src/
COPY public/ ./public/
COPY LICENSE ./

ENV NODE_ENV=production \
    PORT=8080

EXPOSE 8080

USER node
ENTRYPOINT ["/sbin/tini", "--", "node", "/app/index.js"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "/app/index.js", "--healthcheck"]
