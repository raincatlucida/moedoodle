#!/bin/sh
set -eu

CDPATH='' cd "$(dirname "$0")"
service=moewdoodle
wait_seconds=${MOEW_UPDATE_WAIT_SECONDS:-90}
release=''
latest=0
case "$#" in
  0) ;;
  1) if [ "$1" = '--latest' ]; then latest=1; else exit 2; fi ;;
  2) if [ "$1" = '--release' ]; then release=$2; else exit 2; fi ;;
  *) printf '%s\n' '用法：./update.sh [--latest | --release v主版本.次版本.修订号]' >&2; exit 2 ;;
esac
if [ "$#" -eq 2 ] && [ -z "$release" ]; then exit 2; fi
case "$wait_seconds" in
  ''|*[!0-9]*|0) printf '%s\n' 'MOEW_UPDATE_WAIT_SECONDS 必须为正整数。' >&2; exit 1 ;;
esac
if ! docker compose version >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  printf '%s\n' '请先启动 Docker 并确认 Docker Compose 可用。' >&2; exit 1
fi
if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '更新需要 Python 3.9 或更新版本。' >&2; exit 1
fi

lock=.moew-update.lock
if ! (umask 077; mkdir "$lock") 2>/dev/null; then
  printf '%s\n' '已有更新在执行。' >&2; exit 1
fi
trap 'rm -rf "$lock"' EXIT
pin=.moew-release.yml
. ./scripts/compose-update.sh
resolve_compose_files

current=$(docker compose ps --status running --quiet "$service")
if [ -z "$current" ]; then
  printf '%s\n' '当前没有运行中的画室。初次部署请用 ./start.sh。' >&2; exit 1
fi
if [ "$latest" -eq 1 ]; then
  version=$(docker exec "$current" node -p 'require("/app/package.json").version')
  release=$(python3 scripts/release-update.py --latest "$version")
  if [ -z "$release" ]; then
    printf '暂无适用于 Docker 的更新。当前版本 v%s。\n' "$version"
    exit 0
  fi
fi
stamp=$(date -u +%Y%m%dT%H%M%SZ)-$$
state="/app/data/maintenance/$stamp"
old_image=$(docker inspect --format '{{.Image}}' "$current")
rollback_image="moewdoodle-rollback:$stamp"
docker image tag "$old_image" "$rollback_image"
printf 'services:\n  moewdoodle:\n    image: %s\n' "$rollback_image" > "$lock/rollback.yml"

new_image="moewdoodle-update:$stamp"
if [ -n "$release" ]; then
  version=$(docker exec "$current" node -p 'require("/app/package.json").version')
  printf '%s\n' '正在下载并校验 GitHub 发布包，当前画室仍在运行。'
  MOEW_UPDATE_BUILD_CONTEXT=$(python3 scripts/release-update.py "$release" "$version" "$PWD/$lock")
  export MOEW_UPDATE_BUILD_CONTEXT
  printf 'services:\n  moewdoodle:\n    image: %s\n    build:\n      context: "${MOEW_UPDATE_BUILD_CONTEXT:?}"\n' "$new_image" > "$lock/build.yml"
fi
printf 'services:\n  moewdoodle:\n    image: %s\n' "$new_image" > "$lock/target.yml"
if [ -z "$release" ]; then cp "$lock/target.yml" "$lock/build.yml"; fi
printf 'services:\n  moewdoodle:\n    image: %s\n    environment:\n      MOEW_UPDATE_HOLD_FILE: %s/pending\n' "$new_image" "$state" > "$lock/verify.yml"

printf '%s\n' '正在构建新镜像，当前画室仍在运行。'
with_override "$lock/build.yml" build "$service"
if [ "$(docker image inspect --format '{{index .Config.Labels "org.moedoodle.update-gate"}}' "$new_image")" != '1' ]; then
  printf '%s\n' '新版镜像缺少更新保护。旧画室仍在运行。' >&2; exit 1
fi
if [ -n "$release" ]; then
  version=$(docker run --rm --entrypoint node "$new_image" -p 'require("/app/package.json").version')
  if [ "v$version" != "$release" ]; then
    printf '%s\n' '构建的镜像版本与所选发布不符。' >&2; exit 1
  fi
fi
live_database=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$current" | sed -n 's/^DB_PATH=//p')
live_mounts=$(docker inspect --format '{{json .Mounts}}' "$current")
with_override "$lock/target.yml" config --format json |
  python3 scripts/release-update.py verify-storage "$live_database" "$live_mounts"

printf '%s\n' '构建成功。正在停止旧服务并备份数据库。'
docker compose stop "$service"
if ! with_override "$lock/target.yml" run --rm --no-deps --entrypoint node "$service" /app/ops/update-db.mjs backup "$state"; then
  docker compose start "$service"
  printf '%s\n' '备份失败，已尝试重新启动原容器。' >&2
  exit 1
fi

if with_override "$lock/verify.yml" up -d --no-build --pull never --wait --wait-timeout "$wait_seconds" "$service" &&
  with_override "$lock/verify.yml" exec -T "$service" node -e 'fetch("http://127.0.0.1:" + process.env.PORT + "/api/auth/setup-status", {signal: AbortSignal.timeout(2500)}).then(r => { if (r.status !== 503) process.exitCode = 1 }).catch(() => { process.exitCode = 1 })' &&
  mv -f "$lock/verify.yml" "$pin"; then
  if ! docker compose exec -T "$service" node /app/ops/update-db.mjs activate "$state"; then
    printf '新版已通过检查。解除维护状态时未收到确认，数据库保留在当前版本。可运行 docker compose exec -T %s node /app/ops/update-db.mjs activate %s 重试。\n' "$service" "$state" >&2
    exit 1
  fi
  printf '更新完成。更新前备份保存在卷内 %s/before.sqlite。\n' "$state"
  docker compose port "$service" 8080
  exit 0
fi

printf '%s\n' '新版未能完成切换，正在回退。' >&2
docker compose stop "$service"
if ! with_override "$lock/target.yml" run --rm --no-deps --entrypoint node "$service" /app/ops/update-db.mjs rollback "$state"; then
  printf '回退未完成，已停止服务。更新前备份位于 %s/before.sqlite。\n' "$state" >&2
  exit 1
fi
if with_override "$lock/rollback.yml" up -d --no-build --pull never --wait --wait-timeout "$wait_seconds" "$service"; then
  mv -f "$lock/rollback.yml" "$pin"
  printf '%s\n' '已恢复旧镜像和更新前的数据库。' >&2
else
  printf '旧版本未通过健康检查。回退镜像为 %s，备份位于 %s/before.sqlite。\n' "$rollback_image" "$state" >&2
fi
exit 1
