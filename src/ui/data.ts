/**
 * What the menus show: units, icons and the songs' masterdata.
 *
 * PJSK icons are the game's own UI sprites as sekai-viewer (sekai.best's front end) keeps them in its repo:
 * the units' small round icons (unit_ts_<n>_penlight, n = the unit's id: 1 Leo/need … 5 25-ji, 6 VIRTUAL
 * SINGER) and the characters' round icons (chr_ts_<id>). raw.githubusercontent.com serves them with CORS *;
 * phase 3 moves them into our bucket with the MV data. Hasu icons come from hasu-web-reader's bucket.
 */
import { assetUrl, dataUrl } from "../vendor/hasu/remoteAssets";
import { MEMBER_COLORS } from "../vendor/hasu/live/memberColors";

const SEKAI_VIEWER = "https://raw.githubusercontent.com/Sekai-World/sekai-viewer/dev/src/assets/";

export interface Unit {
  /** the dancers' unit key in the MV index */
  key: string;
  /** the music tag the game's music select filters by */
  tag: string;
  name: string;
  short: string;
  /** unit id (its icon) */
  id: number;
  color: string;
}

/** In the game's order (music select's unit filter). */
export const UNITS: Unit[] = [
  { key: "piapro", tag: "vocaloid", name: "VIRTUAL SINGER", short: "VS", id: 6, color: "#33ccbb" },
  { key: "light_sound", tag: "light_music_club", name: "Leo/need", short: "L/n", id: 1, color: "#4455dd" },
  { key: "idol", tag: "idol", name: "MORE MORE JUMP!", short: "MMJ", id: 2, color: "#88dd44" },
  { key: "street", tag: "street", name: "Vivid BAD SQUAD", short: "VBS", id: 3, color: "#ee1166" },
  { key: "theme_park", tag: "theme_park", name: "Wonderlands×Showtime", short: "WxS", id: 4, color: "#ff9900" },
  { key: "school_refusal", tag: "school_refusal", name: "25-ji, Nightcord de.", short: "N25", id: 5, color: "#884499" },
];
export const unitByKey = new Map(UNITS.map((u) => [u.key, u]));
export const unitByTag = new Map(UNITS.map((u) => [u.tag, u]));

/** PJSK character id -> unit (1-4 Leo/need, 5-8 MMJ, 9-12 VBS, 13-16 WxS, 17-20 N25, 21-26 VIRTUAL SINGER). */
export function unitOfCharacter(id: number): Unit {
  return UNITS[id > 20 ? 0 : Math.floor((id - 1) / 4) + 1];
}

export const unitIcon = (u: Unit) => `${SEKAI_VIEWER}common/logo_mini/unit_ts_${u.id}_penlight.png`;
export const pjskCharIcon = (id: number) => `${SEKAI_VIEWER}chara_icons/chr_ts_${id}.png`;

/** Hasu units (the 104th term line-up) and their members. */
export const HASU_UNITS: { name: string; members: number[] }[] = [
  { name: "Cerise Bouquet", members: [1031, 1021, 1041] },
  { name: "DOLLCHESTRA", members: [1032, 1022, 1042] },
  { name: "Mira-Cra Park!", members: [1033, 1023, 1043] },
  { name: "Edel Note", members: [1051, 1052] },
];
export const hasuColor = (cid: number) => MEMBER_COLORS[cid] ?? "#ffffff";
/** The member's normal face icon (hasu-web-reader's camera dial uses the same ones). */
export const hasuFaceIcon = (cid: number, px: 64 | 96 | 128 = 96) => assetUrl(`/assets/live/ui/face/icon_face_${cid}_01_${px}.webp`);
export const costumeThumb = (id: string) => assetUrl(`/assets/live/costume-thumb/${id}.webp`);

export interface SongMeta {
  tags: string[];
  reading: string;
  lyricist: string;
  composer: string;
  arranger: string;
  publishedAt: number;
  /** the EN server's title and credits, where it has the song */
  en?: { title: string; lyricist: string; composer: string; arranger: string };
  vocals: { ab: string; type: string; caption: string; captionEn?: string; singers: ["g" | "o", number][] }[];
}

type Names = { ja: string; en: string };
export interface SongMetaFile {
  songs: Record<string, SongMeta>;
  outside: Record<string, Names>;
  characters: Record<string, Names & { unit: string }>;
  units: Record<string, Names>;
}

let metaPromise: Promise<SongMetaFile> | null = null;
/** public/data/pjsk_songs.json (scripts/build_song_meta.py) */
export function loadSongMeta(): Promise<SongMetaFile> {
  metaPromise ??= fetch(dataUrl("pjsk_songs.json")).then((r) => {
    if (!r.ok) throw new Error(`pjsk_songs.json: HTTP ${r.status}`);
    return r.json() as Promise<SongMetaFile>;
  });
  return metaPromise;
}
