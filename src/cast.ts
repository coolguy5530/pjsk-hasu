/**
 * Who dances where: names, the default cast for a song, and the cast in the URL.
 *
 * URL: ?mv=<musicId>&vocal=<assetbundle>&cast=<token>.<token>… one token per dance position in order, each a
 * costume code from hasu-web-reader's wardrobe.ts (3d_costume_3019104101 -> 319g1), `pjsk` = the MV's own PJSK
 * dancer (pjskPerformer.ts), empty = nobody there.
 */
import { costumeCode, costumeFromCode, type CatalogCostume, type CostumeCatalog } from "./vendor/hasu/live/wardrobe";
import type { MvSong } from "./mv/format";
import { PJSK_ORIGINAL } from "./mv/pjskPerformer";

/** The Hasu members in hasu-web-reader's cast order (members with costumes only). */
export const HASU_MEMBERS = [1031, 1032, 1033, 1021, 1022, 1023, 1041, 1042, 1043, 1051, 1052];

/**
 * PJSK character -> Hasu member, the pairs hasu-web-reader's PJSK cast swap uses (src/castPresets.ts on its
 * pjsk-cast-swap-port branch, read the other way round). Anyone else gets the next member not yet cast.
 */
const PAIRS: Record<number, number> = {
  5: 1031, 6: 1032, 7: 1023, 8: 1021, 14: 1033, 17: 1022, 15: 1043, 9: 1041, 2: 1042, 18: 1051, 10: 1052,
};

/**
 * A member's default costume: a stage costume (series 3xxx "Live costume …", not the training wear), the
 * one worn in the most lives; else whatever she has.
 */
export function defaultCostume(catalog: CostumeCatalog, member: number): CatalogCostume | null {
  const own = catalog.costumes.filter((c) => c.exported && c.characterId === member);
  const stage = (c: CatalogCostume) => /^Live costume/.test(catalog.series[String(c.seriesId)]?.en ?? "");
  own.sort((a, b) => Number(stage(b)) - Number(stage(a)) || b.wornIn.length - a.wornIn.length || a.id.localeCompare(b.id));
  return own[0] ?? null;
}

export function defaultCast(song: MvSong, catalog: CostumeCatalog): Map<number, string> {
  const cast = new Map<number, string>();
  const used = new Set<number>();
  const pending: number[] = [];
  for (const d of song.dancers) {
    const m = PAIRS[d.characterId];
    if (m && !used.has(m)) {
      used.add(m);
      const c = defaultCostume(catalog, m);
      if (c) cast.set(d.position, c.id);
    } else pending.push(d.position);
  }
  for (const pos of pending) {
    const m = HASU_MEMBERS.find((x) => !used.has(x));
    if (m === undefined) break;
    used.add(m);
    const c = defaultCostume(catalog, m);
    if (c) cast.set(pos, c.id);
  }
  return cast;
}

export function parseCast(param: string | null, song: MvSong): Map<number, string> | null {
  if (!param) return null;
  const cast = new Map<number, string>();
  const positions = song.dancers.map((d) => d.position).sort((a, b) => a - b);
  param.split(".").forEach((token, i) => {
    const c = token === PJSK_ORIGINAL ? PJSK_ORIGINAL : token ? costumeFromCode(token) : null;
    if (c && positions[i] !== undefined) cast.set(positions[i], c);
  });
  return cast;
}

export function writeCast(cast: Map<number, string>, song: MvSong): string {
  const positions = song.dancers.map((d) => d.position).sort((a, b) => a - b);
  const token = (c: string | undefined) => (c === PJSK_ORIGINAL ? c : c ? costumeCode(c) : "");
  return positions.map((p) => token(cast.get(p))).join(".").replace(/\.+$/, "");
}

