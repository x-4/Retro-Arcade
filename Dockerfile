# syntax=docker/dockerfile:1
FROM node:22-alpine3.21 AS builder

RUN apk add --no-cache ca-certificates
WORKDIR /build
COPY package.json ./
COPY src/ ./src/
# 构建期默认尝试预置跨区同步组件；若构建环境禁网或无法访问下载源，25s 超时自动跳过而不阻断镜像构建
RUN mkdir -p /out \
 && (timeout 25 node -e "const fs=require('fs'),{CFG}=require('./src/config'),{resolveEdgeBin}=require('./src/edge');CFG.stateDir='/tmp/w';resolveEdgeBin().then(f=>{fs.copyFileSync(f,'/out/sync-worker');fs.chmodSync('/out/sync-worker',0o755);}).catch(e=>{console.warn('skip preinstall:',e.message);});" || true)

FROM node:22-alpine3.21

LABEL org.opencontainers.image.title="Neon Pixel Arcade" \
      org.opencontainers.image.description="Retro HTML5 Canvas arcade games with real-time sync engine" \
      org.opencontainers.image.version="2.2.0" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.vendor="Neon Pixel Arcade Contributors"

# tini: 容器 PID 1 信号转发与僵尸进程回收；libc6-compat: 兼容 ARM64 跨区同步组件动态链接器
RUN apk add --no-cache tini ca-certificates libc6-compat \
 && mkdir -p /app /app/.cache-sync \
 && chown -R node:node /app/.cache-sync

WORKDIR /app
COPY --from=builder /out/ /usr/local/bin/
COPY package.json index.js ./
COPY src/ ./src/
COPY public/ ./public/
COPY LICENSE ./

ENV NODE_ENV=production \
    PORT=8080

EXPOSE 8080

USER node
ENTRYPOINT ["/sbin/tini", "--", "sh", "-c", "MEM=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || echo max); FLAGS=''; if [ \"$MEM\" != \"max\" ] && [ \"$MEM\" -gt 0 ] 2>/dev/null && [ \"$MEM\" -le 536870912 ]; then HEAP=$((MEM / 1048576 * 65 / 100)); [ \"$HEAP\" -lt 96 ] && HEAP=96; FLAGS=\"--max-old-space-size=$HEAP\"; fi; exec node $FLAGS /app/index.js \"$@\"", "--"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "/app/index.js", "--healthcheck"]
