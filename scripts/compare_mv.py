#!/usr/bin/env python3
"""Official 3D MV vs this site, side by side at matched times (CLAUDE.md, Testing).

  python3 -I scripts/compare_mv.py --mv 110 --video Ymz8CYM3PVo --times 20,45,70 --out /tmp/cmp-110 [--cast …]

Downloads the official recording (yt-dlp, the system CA bundle for the session's TLS proxy) and the song's audio
(Cleista, one curl), finds the offset by cross-correlating their loudness envelopes (the videos cut most of the
filler), captures our frames at the matching song times with scripts/capture.mjs (dev server running, sandbox off),
and writes <out>/grid.png: each row the video frame (left) and ours (right), 640 × 360 each. --times are video
seconds. Needs ffmpeg, yt-dlp, node.
"""
import argparse
import array
import json
import os
import subprocess
import sys
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLEISTA = "https://assets.cleista.cc/"
UA = "Mozilla/5.0 Chrome/158"


def run(cmd, **kw):
    return subprocess.run(cmd, check=True, **kw)


def fetch(url, path):
    if not os.path.exists(path) or os.path.getsize(path) == 0:
        tmp = path + ".part"
        run(["curl", "-s", "--fail", "--max-time", "20", "-A", UA, "-o", tmp, url])
        os.replace(tmp, path)
    return path


def envelope(path, seconds):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-t", str(seconds), "-ac", "1", "-ar", "2000", "-f", "s16le", "-"],
                         check=True, capture_output=True).stdout
    a = array.array("h")
    a.frombytes(raw[: len(raw) // 2 * 2])
    w = 20  # 10 ms
    return [sum(abs(x) for x in a[i:i + w]) / w for i in range(0, len(a) - w, w)]


def offset(song, video):
    """song time = video time + offset (seconds, −10 to 20), by normalised cross-correlation of 10 ms loudness."""
    s, v = envelope(song, 50), envelope(video, 45)
    best = (-1.0, 0)
    for off in range(-1000, 2000):
        pairs = [(i, i + off) for i in range(0, min(len(v), len(s) - off), 2) if i + off >= 0]
        if len(pairs) < 750:
            continue
        num = sum(v[i] * s[j] for i, j in pairs)
        den = (sum(v[i] ** 2 for i, _ in pairs) * sum(s[j] ** 2 for _, j in pairs)) ** 0.5
        c = num / den if den else 0
        if c > best[0]:
            best = (c, off)
    return best[1] / 100, best[0]


def label(t):
    """A time as capture.mjs names its file (JavaScript's Number to string)."""
    return str(int(t)) if t == int(t) else repr(t)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mv", type=int, required=True)
    ap.add_argument("--video", required=True, help="YouTube id of the official 3D MV")
    ap.add_argument("--times", required=True, help="video seconds, comma separated")
    ap.add_argument("--out", required=True)
    ap.add_argument("--cast", default="")
    ap.add_argument("--vocal", default="", help="vocal assetbundle (default: the MV's)")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    times = [float(x) for x in a.times.split(",") if x]

    idx = json.load(open(fetch(CLEISTA + "stage3d/mv/index.json", os.path.join(a.out, "index.json"))))
    song = next(s for s in idx["songs"] if s["musicId"] == a.mv)
    ab = a.vocal or song["vocal"]
    mp3 = fetch(f"{CLEISTA}jp/music/long/{ab}/{ab}.mp3", os.path.join(a.out, "song.mp3"))
    video = os.path.join(a.out, "video.mp4")
    if not os.path.exists(video):
        run(["yt-dlp", "-q", "--no-playlist", "-f", "bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080]", "-o", video,
             f"https://www.youtube.com/watch?v={a.video}"], env={**os.environ, "SSL_CERT_FILE": "/etc/ssl/cert.pem"})
    off, corr = offset(mp3, video)
    print(f"offset {off:.2f} s (corr {corr:.3f})")
    if corr < 0.8:
        print("warning: weak audio match: the rows may not be the same moments (another vocal version? --vocal)", file=sys.stderr)

    ours = [round(t + off, 2) for t in times]
    url = f"http://localhost:5174/?mv={a.mv}" + (f"&cast={a.cast}" if a.cast else "") + (f"&vocal={a.vocal}" if a.vocal else "")
    frames = os.path.join(a.out, "ours")
    run(["node", os.path.join(ROOT, "scripts", "capture.mjs"), "--url", url, "--times", ",".join(map(label, ours)), "--out", frames,
         "--timeout", "300"])
    rows = []
    for t, o in zip(times, ours):
        g = os.path.join(a.out, f"video_{t}.png")
        run(["ffmpeg", "-v", "error", "-y", "-ss", str(t), "-i", video, "-frames:v", "1", "-vf", "scale=640:360", g])
        r = os.path.join(a.out, f"row_{t}.png")
        run(["ffmpeg", "-v", "error", "-y", "-i", g, "-i", os.path.join(frames, f"{label(o)}.png"),
             "-filter_complex", "[1]scale=640:360[b];[0][b]hstack=2", r])
        rows.append(r)
    grid = os.path.join(a.out, "grid.png")
    inputs = sum((["-i", r] for r in rows), [])
    run(["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", f"vstack={len(rows)}" if len(rows) > 1 else "null", grid])
    print(grid)


if __name__ == "__main__":
    sys.exit(main())
