/**
 * The song list, filtered like the game's music select: by unit through the songs' music tags (a song can carry
 * several, e.g. a VIRTUAL SINGER original that a unit also covers: ロキ is vocaloid + light_music_club), plus
 * Other; sorted by the game's order, release date or reading; searched by title, reading and credits.
 */
import { useMemo, useState } from "react";
import { Search, X } from "lucide-react";
import type { MvSong } from "../mv/format";
import { UNITS, pjskCharIcon, unitIcon, unitOfCharacter, type SongMetaFile } from "./data";
import { songUnit } from "./NowPlaying";
import { useI18n, type StringKey } from "./i18n";

type Sort = "default" | "new" | "old" | "title";
const SORTS: { key: Sort; label: StringKey }[] = [
  { key: "default", label: "sortDefault" },
  { key: "new", label: "sortNew" },
  { key: "old", label: "sortOld" },
  { key: "title", label: "sortTitle" },
];
const FILTER_KEY = "pjsk-hasu.songFilter";

export function SongBrowser({ songs, metaFile, current, jacketUrl, onPick }: {
  songs: MvSong[];
  metaFile: SongMetaFile | null;
  current: number | null;
  jacketUrl: (s: MvSong) => string;
  onPick: (s: MvSong) => void;
}) {
  const i18n = useI18n();
  const { t } = i18n;
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem(FILTER_KEY) ?? "{}") as { tag?: string; sort?: Sort };
    } catch {
      return {};
    }
  })();
  const [tag, setTagState] = useState<string>(saved.tag ?? "");
  const [sort, setSortState] = useState<Sort>(saved.sort ?? "default");
  const [query, setQuery] = useState("");
  const remember = (next: { tag?: string; sort?: Sort }) => {
    try {
      localStorage.setItem(FILTER_KEY, JSON.stringify({ tag, sort, ...next }));
    } catch {
      /* private mode */
    }
  };
  const setTag = (t: string) => {
    setTagState(t);
    remember({ tag: t });
  };
  const setSort = (s: Sort) => {
    setSortState(s);
    remember({ sort: s });
  };

  const meta = (s: MvSong) => metaFile?.songs[String(s.musicId)];
  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    const out = songs.filter((s) => {
      const m = meta(s);
      if (tag && !(m?.tags ?? []).includes(tag)) return false;
      if (!q) return true;
      return [s.title, s.titleEn, m?.en?.title, m?.reading, m?.lyricist, m?.composer, m?.arranger, m?.en?.lyricist, m?.en?.composer]
        .some((x) => x && x.toLowerCase().includes(q));
    });
    const at = (s: MvSong) => meta(s)?.publishedAt ?? 0;
    if (sort === "new") out.sort((a, b) => at(b) - at(a));
    else if (sort === "old") out.sort((a, b) => at(a) - at(b));
    else if (sort === "title") {
      // by reading in Japanese mode (the game's 曲名順), by the English title in English mode
      const key = (s: MvSong) => (i18n.lang === "ja" ? meta(s)?.reading || s.title : i18n.songTitle(s, meta(s)).toLowerCase());
      out.sort((a, b) => key(a).localeCompare(key(b), i18n.lang));
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [songs, metaFile, tag, sort, query, i18n]);

  const pill = (active: boolean) =>
    `flex h-9 shrink-0 items-center justify-center rounded-full ring-1 transition ${active ? "bg-slate-800 ring-amber-400" : "ring-slate-800 hover:ring-slate-600"}`;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-2 border-b border-slate-800 p-3">
        <div className="flex items-center gap-2 rounded-md bg-slate-900 px-2.5 py-1.5 ring-1 ring-slate-800 focus-within:ring-slate-600">
          <Search size={15} className="text-slate-500" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("search")}
            className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-slate-600"
          />
          {query && (
            <button onClick={() => setQuery("")} className="text-slate-500 hover:text-white" aria-label="Clear search">
              <X size={14} />
            </button>
          )}
        </div>
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
          <button onClick={() => setTag("")} className={`${pill(!tag)} px-3 text-xs`}>{t("all")}</button>
          {UNITS.map((u) => (
            <button key={u.tag} onClick={() => setTag(u.tag)} className={`${pill(tag === u.tag)} w-9`} title={i18n.unitName(u)} aria-label={i18n.unitName(u)}>
              <img src={unitIcon(u)} alt="" className="h-7 w-7" />
            </button>
          ))}
          <button onClick={() => setTag("other")} className={`${pill(tag === "other")} px-3 text-xs`}>{t("other")}</button>
        </div>
        <div className="flex items-center justify-between text-[11px] text-slate-500">
          <span>
            {i18n.lang === "en" ? `${list.length} songs` : `${list.length}曲`}
            {tag && ` · ${(() => {
              const u = UNITS.find((x) => x.tag === tag);
              return u ? i18n.unitName(u) : t("other");
            })()}`}
          </span>
          <div className="flex rounded-md ring-1 ring-slate-800">
            {SORTS.map((s) => (
              <button
                key={s.key}
                onClick={() => setSort(s.key)}
                className={`px-2 py-0.5 first:rounded-l-md last:rounded-r-md ${sort === s.key ? "bg-slate-800 text-white" : "hover:text-white"}`}
              >
                {t(s.label)}
              </button>
            ))}
          </div>
        </div>
      </div>
      <ul className="min-h-0 flex-1 overflow-y-auto py-1">
        {list.map((s) => {
          const m = meta(s);
          const unit = songUnit(m);
          return (
            <li key={s.musicId}>
              <button
                onClick={() => onPick(s)}
                className={`flex w-full items-center gap-3 px-3 py-2 text-left transition hover:bg-white/5 ${current === s.musicId ? "bg-amber-500/10" : ""}`}
              >
                <div className="relative shrink-0">
                  <img src={jacketUrl(s)} alt="" loading="lazy" className="h-12 w-12 rounded ring-1 ring-white/10" />
                  {unit && <img src={unitIcon(unit)} alt="" className="absolute -bottom-1 -right-1 h-5 w-5" />}
                </div>
                <div className="min-w-0 flex-1">
                  <div className={`truncate text-sm ${current === s.musicId ? "font-semibold text-amber-200" : ""}`}>{i18n.songTitle(s, m)}</div>
                  {i18n.composer(m) && <div className="truncate text-[11px] text-slate-500">{i18n.composer(m)}</div>}
                  <div className="mt-1 flex -space-x-1">
                    {[...s.dancers].sort((a, b) => a.position - b.position).map((d) => (
                      <img
                        key={d.position}
                        src={pjskCharIcon(d.characterId)}
                        alt={i18n.pjskName(d.characterId)}
                        title={i18n.pjskName(d.characterId)}
                        loading="lazy"
                        className="h-5 w-5 rounded-full ring-1 ring-slate-950"
                        style={{ boxShadow: `0 0 0 1.5px ${unitOfCharacter(d.characterId).color}` }}
                      />
                    ))}
                  </div>
                </div>
              </button>
            </li>
          );
        })}
        {!list.length && <li className="p-6 text-center text-sm text-slate-500">{t("noSongs")}</li>}
      </ul>
    </div>
  );
}
