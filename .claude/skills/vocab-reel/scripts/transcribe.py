"""Word-level transcript for vocab-reel.

usage: python3 transcribe.py talk.mp4 words.json [--model small] [--lang en]
Writes [{"s":start,"e":end,"t":text,"w":[[start,end,word],...]}, ...] and prints one line per phrase.
"""
import argparse
import json
import subprocess

import numpy as np
from faster_whisper import WhisperModel

ap = argparse.ArgumentParser()
ap.add_argument("video")
ap.add_argument("out")
ap.add_argument("--model", default="small")
ap.add_argument("--lang", default="en")
a = ap.parse_args()

# decode with ffmpeg ourselves: avoids PyAV version issues inside faster-whisper
pcm = subprocess.run(
    ["ffmpeg", "-loglevel", "error", "-i", a.video, "-ac", "1", "-ar", "16000", "-f", "f32le", "-"],
    check=True, capture_output=True,
).stdout
audio = np.frombuffer(pcm, dtype=np.float32)

model = WhisperModel(a.model, device="cpu", compute_type="int8")
segs, _ = model.transcribe(audio, word_timestamps=True, language=a.lang)
out = []
for s in segs:
    out.append({
        "s": round(s.start, 2), "e": round(s.end, 2), "t": s.text.strip(),
        "w": [[round(w.start, 2), round(w.end, 2), w.word.strip()] for w in s.words],
    })
    print(f'{s.start:7.2f}-{s.end:7.2f}  {s.text.strip()}')
with open(a.out, "w") as f:
    json.dump(out, f, ensure_ascii=False)
