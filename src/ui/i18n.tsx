/**
 * Japanese / English mode. Names come from the games' own data where there is any: PJSK song titles, credits,
 * vocal captions, character and unit names from the JP and EN servers' masterdata (pjsk_songs.json,
 * scripts/build_song_meta.py; a song the EN server doesn't have keeps the MV index's English title), costume
 * names from hasu-web-reader's catalog (masterdata series, ja / en). The Hasu members' and units' names are
 * the official ones, written out here.
 *
 * The mode is ?lang=ja|en, else the last one picked (localStorage), else the browser's language.
 */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { MvSong } from "../mv/format";
import type { CatalogCostume, CostumeCatalog } from "../vendor/hasu/live/wardrobe";
import { loadSongMeta, type SongMeta, type SongMetaFile, type Unit } from "./data";

export type Lang = "ja" | "en";
const STORAGE = "pjsk-hasu.lang";

const HASU_JA: Record<number, string> = {
  1021: "梢", 1022: "綴理", 1023: "慈", 1031: "花帆", 1032: "さやか", 1033: "瑠璃乃",
  1041: "吟子", 1042: "小鈴", 1043: "姫芽", 1051: "泉", 1052: "セラス",
  // the 106th term (錦上マイカ, 令沢葵: lovelive-anime.jp/hasunosora/member/12, 13)
  9012: "マイカ", 9013: "葵",
};
const HASU_EN: Record<number, string> = {
  1021: "Kozue", 1022: "Tsuzuri", 1023: "Megumi", 1031: "Kaho", 1032: "Sayaka", 1033: "Rurino",
  1041: "Ginko", 1042: "Kosuzu", 1043: "Hime", 1051: "Izumi", 1052: "Ceras", 9012: "Maika", 9013: "Aoi",
};
const HASU_UNIT_JA: Record<string, string> = {
  "Cerise Bouquet": "スリーズブーケ", DOLLCHESTRA: "DOLLCHESTRA", "Mira-Cra Park!": "みらくらぱーく！", "Edel Note": "Edel Note",
};

const STRINGS = {
  nowPlaying: { ja: "再生中", en: "Now playing" },
  songs: { ja: "楽曲", en: "Songs" },
  vocals: { ja: "ボーカル", en: "Vocals" },
  performers: { ja: "出演メンバー", en: "Performers" },
  nobody: { ja: "なし", en: "Nobody" },
  leaveEmpty: { ja: "このポジションを空ける", en: "Leave this position empty" },
  original: { ja: "オリジナル", en: "Original" },
  originalHint: { ja: "MVのプロセカキャラ", en: "The MV's own PJSK dancer" },
  search: { ja: "曲名・読み・作者で検索", en: "Title, reading, composer…" },
  all: { ja: "すべて", en: "All" },
  other: { ja: "その他", en: "Other" },
  sortDefault: { ja: "デフォルト", en: "Default" },
  sortNew: { ja: "新しい順", en: "Newest" },
  sortOld: { ja: "古い順", en: "Oldest" },
  sortTitle: { ja: "曲名順", en: "Title" },
  noSongs: { ja: "該当する楽曲がありません", en: "No songs match." },
  wear: { ja: "着せる", en: "Wear" },
  done: { ja: "完了", en: "Done" },
  close: { ja: "閉じる (Esc)", en: "Close without changing (Esc)" },
  loadingCostume: { ja: "衣装を読み込み中…", en: "Loading costume…" },
  costumeFailed: { ja: "衣装を読み込めませんでした", en: "Couldn't load this costume" },
  dragToTurn: { ja: "ドラッグで回転", en: "Drag to turn" },
  swipeToTurn: { ja: "スワイプで回転", en: "Swipe to turn" },
  wearing: { ja: "着用中", en: "wearing" },
  notExported: { ja: "未対応", en: "not exported" },
  hairstyle: { ja: "髪型", en: "Hairstyle" },
  hairstyles: { ja: "髪型", en: "hairstyles" },
  doubleClickToWear: { ja: "ダブルクリックで着せる", en: "Double-click to wear" },
  mvCamera: { ja: "MVカメラ（クリックでフリーカメラ）", en: "MV camera (click for free camera)" },
  freeCamera: { ja: "フリーカメラ（クリックでMVカメラ）", en: "Free camera (click for the MV camera)" },
  loading: { ja: "読み込み中", en: "Loading" },
  loadData: { ja: "モーション・カメラ", en: "Motion & camera" },
  loadDancers: { ja: "メンバー", en: "Dancers" },
  loadStage: { ja: "ステージ", en: "Stage" },
  loadProps: { ja: "小道具", en: "Props" },
  loadGpu: { ja: "描画の準備", en: "Preparing graphics" },
  loadAudio: { ja: "音源", en: "Audio" },
  loadNone: { ja: "なし", en: "none" },
  loadSkipped: { ja: "後で表示", en: "comes in later" },
  loadFailedRow: { ja: "失敗", en: "failed" },
  loadFailed: { ja: "読み込みに失敗しました", en: "Couldn't load this MV" },
  loadStalled: { ja: "「{0}」が進んでいません（回線を確認してください）", en: "{0} has made no progress for a while (check the connection)" },
  skip: { ja: "待たずに再生", en: "Skip" },
  skipHint: { ja: "読み込み中のものは後から表示されます", en: "Play now; what's still loading comes in when ready" },
  buffering: { ja: "バッファ中…", en: "Buffering…" },
  stageOn: { ja: "MVのステージ（クリックで非表示）", en: "MV stage (click to hide)" },
  stageOff: { ja: "ステージ非表示（クリックで表示）", en: "Stage hidden (click to show)" },
  stageNone: { ja: "このMVにはステージがありません", en: "This MV has no stage" },
  credits: {
    ja: "非公式ファンサイト。プロセカMVデータ・音源：Cleista のエクスポート、アイコン：sekai-viewer、蓮ノ空の衣装：hasu-web-reader。プロジェクトセカイ © SEGA / Colorful Palette、ラブライブ！蓮ノ空女学院スクールアイドルクラブ © プロジェクトラブライブ！蓮ノ空",
    en: "Fan-made. Project Sekai MV data and audio: Cleista's exports; icons: sekai-viewer. Hasu costumes: hasu-web-reader. Project SEKAI © SEGA / Colorful Palette; Link! Like! LoveLive! © PL!HS.",
  },
} as const;
export type StringKey = keyof typeof STRINGS;

function initialLang(): Lang {
  const q = new URLSearchParams(location.search).get("lang");
  if (q === "ja" || q === "en") return q;
  try {
    const saved = localStorage.getItem(STORAGE);
    if (saved === "ja" || saved === "en") return saved;
  } catch {
    /* private mode */
  }
  return navigator.language?.toLowerCase().startsWith("ja") ? "ja" : "en";
}

export interface I18n {
  lang: Lang;
  /** public/data/pjsk_songs.json, once loaded */
  meta: SongMetaFile | null;
  setLang: (l: Lang) => void;
  t: (k: StringKey) => string;
  songTitle: (s: MvSong, meta?: SongMeta) => string;
  /** the other language's title, when it differs (a subtitle) */
  songSubtitle: (s: MvSong, meta?: SongMeta) => string | null;
  credits: (meta?: SongMeta) => string;
  composer: (meta?: SongMeta) => string;
  vocalLabel: (v: { type: string; caption?: string; captionEn?: string }) => string;
  pjskName: (id: number) => string;
  outsideName: (id: number) => string;
  unitName: (u: Unit) => string;
  hasuName: (cid: number) => string;
  hasuUnitName: (name: string) => string;
  costumeName: (c: CatalogCostume, catalog: CostumeCatalog) => { name: string; detail: string };
}

const Ctx = createContext<I18n | null>(null);

/** By vocal type, for a version the masterdata has no caption for (Cleista labels by type). */
const BY_TYPE: Record<string, { ja: string; en: string }> = {
  sekai: { ja: "セカイver.", en: "SEKAI ver." },
  virtual_singer: { ja: "バーチャル・シンガーver.", en: "VIRTUAL SINGER ver." },
  original_song: { ja: "オリジナルver.", en: "Original ver." },
  another_vocal: { ja: "アナザーボーカルver.", en: "Cover ver." },
  instrumental: { ja: "インストゥルメンタル", en: "Instrumental" },
};

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const [meta, setMeta] = useState<SongMetaFile | null>(null);
  useEffect(() => {
    document.documentElement.lang = lang;
    loadSongMeta().then(setMeta).catch((e) => console.warn("[songs] meta:", e));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const value = useMemo<I18n>(() => {
    const en = lang === "en";
    const setLang = (l: Lang) => {
      setLangState(l);
      document.documentElement.lang = l;
      try {
        localStorage.setItem(STORAGE, l);
      } catch {
        /* private mode */
      }
      const url = new URL(location.href);
      if (url.searchParams.has("lang")) {
        url.searchParams.set("lang", l);
        history.replaceState(history.state, "", url);
      }
    };
    const enTitle = (s: MvSong, m?: SongMeta) => m?.en?.title || s.titleEn || s.title;
    const join = (xs: (string | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x && x !== "-"))].join(" / ");
    return {
      lang,
      meta,
      setLang,
      t: (k) => STRINGS[k][lang],
      songTitle: (s, m) => (en ? enTitle(s, m) : s.title),
      songSubtitle: (s, m) => {
        const other = en ? s.title : enTitle(s, m);
        return other !== (en ? enTitle(s, m) : s.title) ? other : null;
      },
      credits: (m) => (m ? (en && m.en ? join([m.en.lyricist, m.en.composer, m.en.arranger]) : join([m.lyricist, m.composer, m.arranger])) : ""),
      composer: (m) => (m ? (en && m.en?.composer ? m.en.composer : m.composer) : ""),
      vocalLabel: (v) => (en ? v.captionEn : v.caption) || BY_TYPE[v.type]?.[lang] || v.type.replace(/_/g, " "),
      pjskName: (id) => meta?.characters?.[String(id)]?.[lang] ?? String(id),
      outsideName: (id) => meta?.outside?.[String(id)]?.[lang] ?? "?",
      unitName: (u) => meta?.units?.[u.key]?.[lang] ?? u.name,
      hasuName: (cid) => (en ? undefined : HASU_JA[cid]) ?? HASU_EN[cid] ?? String(cid),
      hasuUnitName: (name) => (en ? name : HASU_UNIT_JA[name] ?? name),
      costumeName: (c, catalog) => {
        const series = catalog.series[String(c.seriesId)];
        const variants = catalog.costumes.filter((o) => o.characterId === c.characterId && o.seriesId === c.seriesId);
        const hair = variants.length > 1 ? `${STRINGS.hairstyle[lang]} ${variants.indexOf(c) + 1}` : "";
        const main = en ? series?.en ?? c.nameJa : series?.ja ?? c.nameJa;
        const other = en ? series?.ja : series?.en;
        return { name: main, detail: [other, hair].filter(Boolean).join(" · ") };
      },
    };
  }, [lang, meta]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const v = useContext(Ctx);
  if (!v) throw new Error("useI18n outside I18nProvider");
  return v;
}

/** The JP / EN switch. */
export function LangSwitch() {
  const { lang, setLang } = useI18n();
  return (
    <div className="flex shrink-0 items-center rounded-md text-[11px] ring-1 ring-slate-700" role="group" aria-label="Language">
      {(["ja", "en"] as const).map((l) => (
        <button
          key={l}
          onClick={() => setLang(l)}
          aria-pressed={lang === l}
          className={`px-2 py-1 first:rounded-l-md last:rounded-r-md ${lang === l ? "bg-slate-700 text-white" : "text-slate-400 hover:text-white"}`}
        >
          {l === "ja" ? "日本語" : "EN"}
        </button>
      ))}
    </div>
  );
}
