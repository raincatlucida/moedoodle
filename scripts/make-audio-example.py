#!/usr/bin/env python3
"""Rebuild the original loop and the installable audio plug-in example."""

import argparse
import array
import io
import json
import math
from pathlib import Path
import sys
import wave
import zipfile


RATE = 24_000
BEAT = 60 / 78
ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / 'assets' / 'public' / 'audio'
MANIFEST = ROOT / 'plugins' / 'audio' / 'evening-example' / 'manifest.json'


def mix(samples, note, start, duration, level, pluck=False, wrap=True):
    frequency = 440 * 2 ** ((note - 69) / 12)
    end = int(duration * RATE)
    offset = int(start * RATE)
    attack, release = (0.032, 0.28) if pluck else (0.28, 0.8)
    for index in range(end):
        time = index / RATE
        envelope = min(time / attack, 1, (duration - time) / release)
        phase = math.tau * frequency * time
        if pluck:
            envelope *= math.exp(-3.4 * time / duration)
            tone = math.sin(phase) + 0.2 * math.sin(phase * 2) + 0.08 * math.sin(phase * 3)
        else:
            tone = math.sin(phase) + 0.12 * math.sin(phase * 2)
        position = offset + index
        if not wrap and position >= len(samples):
            break
        samples[position % len(samples)] += level * tone * envelope


def encode(samples):
    pcm = array.array('h', (round(max(-1, min(1, value)) * 32767) for value in samples))
    if sys.byteorder != 'little':
        pcm.byteswap()
    output = io.BytesIO()
    with wave.open(output, 'wb') as audio:
        audio.setparams((1, 2, RATE, 0, 'NONE', 'not compressed'))
        audio.writeframes(pcm.tobytes())
    return output.getvalue()


def loop(chords, melody):
    samples = [0.0] * round(len(chords) * 4 * BEAT * RATE)
    for bar, chord in enumerate(chords):
        start = bar * 4 * BEAT
        for offset, note in enumerate(chord):
            mix(samples, note, start + offset * 0.17 * BEAT, 4.12 * BEAT, 0.033)
        for beat, note in melody[bar]:
            mix(samples, note, start + beat * BEAT, 1.1 * BEAT, 0.072, pluck=True)
            mix(samples, note, start + (beat + 0.54) * BEAT, 0.9 * BEAT, 0.016, pluck=True)
    return encode(samples)


def archive_file(archive, name, content):
    entry = zipfile.ZipInfo(name)
    entry.compress_type = zipfile.ZIP_DEFLATED
    entry.create_system = 3
    entry.external_attr = 0o100644 << 16
    archive.writestr(entry, content)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=OUTPUT)
    output = parser.parse_args().output
    output.mkdir(parents=True, exist_ok=True)
    lounge = loop(
        [(48, 55, 59, 64), (45, 52, 55, 60), (41, 48, 52, 57), (43, 50, 57, 62)] * 2,
        [[(0.5, 67), (1.5, 71), (2.5, 74)], [(0.5, 72), (2, 67), (3, 64)],
         [(0.5, 65), (1.5, 69), (2.5, 72)], [(0.5, 69), (2, 67), (3, 62)],
         [(0.5, 67), (1.5, 71), (2.5, 76)], [(0.5, 72), (2, 71), (3, 67)],
         [(0.5, 69), (1.5, 72), (2.5, 76)], [(0.5, 74), (2, 69), (3, 67)]],
    )
    (output / 'lounge.wav').write_bytes(lounge)

    sample = loop([(50, 57, 60, 65), (46, 53, 57, 62)],
                  [[(0.5, 69), (1.5, 72), (2.5, 74)], [(0.5, 77), (1.5, 74), (3, 69)]])
    chime = [0.0] * int(0.58 * RATE)
    for index, note in enumerate((74, 77, 81)):
        mix(chime, note, 0.08 * index, 0.38, 0.16, pluck=True, wrap=False)
    manifest = json.loads(MANIFEST.read_text(encoding='utf-8'))
    with zipfile.ZipFile(output / 'audio-plugin-example.zip', 'w') as archive:
        archive_file(archive, 'manifest.json', json.dumps(manifest, ensure_ascii=False, indent=2).encode())
        archive_file(archive, 'audio/evening.wav', sample)
        archive_file(archive, 'audio/correct.wav', encode(chime))


if __name__ == '__main__':
    main()
