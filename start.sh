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
if [ -d .moew-update.lock ]; then
  printf '%s\n' '项目正在更新，请等更新完成。' >&2
  exit 1
fi

if [ -f .moew-release.yml ]; then
  . ./scripts/compose-update.sh
  resolve_compose_files
  with_override .moew-release.yml up -d --no-build --pull never --wait
else
  docker compose up -d --build --wait
fi
printf '%s\n' '喵朵朵已就绪，以下为宿主机的访问地址。'
docker compose port moewdoodle 8080
