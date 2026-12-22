"""Transcribe a local audio file and return one JSON result on stdout."""

import argparse
import json
from pathlib import Path
import subprocess
from time import perf_counter

from faster_whisper import WhisperModel
from imageio_ffmpeg import get_ffmpeg_exe
import numpy as np


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("audio", type=Path)
    args = parser.parse_args()

    started_at = perf_counter()
    model = WhisperModel(
        "base",
        device="cpu",
        compute_type="int8",
        download_root=str(Path.home() / ".cache" / "lpy-whisper"),
    )
    ready_at = perf_counter()
    decoded = subprocess.run(
        [
            get_ffmpeg_exe(), "-v", "error", "-i", str(args.audio),
            "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-f", "f32le",
            "pipe:1",
        ],
        stdout=subprocess.PIPE,
        check=True,
    )
    audio = np.frombuffer(decoded.stdout, dtype="<f4").copy()
    if audio.size == 0:
        raise ValueError("The input contains no decoded audio")
    segments, info = model.transcribe(audio, beam_size=5, vad_filter=True)
    transcript = " ".join(segment.text.strip() for segment in segments).strip()
    print(json.dumps({
        "transcript": transcript,
        "language": info.language,
        "audioMs": round(info.duration * 1000),
        "modelSetupMs": round((ready_at - started_at) * 1000),
        "decodeAndTranscribeMs": round((perf_counter() - ready_at) * 1000),
    }))


if __name__ == "__main__":
    main()
