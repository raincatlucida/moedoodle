#!/bin/sh
set -eu

CDPATH='' cd "$(dirname "$0")"

if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  printf '%s\n' '请先安装 Docker 和 Docker Compose v2。' >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  printf '%s\n' '无法连接 Docker。请启动 Docker 或检查当前用户的访问权限。' >&2
  exit 1
fi

docker compose up -d --build --wait
printf '%s\n' '喵朵朵已就绪，以下为宿主机的访问地址。'
docker compose port moewdoodle 8080
