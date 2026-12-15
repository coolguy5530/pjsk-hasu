---
name: render-mv
description: Render a full PJSK 3D MV (or part of one) with chosen Hasu members and costumes to an MP4 with the song, at 60 fps / 1080p. Use when asked for a video, render, recording or clip of an MV with a given cast.
---

# Render an MV to video

`scripts/render_mv.py` renders every frame through the site (headless Chrome against the dev server, via
`scripts/capture.mjs`'s recording mode), fetches the song from Cleista and muxes an MP4 (H.264 + AAC).
A full song at 60 fps / 1080p takes about 3 minutes on an M-series Mac.

## 1. Find the MV and its dance positions

Cleista's index lists each MV's dancers by position and PJSK character
(one fetch: `curl -s --max-time 20 -A "Mozilla/5.0 Chrome/158" https://assets.cleista.cc/stage3d/mv/index.json`):

```python
import json
idx = json.load(open("index.json"))
s = next(s for s in idx["songs"] if s.get("titleEn") == "Teo")
print(s["musicId"], s["duration"], s["vocal"], [(d["position"], d["characterId"]) for d in s["dancers"]])
```

PJSK character ids: Ichika 1, Saki 2, Honami 3, Shiho 4, Minori 5, Haruka 6, Airi 7, Shizuku 8, Kohane 9, An 10,
Akito 11, Toya 12, Tsukasa 13, Emu 14, Nene 15, Rui 16, Kanade 17, Mafuyu 18, Ena 19, Mizuki 20, Miku 21, Rin 22,
Len 23, Luka 24, MEIKO 25, KAITO 26.

## 2. Build the cast

The `cast` URL parameter is one costume code per position, in position order, joined with `.` (`src/cast.ts`).
A code is the costume id `3d_costume_SSSSCCCCHH` written as `S` + `SS`(last two digits of the series) + member
letter + hair number: `3d_costume_3027103108` → `327d8`. Member letters (hasu-web-reader's `wardrobe.ts`
`LETTERS`):

| a | b | c | d | e | f | g | h | i | j | k |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Kozue 1021 | Tsuzuri 1022 | Megumi 1023 | Kaho 1031 | Sayaka 1032 | Rurino 1033 | Ginko 1041 | Kosuzu 1042 | Hime 1043 | Izumi 1051 | Ceras 1052 |

Costume ids are in `public/data/live_costumes.json` (`costumes[]`: `id`, `characterId`, `seriesId`, `nameJa`,
`wornIn`). Series names are generic ("Live costume 23"), so to find a song's outfit, look up what the members wore
when they performed it: hasu-web-reader's `public/assets/live/<live>/index.json` has the setlist (`timelines`, with
`titleJa` / `titleEn` and `start`) and each member's `costumes` (`from` seconds). Search those files for the song
title, then take each member's costume at the song's start. Example: "I Do Me!" (アイドゥーミー！) at
`fes-20250629` → series 3027 for everyone.

The token `pjsk` keeps that position's original PJSK dancer in the MV's own outfit (e.g. Killer with Rin kept:
`324i3.324g4.324h3.324b6.pjsk`); an empty token leaves it empty.

Easier alternative: pick the cast in the site's costume picker and copy the `cast=` part of the URL.

## 3. Render

```sh
npm run dev   # in the background, port 5174 (render_mv.py needs window.__mvStage, dev builds only)
python3 -I scripts/render_mv.py --mv 3 --cast 327d8.327h7.327e10.327f9.327i7 --out /tmp/teo/teo.mp4
```

Options: `--fps 60` (default; 30 halves the time), `--width 1920 --height 1080`, `--from` / `--to` song seconds
(default: from 0.25 s before the music to the end. The audio file leads in with `fillerSec`, about 9 s of silence
that the game plays over a still shot or a standby card; the official uploads trim it by hand, keeping 0.2–2 s.
`--from 0` keeps the whole lead-in), `--vocal <assetbundle>` (another vocal
version from the index's `vocals`), `--crf 18`, `--frames <dir>` to keep the JPEG frames.

Run it with the sandbox off (Chrome, the session proxy, Cleista fetches). Check a few frames before reporting
(`ffmpeg -ss 45 -i out.mp4 -frames:v 1 check.png`), and give the user the MP4's path.

## Notes

- Cleista's dance, face and camera clips are 30 Hz samples; the player interpolates between them, so 60 fps is
  real in-between motion. Post-effect values step at 30 Hz.
- Never upload the video or frames to pxl.cl or any other host; keep them local and give the path.
- A quick look before a long render: `node scripts/capture.mjs --url "…" --times 40,80 --width 1920 --height 1080`.
