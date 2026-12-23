# 前后端一体镜像：Go 单进程同时提供接口、WebSocket 和前端静态文件。

FROM node:24-alpine AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM golang:1.25.8-alpine AS server
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd/ ./cmd/
COPY internal/ ./internal/
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/nightdeal ./cmd/server

FROM alpine:3.22
RUN apk add --no-cache ca-certificates
WORKDIR /app
COPY --from=server /out/nightdeal ./nightdeal
COPY --from=web /src/web/dist ./web
ENV STATIC_DIR=/app/web PORT=8080
# 用数字 UID，K8s 的 runAsNonRoot 才能校验
USER 1001:1001
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s \
  CMD wget -qO /dev/null "http://127.0.0.1:${PORT}/api/health" || exit 1
CMD ["./nightdeal"]
