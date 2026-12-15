#!/usr/bin/env python3
"""A whole MV (or a stretch of it) as an MP4 with its song (.claude/skills/render-mv/SKILL.md, CLAUDE.md Testing).

  python3 -I scripts/render_mv.py --mv 3 --cast 327d8.327h7.327e10.327f9.327i7 --out /tmp/teo/teo.mp4 [--fps 60]

Renders every frame through scripts/capture.mjs (headless Chrome against the dev server, `npm run dev`; sandbox off),
fetches the vocal version's audio from Cleista (one curl), and muxes them with ffmpeg (H.264 + AAC). Frames are at
song time t = --from + n / fps (t = 0 is the start of the audio file), so the audio is cut at --from too.
The audio leads in with fillerSec (~9 s) of silence, which the game plays over a still shot or a standby card
(Killer's 準備中…); the official 3D MV uploads trim it by hand (Teo starts 0.22 s before the music, Killer 2.04 s,
fading in from black). By default the render starts LEAD_IN s before the music; --from 0 keeps the whole lead-in. --cast is the site URL's cast parameter (one costume code per dance position, src/cast.ts); without it the site's
default cast dances. Needs node, ffmpeg.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLEISTA = "https://assets.cleista.cc/"
UA = "Mozilla/5.0 Chrome/158"
# how much of the silent lead-in to keep before the music by default (the official uploads vary: 0.22 s to 2 s)
LEAD_IN = 0.25


def fetch(url, path):
    """One file from Cleista (CLAUDE.md's rule: one bounded curl with a browser UA)."""
    subprocess.run(["curl", "-s", "--fail", "--max-time", "20", "-A", UA, "-o", path, url], check=True)
    return path


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mv", type=int, required=True, help="musicId (Cleista's index.json)")
    ap.add_argument("--out", required=True, help="the .mp4 to write")
    ap.add_argument("--cast", default="", help="the site URL's cast parameter")
    ap.add_argument("--vocal", default="", help="vocal assetbundle (default: the MV's)")
    ap.add_argument("--fps", type=float, default=60)
    ap.add_argument("--width", type=int, default=1920)
    ap.add_argument("--height", type=int, default=1080)
    ap.add_argument("--from", dest="start", type=float, default=None,
                    help=f"song seconds (default: {LEAD_IN} s before the music, past the silent lead-in; 0 keeps it)")
    ap.add_argument("--to", dest="end", type=float, default=None, help="song seconds (default: the MV's end)")
    ap.add_argument("--crf", type=int, default=18)
    ap.add_argument("--frames", default="", help="keep the frames in this directory (default: a temporary one)")
    ap.add_argument("--url", default="http://localhost:5174/", help="the dev server")
    a = ap.parse_args()

    work = tempfile.mkdtemp(prefix="render-mv-")
    try:
        idx = json.load(open(fetch(CLEISTA + "stage3d/mv/index.json", os.path.join(work, "index.json"))))
        song = next((s for s in idx["songs"] if s["musicId"] == a.mv), None)
        if not song:
            sys.exit(f"no MV {a.mv} in Cleista's index")
        vocal = a.vocal or song["vocal"]
        if vocal not in [v["ab"] for v in song.get("vocals", [])] + [song["vocal"]]:
            sys.exit(f"--vocal {vocal}: not one of this MV's vocals ({', '.join(v['ab'] for v in song.get('vocals', []))})")
        if a.width % 2 or a.height % 2:
            sys.exit("--width / --height must be even (H.264 4:2:0)")
        end = a.end if a.end is not None else song["duration"]
        if a.start is None:
            filler = song.get("fillerSec")
            if not isinstance(filler, (int, float)):
                print("no fillerSec in the index: rendering from 0", file=sys.stderr)
                filler = 0
            # (a --to inside the lead-in renders the lead-in)
            a.start = max(0.0, filler - LEAD_IN) if filler - LEAD_IN < end else 0.0
        if not (0 <= a.start < end):
            sys.exit(f"--from {a.start} / --to {end}: nothing to render")
        print(f"{song.get('title')} ({a.mv}), {a.start:.2f}–{end:.2f} s at {a.fps:g} fps, vocal {vocal}")

        frames = a.frames or os.path.join(work, "frames")
        if a.frames and os.path.isdir(frames) and os.listdir(frames):
            sys.exit(f"{frames} isn't empty (old frames would end up in the video)")
        # the audio first: a bad vocal or a network failure shouldn't throw away a finished render
        mp3 = fetch(f"{CLEISTA}jp/music/long/{vocal}/{vocal}.mp3", os.path.join(work, "song.mp3"))
        params = {"mv": a.mv, **({"cast": a.cast} if a.cast else {}), **({"vocal": a.vocal} if a.vocal else {})}
        base = urllib.parse.urlsplit(a.url)
        query = urllib.parse.urlencode(urllib.parse.parse_qsl(base.query) + list(params.items()), safe=".")
        url = urllib.parse.urlunsplit(base._replace(query=query))
        subprocess.run(["node", os.path.join(ROOT, "scripts", "capture.mjs"), "--url", url, "--from", str(a.start), "--to", str(end),
                        "--fps", f"{a.fps:g}", "--width", str(a.width), "--height", str(a.height), "--out", frames,
                        "--timeout", "400"], check=True)

        os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-framerate", f"{a.fps:g}", "-i", os.path.join(frames, "frame_%05d.jpg"),
                        "-ss", str(a.start), "-i", mp3, "-map", "0:v", "-map", "1:a",
                        # the JPEGs are BT.601 full range: convert to BT.709 limited and say so (players assume 709 at HD)
                        "-vf", "scale=out_color_matrix=bt709:out_range=tv", "-colorspace", "bt709", "-color_primaries", "bt709",
                        "-color_trc", "bt709", "-c:v", "libx264", "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709", "-preset", "slow", "-crf", str(a.crf), "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k",
                        # the dance can outlast the song file (KILLER's fade to black after 107 s): silence past its end,
                        # and the frames set the length
                        "-af", "apad", "-shortest",
                        "-movflags", "+faststart", a.out], check=True)
        print(a.out)
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
