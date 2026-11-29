#!/usr/bin/env python3
"""Rebuild the installable example from the manifest and worker entry."""

from pathlib import Path
import zipfile


root = Path(__file__).resolve().parents[1]
output = root / 'assets' / 'public' / 'plugins' / 'palette-example.zip'
output.parent.mkdir(parents=True, exist_ok=True)

with zipfile.ZipFile(output, 'w') as archive:
    for name in ('manifest.json', 'plugin.js'):
        entry = zipfile.ZipInfo(name)
        entry.compress_type = zipfile.ZIP_DEFLATED
        entry.external_attr = 0o100644 << 16
        archive.writestr(entry, (root / 'scripts' / 'tool-plugin-example' / name).read_bytes())
