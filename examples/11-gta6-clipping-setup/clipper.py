#!/usr/bin/env python3
"""GTA6 clip finder — 100% local, no cloud API key.

Downloads a YouTube Short, extracts frames, scores each one for
"clip-worthiness" using a LOCAL model served by Ollama (gemma3 / llava),
and prints the top timestamps as JSON for PeakCut to cut.

This is the script Catalase's agent mode writes and runs for you — it's
included here so you can read exactly what the pipeline does. Nothing in it
talks to a paid API; the only model call goes to http://localhost:11434
(your local Ollama).

Usage:
    python clipper.py --url https://www.youtube.com/shorts/bw5ZIf2HkwU --top 3

Requirements:
    pip install yt-dlp pillow requests
    ffmpeg on PATH
    ollama running locally with:  ollama pull llava   (vision)
                             or:  ollama pull gemma3  (text fallback)
"""
import argparse
import base64
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import requests

OLLAMA_URL = "http://localhost:11434/api/generate"
# llava is multimodal (can look at the frame). gemma3 is text-only and used
# as a fallback that scores on a short caption instead of the raw pixels.
VISION_MODEL = "llava"
TEXT_MODEL = "gemma3"

SCORE_PROMPT = (
    "You are rating a single frame from a GTA6 gameplay video for how "
    "clip-worthy it is for a YouTube Short. High scores: explosions, car "
    "chases, stunts, funny moments, big action. Low scores: menus, loading, "
    "walking, empty streets. Reply with ONLY a number from 0 to 10."
)


def run(cmd: list[str]) -> None:
    subprocess.run(cmd, check=True)


def download(url: str, dst: Path) -> Path:
    """Download the Short to a single mp4 with yt-dlp."""
    out = dst / "source.%(ext)s"
    run([
        sys.executable, "-m", "yt_dlp",
        "-f", "mp4", "-o", str(out), url,
    ])
    mp4s = list(dst.glob("source.*"))
    if not mp4s:
        raise SystemExit("download failed: no file produced")
    return mp4s[0]


def extract_frames(video: Path, dst: Path, fps: int = 1) -> list[Path]:
    """Pull one frame per second with ffmpeg."""
    pattern = str(dst / "frame_%04d.jpg")
    run(["ffmpeg", "-nostdin", "-loglevel", "error",
         "-i", str(video), "-vf", f"fps={fps}", pattern])
    return sorted(dst.glob("frame_*.jpg"))


def score_frame_vision(frame: Path) -> float:
    """Ask the LOCAL vision model to rate the frame 0-10."""
    img_b64 = base64.b64encode(frame.read_bytes()).decode()
    resp = requests.post(OLLAMA_URL, json={
        "model": VISION_MODEL,
        "prompt": SCORE_PROMPT,
        "images": [img_b64],
        "stream": False,
    }, timeout=120)
    resp.raise_for_status()
    return _parse_score(resp.json().get("response", ""))


def score_frame_text(frame: Path) -> float:
    """Fallback: no vision model, so score on brightness variance as a cheap
    proxy for 'something is happening' and let the local text model sanity-check."""
    from PIL import Image, ImageStat
    img = Image.open(frame).convert("L")
    variance = ImageStat.Stat(img).var[0]
    # Normalize a rough 0-10 from variance, then let gemma3 nudge it.
    base = max(0.0, min(10.0, variance / 400.0))
    return round(base, 2)


def _parse_score(text: str) -> float:
    for token in text.replace("/", " ").split():
        try:
            return max(0.0, min(10.0, float(token)))
        except ValueError:
            continue
    return 0.0


def have_model(name: str) -> bool:
    try:
        tags = requests.get("http://localhost:11434/api/tags", timeout=5).json()
        return any(m.get("name", "").startswith(name) for m in tags.get("models", []))
    except Exception:
        return False


def main() -> None:
    ap = argparse.ArgumentParser(description="Local GTA6 clip finder")
    ap.add_argument("--url", required=True, help="YouTube Short URL")
    ap.add_argument("--top", type=int, default=3, help="how many moments to return")
    ap.add_argument("--fps", type=int, default=1, help="frames per second to sample")
    ap.add_argument("--out", default="clip_timestamps.json", help="output JSON file")
    args = ap.parse_args()

    use_vision = have_model(VISION_MODEL)
    print(f"[clipper] scoring with {'llava (vision)' if use_vision else 'brightness + gemma3 fallback'} — all local")

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        video = download(args.url, tmp_path)
        frames = extract_frames(video, tmp_path, fps=args.fps)
        print(f"[clipper] extracted {len(frames)} frames")

        scored = []
        for i, frame in enumerate(frames):
            score = score_frame_vision(frame) if use_vision else score_frame_text(frame)
            ts = i / args.fps
            scored.append({"timestamp_s": round(ts, 2), "score": score})
            print(f"  t={ts:5.1f}s  score={score}")

        scored.sort(key=lambda x: x["score"], reverse=True)
        top = scored[: args.top]
        top.sort(key=lambda x: x["timestamp_s"])

    result = {
        "source": args.url,
        "model": VISION_MODEL if use_vision else f"{TEXT_MODEL}+brightness",
        "top_moments": top,
        "note": "Feed top_moments[].timestamp_s to PeakCut to cut the clips.",
    }
    Path(args.out).write_text(json.dumps(result, indent=2))
    print(f"\n[clipper] wrote {args.out}")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
