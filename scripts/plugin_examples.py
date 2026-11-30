#!/usr/bin/env python3
"""生成或核对仓库附带的可安装插件示例。"""

import argparse
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / 'assets' / 'public'
ENTRIES = {'game': 'game.json', 'tool': 'plugin.js', 'appearance': 'appearance.json', 'ai': 'assistant.json'}


def members(path):
    with ZipFile(path) as archive:
        return [(entry.filename, archive.read(entry)) for entry in archive.infolist()]


def examples(kind, output):
    for example in sorted((ROOT / 'plugins' / kind).iterdir()):
        if not example.is_dir() or example.name.startswith('.'):
            continue
        manifest = (example / 'manifest.json').read_bytes()
        metadata = json.loads(manifest)
        entry = ENTRIES[kind]
        if (metadata.get('kind'), metadata.get('id'), metadata.get('entry')) != (kind, example.name, entry):
            raise ValueError(f'插件清单与目录或入口不匹配：{example.relative_to(ROOT)}')
        yield output / 'plugins' / f'{example.name}.zip', [
            ('manifest.json', manifest), (entry, (example / entry).read_bytes()),
        ]


def write_zip(path, files):
    path.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(path, 'w') as archive:
        for name, content in files:
            entry = ZipInfo(name)
            entry.compress_type = ZIP_DEFLATED
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, content)


def main(kinds=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--kind', choices=['audio', *ENTRIES])
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    selected = [args.kind] if args.kind else kinds or ['audio', *ENTRIES]
    mismatches = []
    for kind in selected:
        if kind == 'audio':
            with TemporaryDirectory() as folder:
                output = Path(folder) if args.check else OUTPUT / 'audio'
                subprocess.run([sys.executable, str(ROOT / 'scripts' / 'make-audio-example.py'), '--output', str(output)], check=True)
                if args.check:
                    for name in ('audio-plugin-example.zip', 'lounge.wav'):
                        current = OUTPUT / 'audio' / name
                        read = members if name.endswith('.zip') else Path.read_bytes
                        if not current.is_file() or read(current) != read(output / name):
                            mismatches.append(current)
            continue
        for path, files in examples(kind, OUTPUT):
            if not args.check:
                write_zip(path, files)
            elif not path.is_file() or members(path) != files:
                mismatches.append(path)
    if mismatches:
        for path in mismatches:
            print(f'示例需要重新打包：{path.relative_to(ROOT)}', file=sys.stderr)
        return 1
    print('插件示例检查通过。' if args.check else '插件示例已打包。')
    return 0


if __name__ == '__main__':
    sys.exit(main())
