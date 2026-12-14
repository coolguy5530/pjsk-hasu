#!/usr/bin/env python3
"""Write public/data/pjsk_songs.json: the masterdata the song browser needs, for the songs with a 3D MV.

From Sekai-World's masterdata mirrors of the JP server (github.com/Sekai-World/sekai-master-db-diff) and the
EN server (sekai-master-db-en-diff), for the site's JP / EN modes: per song its music tags (the game's
music-select unit filter: vocaloid, light_music_club, idol, street, theme_park, school_refusal, other),
reading, credits and release date, and its vocal versions with caption and singers; the official English
title, credits and captions where the EN server has the song; and the characters' and units' names in both.
The song list is the MV index (Cleista's, phase 1).

    python3 -I scripts/build_song_meta.py
"""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MASTER = "https://raw.githubusercontent.com/Sekai-World/sekai-master-db-diff/main/"
MASTER_EN = "https://raw.githubusercontent.com/Sekai-World/sekai-master-db-en-diff/main/"
MV_INDEX = "https://assets.cleista.cc/stage3d/mv/index.json"


def fetch(url: str):
    out = subprocess.run(
        ["curl", "-sf", "--max-time", "60", "-A", "Mozilla/5.0 Chrome/158", url], capture_output=True, check=True
    ).stdout
    return json.loads(out)


def main() -> None:
    index = fetch(MV_INDEX)
    ids = {s["musicId"] for s in index["songs"]}
    musics = {m["id"]: m for m in fetch(MASTER + "musics.json") if m["id"] in ids}
    tags: dict[int, list[str]] = {}
    for t in sorted(fetch(MASTER + "musicTags.json"), key=lambda t: t["seq"]):
        if t["musicId"] in ids and t["musicTag"] != "all":
            tags.setdefault(t["musicId"], []).append(t["musicTag"])
    vocals: dict[int, list[dict]] = {}
    for v in sorted(fetch(MASTER + "musicVocals.json"), key=lambda v: v["seq"]):
        if v["musicId"] not in ids:
            continue
        vocals.setdefault(v["musicId"], []).append({
            "ab": v["assetbundleName"],
            "type": v["musicVocalType"],
            "caption": v["caption"],
            # game_character ids are PJSK's 1-26; outside_character ids index `outside` below
            "singers": [[c["characterType"] == "game_character" and "g" or "o", c["characterId"]] for c in v["characters"]],
        })
    en_musics = {m["id"]: m for m in fetch(MASTER_EN + "musics.json") if m["id"] in ids}
    en_captions = {v["assetbundleName"]: v["caption"] for v in fetch(MASTER_EN + "musicVocals.json") if v["musicId"] in ids}
    for vs in vocals.values():
        for v in vs:
            if v["ab"] in en_captions:
                v["captionEn"] = en_captions[v["ab"]]
    en_outside = {o["id"]: o["name"] for o in fetch(MASTER_EN + "outsideCharacters.json")}
    outside = {o["id"]: {"ja": o["name"], "en": en_outside.get(o["id"], o["name"])} for o in fetch(MASTER + "outsideCharacters.json")}
    en_chars = {c["id"]: c for c in fetch(MASTER_EN + "gameCharacters.json")}
    characters = {}
    for c in fetch(MASTER + "gameCharacters.json"):
        e = en_chars.get(c["id"], {})
        characters[c["id"]] = {
            "ja": c.get("givenName") or c.get("firstName", ""),
            "en": e.get("givenName") or e.get("firstName") or c.get("givenName", ""),
            "unit": c.get("unit", ""),
        }
    en_units = {u["unit"]: u["unitName"] for u in fetch(MASTER_EN + "unitProfiles.json")}
    units = {u["unit"]: {"ja": u["unitName"], "en": en_units.get(u["unit"], u["unitName"])} for u in fetch(MASTER + "unitProfiles.json")}
    songs = {}
    for mid, m in sorted(musics.items()):
        songs[mid] = {
            "tags": tags.get(mid, []),
            "reading": m.get("pronunciation", ""),
            "lyricist": m.get("lyricist", ""),
            "composer": m.get("composer", ""),
            "arranger": m.get("arranger", ""),
            "publishedAt": m.get("publishedAt", 0),
            **({"en": {k: en_musics[mid].get(k, "") for k in ("title", "lyricist", "composer", "arranger")}} if mid in en_musics else {}),
            "vocals": vocals.get(mid, []),
        }
    out = ROOT / "public" / "data" / "pjsk_songs.json"
    out.write_text(json.dumps({"source": "scripts/build_song_meta.py", "songs": songs, "outside": outside,
                               "characters": characters, "units": units},
                              ensure_ascii=False, separators=(",", ":")))
    print(f"{out.relative_to(ROOT)}: {len(songs)} songs, {out.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
