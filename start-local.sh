#!/usr/bin/env bash
# 本地一键启动：PostgreSQL（Docker Compose）+ Go 后端（托管前端静态资源）
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PORT:-8080}"

echo "==> 启动本地 PostgreSQL（Docker Compose）…"
if ! docker info >/dev/null 2>&1; then
  if [[ "$(uname)" == "Darwin" ]] && [ -d "/Applications/Docker.app" ]; then
    echo "Docker Desktop 未运行，正在尝试打开 Docker.app…"
    open -a Docker
    for i in $(seq 1 45); do
      docker info >/dev/null 2>&1 && break
      sleep 2
    done
  fi
fi
docker compose up -d postgres

echo "==> 等待 PostgreSQL 就绪…"
for i in $(seq 1 30); do
  if docker exec avalon-postgres pg_isready -U avalon -d avalon >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo "==> 构建前端（React + Vite）…"
if [ ! -d "web/node_modules" ]; then
  (cd web && npm install)
fi
(cd web && npm run build)

echo "==> 编译并启动 Go 服务（监听 0.0.0.0:${PORT}，手机连同一 Wi-Fi 可用本机局域网 IP 访问）…"
go build -o avalon-server ./cmd/server
export DATABASE_URL="${DATABASE_URL:-postgres://avalon:avalon_local_password@localhost:5432/avalon?sslmode=disable}"
export PORT
exec ./avalon-server
