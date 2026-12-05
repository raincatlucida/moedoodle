"""Prepare a published Docker release without writing to the running installation."""
import hashlib
import hmac
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import sys
from urllib.request import HTTPRedirectHandler, Request, build_opener
from urllib.parse import urlsplit
from zipfile import ZipFile

REPOSITORY = "raincatlucida/moedoodle"
API = f"https://api.github.com/repos/{REPOSITORY}/releases"
RELEASES = f"https://github.com/{REPOSITORY}/releases/download"
VERSION = re.compile(r"(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}(?:-fix)?")
MAX_ARCHIVE = 128 * 1024 * 1024
MAX_FILES = 25_000
MAX_EXTRACTED = 512 * 1024 * 1024
ARCHIVE_HOSTS = {"github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"}


class ReleaseRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        source = urlsplit(req.full_url)
        target = urlsplit(newurl)
        if source.netloc not in ARCHIVE_HOSTS or target.scheme != "https" or target.netloc not in ARCHIVE_HOSTS:
            raise ValueError("GitHub 返回了不受支持的下载跳转")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch_metadata(url):
    request = Request(url, headers={
        "Accept": "application/vnd.github+json", "User-Agent": "moewdoodle-update",
    })
    with build_opener(ReleaseRedirect()).open(request, timeout=15) as response:
        metadata = response.read(1024 * 1024 + 1)
        has_next = bool(re.search(r'rel="next"', response.headers.get("Link", "")))
    if len(metadata) > 1024 * 1024:
        raise ValueError("发布元数据过大")
    return json.loads(metadata), has_next


def asset_metadata(release, tag):
    if not isinstance(release, dict) or release.get("tag_name") != tag or release.get("draft") is not False or release.get("prerelease") is not False:
        raise ValueError("仅支持已发布的正式版本")
    name = f"moedoodle-{tag}.zip"
    url = f"{RELEASES}/{tag}/{name}"
    assets = release.get("assets")
    for asset in assets if isinstance(assets, list) else []:
        if not isinstance(asset, dict):
            continue
        size = asset.get("size")
        digest = asset.get("digest")
        if (asset.get("name") == name and asset.get("state") == "uploaded"
                and asset.get("browser_download_url") == url and type(size) is int and 0 < size <= MAX_ARCHIVE
                and isinstance(digest, str) and re.fullmatch(r"sha256:[a-f0-9]{64}", digest)):
            return url, size, digest.removeprefix("sha256:")
    raise ValueError("此版本没有可校验的 Docker 发布 ZIP")


def download(url, size, expected, archive):
    checksum = hashlib.sha256()
    received = 0
    with build_opener(ReleaseRedirect()).open(url, timeout=30) as response, archive.open("xb") as output:
        while chunk := response.read(256 * 1024):
            received += len(chunk)
            if received > size:
                raise ValueError("发布 ZIP 大小与 GitHub 记录不符")
            checksum.update(chunk)
            output.write(chunk)
    if received != size or not hmac.compare_digest(checksum.hexdigest(), expected):
        raise ValueError("发布 ZIP 的 SHA-256 或大小与 GitHub 记录不符")


def extract(archive, destination, tag):
    with ZipFile(archive) as package:
        files = package.infolist()
        if len(files) > MAX_FILES or sum(file.file_size for file in files) > MAX_EXTRACTED:
            raise ValueError("发布 ZIP 超过解压限制")
        destination.mkdir()
        for file in files:
            name = file.filename
            path = PurePosixPath(name)
            mode = stat.S_IFMT(file.external_attr >> 16)
            if (not path.parts or path.is_absolute() or ".." in path.parts or "\\" in name
                    or ":" in name or mode not in (0, stat.S_IFREG, stat.S_IFDIR)):
                raise ValueError("发布 ZIP 含不支持的路径或文件类型")
            target = destination.joinpath(*path.parts)
            if file.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with package.open(file) as source, target.open("xb") as output:
                    shutil.copyfileobj(source, output)
    root = destination
    if not (root / "Dockerfile").is_file():
        root = destination / f"moedoodle-{tag}"
    required = ["Dockerfile", "docker-compose.yml", "package.json", "package-lock.json",
                "scripts/update-db.mjs"]
    if not all((root / item).is_file() for item in required):
        raise ValueError("发布 ZIP 缺少 Docker 构建或备份组件")
    if json.loads((root / "package.json").read_text(encoding="utf-8")).get("version") != tag[1:]:
        raise ValueError("发布 ZIP 中的应用版本与标签不一致")
    return root


def version_key(version):
    return (*map(int, version.removesuffix("-fix").split(".")), not version.endswith("-fix"))


def latest_docker_release(current):
    if not VERSION.fullmatch(current):
        raise ValueError("当前运行的版本号无效")
    best = None
    for page in range(1, 11):
        releases, has_next = fetch_metadata(f"{API}?per_page=100&page={page}")
        if not isinstance(releases, list):
            raise ValueError("GitHub 返回了无效的发布列表")
        for release in releases:
            if not isinstance(release, dict):
                continue
            tag = release.get("tag_name", "")
            if not isinstance(tag, str) or not tag.startswith("v") or not VERSION.fullmatch(tag[1:]):
                continue
            if version_key(tag[1:]) <= version_key(current):
                continue
            try:
                asset_metadata(release, tag)
            except ValueError:
                continue
            if best is None or version_key(tag[1:]) > version_key(best[1:]):
                best = tag
        if not has_next:
            return best
    raise ValueError("GitHub 发布列表超出检查范围，请指定版本")


def prepare(tag, current, destination):
    if not tag.startswith("v") or not VERSION.fullmatch(tag[1:]) or not VERSION.fullmatch(current):
        raise ValueError("只支持 v主版本.次版本.修订号（可带 -fix）的正式发布")
    if version_key(tag[1:]) <= version_key(current):
        raise ValueError(f"当前正在运行 v{current}，请选择更新版本")
    return prepare_asset(tag, asset_metadata(fetch_metadata(f"{API}/tags/{tag}")[0], tag), destination)


def prepare_asset(tag, metadata, destination):
    url, size, digest = metadata
    archive = destination / "release.zip"
    download(url, size, digest, archive)
    return extract(archive, destination / "source", tag)


def verify_storage(config, live_database, live_mounts):
    service = config["services"]["moewdoodle"]
    database = service.get("environment", {}).get("DB_PATH")
    if (database != live_database or not database or not database.startswith("/app/data/")
            or ".." in PurePosixPath(database).parts):
        raise ValueError("Compose 数据库路径与运行中的画室不一致，已保留运行中的服务")
    configured = []
    for mount in service.get("volumes", []):
        kind, source, target = (mount.get(key) for key in ("type", "source", "target"))
        if kind == "volume":
            source = config.get("volumes", {}).get(source, {}).get("name")
        writable = kind in ("volume", "bind") and not mount.get("read_only") and not mount.get("volume", {}).get("subpath") and bool(source)
        configured.append((kind, source, target, writable))
    running = [(mount["Type"], mount.get("Name") if mount["Type"] == "volume" else mount.get("Source"),
                mount["Destination"], bool(mount.get("RW"))) for mount in live_mounts]

    def covering(mounts, path):
        return max((m for m in mounts if path == m[2] or path.startswith(m[2].rstrip("/") + "/")),
                   key=lambda mount: len(mount[2]), default=None)

    for path in (database, "/app/data/maintenance"):
        target = covering(configured, path)
        if not target or not target[3] or target != covering(running, path):
            raise ValueError("Compose 数据卷与运行中的画室不一致，已保留运行中的服务")


if __name__ == "__main__":
    try:
        if sys.argv[1] == "verify-storage":
            verify_storage(json.load(sys.stdin), sys.argv[2], json.loads(sys.argv[3]))
        elif sys.argv[1] == "--latest":
            print(latest_docker_release(sys.argv[2]) or "")
        else:
            print(prepare(sys.argv[1], sys.argv[2], Path(sys.argv[3])))
    except Exception as error:
        # 网络异常对象可能包含代理配置，避免在终端记录其原文。
        message = str(error) if type(error) is ValueError else "无法下载或读取 GitHub 发布包，请检查网络、HTTPS_PROXY 和发布文件"
        print(message, file=sys.stderr)
        sys.exit(1)
