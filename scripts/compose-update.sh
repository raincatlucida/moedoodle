# 保持 Docker Compose 读取同一组环境变量、主配置和覆盖文件。
resolve_compose_files() {
  compose_environment=$(docker compose config --environment) || return
  base_files=$(printf '%s\n' "$compose_environment" | sed -n 's/^COMPOSE_FILE=//p')
  separator=$(printf '%s\n' "$compose_environment" | sed -n 's/^COMPOSE_PATH_SEPARATOR=//p')
  unset compose_environment
  separator=${separator:-:}
  if [ -n "$base_files" ]; then return; fi
  for file in compose.yaml compose.yml docker-compose.yml docker-compose.yaml; do
    if [ -f "$file" ]; then base_files=$file; break; fi
  done
  if [ -z "$base_files" ]; then
    printf '%s\n' '请从包含主 Compose 配置的项目目录运行脚本。' >&2
    return 1
  fi
  for file in compose.override.yml compose.override.yaml docker-compose.override.yml docker-compose.override.yaml; do
    if [ -f "$file" ]; then base_files="$base_files$separator$file"; break; fi
  done
}

with_override() {
  override=$1
  shift
  COMPOSE_FILE="$base_files$separator$override" docker compose "$@"
}
