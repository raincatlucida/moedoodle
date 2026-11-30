"""Build the Docker asset consumed by the manual GitHub Release updater."""
import json
from pathlib import Path
import sys
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parent.parent
FILES = (
    ".dockerignore", ".env.example", "Dockerfile", "LICENSE", "README.md",
    "docker-compose.yml", "index.html", "package.json", "package-lock.json",
    "start.sh", "update.sh", "tsconfig.json", "vite.config.ts",
)
DIRECTORIES = ("assets", "docs", "plugins", "src")
OPERATIONS = (
    "compose-update.sh", "make-docker-release.py", "release-update.py", "restore-backup.mjs", "update-db.mjs",
    "plugin_examples.py", "make-audio-example.py", "make-game-plugin-examples.py", "make-tool-plugin-example.py",
)

if len(sys.argv) != 2:
    sys.exit("用法：python3 scripts/make-docker-release.py <输出目录>")
version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
name = f"moedoodle-v{version}"
output = Path(sys.argv[1]).resolve()
output.mkdir(parents=True, exist_ok=True)
archive = output / f"{name}.zip"
items = [ROOT / item for item in FILES] + [ROOT / "scripts" / item for item in OPERATIONS]
for folder in DIRECTORIES:
    items.extend(path for path in (ROOT / folder).rglob("*")
                 if path.is_file() and not any(part.startswith(".") for part in path.relative_to(ROOT).parts))
with ZipFile(archive, "x", compression=ZIP_DEFLATED) as package:
    for path in sorted(items):
        if path.is_symlink():
            sys.exit(f"发布目录包含符号链接：{path.relative_to(ROOT)}")
        package.write(path, Path(name) / path.relative_to(ROOT))
print(archive)
