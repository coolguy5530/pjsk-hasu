/**
 * The song's card (jacket, title, credits, unit), its vocal versions, and the dance positions with who dances
 * each (opening the costume picker).
 */
import { useState } from "react";
import { ChevronRight, UserPlus } from "lucide-react";
import type { MvSong } from "../mv/format";
import type { MvStage } from "../mv/MvStage";
import { PJSK_ORIGINAL } from "../mv/pjskPerformer";
import type { CostumeCatalog } from "../vendor/hasu/live/wardrobe";
import { characterOf } from "../vendor/hasu/live/wardrobe";
import { CostumePicker, MemberIcon } from "./CostumePicker";
import { useI18n } from "./i18n";
import { costumeThumb, pjskCharIcon, unitByTag, unitIcon, unitOfCharacter, type SongMeta, type SongMetaFile } from "./data";

/** The song's unit by its music tags, as the game files it: a unit's song, else VIRTUAL SINGER, else none (Other). */
export function songUnit(meta: SongMeta | undefined) {
  const tags = meta?.tags ?? [];
  return unitByTag.get(tags.find((t) => t !== "vocaloid" && unitByTag.has(t)) ?? "") ?? (tags.includes("vocaloid") ? unitByTag.get("vocaloid")! : null);
}

function Singers({ singers }: { singers: ["g" | "o", number][] }) {
  const { pjskName, outsideName } = useI18n();
  return (
    <span className="flex items-center -space-x-1.5">
      {singers.map(([k, id]) =>
        k === "g" ? (
          <img key={`g${id}`} src={pjskCharIcon(id)} alt={pjskName(id)} title={pjskName(id)} className="h-6 w-6 rounded-full ring-2 ring-slate-900" />
        ) : (
          <span key={`o${id}`} title={outsideName(id)} className="flex h-6 w-6 items-center justify-center rounded-full bg-slate-700 text-[9px] ring-2 ring-slate-900">
            {outsideName(id).slice(0, 2)}
          </span>
        ),
      )}
    </span>
  );
}

export function NowPlaying({ song, meta, metaFile, vocal, setVocal, cast, setSlot, catalog, stage, slotState, jacket }: {
  song: MvSong;
  meta: SongMeta | undefined;
  metaFile: SongMetaFile | null;
  vocal: string;
  setVocal: (ab: string) => void;
  cast: Map<number, string>;
  setSlot: (position: number, costume: string | null) => void;
  catalog: CostumeCatalog | null;
  stage: MvStage | null;
  slotState: Record<number, string>;
  jacket: string;
}) {
  const i18n = useI18n();
  const { t, pjskName, hasuName } = i18n;
  const [picking, setPicking] = useState<number | null>(null);
  const unit = songUnit(meta);
  const credits = i18n.credits(meta);
  const title = i18n.songTitle(song, meta);
  const subtitle = i18n.songSubtitle(song, meta);
  const vocals = song.vocals.map((v) => ({ ...v, meta: meta?.vocals.find((m) => m.ab === v.ab) }));
  const dancers = [...song.dancers].sort((a, b) => a.position - b.position);
  const pickingDancer = dancers.find((d) => d.position === picking);

  return (
    <div className="space-y-4 p-4">
      <div className="flex gap-3">
        <img src={jacket} alt="" className="h-20 w-20 shrink-0 rounded-md shadow-lg ring-1 ring-white/10" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            {unit && <img src={unitIcon(unit)} alt="" className="h-5 w-5" />}
            <span className="truncate text-[11px] uppercase tracking-wide text-slate-400">{unit ? i18n.unitName(unit) : t("other")}</span>
          </div>
          <div className="truncate text-lg font-semibold leading-tight">{title}</div>
          {subtitle && <div className="truncate text-xs text-slate-400">{subtitle}</div>}
          {credits && <div className="mt-0.5 truncate text-[11px] text-slate-500" title={credits}>{credits}</div>}
        </div>
      </div>

      {vocals.length > 0 && (
        <section>
          <h3 className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-slate-500">{t("vocals")}</h3>
          <div className="space-y-1">
            {vocals.map((v) => (
              <button
                key={v.ab}
                onClick={() => setVocal(v.ab)}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm ring-1 transition ${v.ab === vocal ? "bg-amber-500/10 ring-amber-400" : "bg-slate-900 ring-slate-800 hover:ring-slate-600"}`}
              >
                <span className="flex-1 truncate">{i18n.vocalLabel({ type: v.type, caption: v.meta?.caption, captionEn: v.meta?.captionEn })}</span>
                {v.meta && <Singers singers={v.meta.singers} />}
              </button>
            ))}
          </div>
        </section>
      )}

      <section>
        <h3 className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-slate-500">{t("performers")}</h3>
        <div className="space-y-1.5">
          {dancers.map((d) => {
            const worn = cast.get(d.position) ?? null;
            const original = worn === PJSK_ORIGINAL;
            const member = worn && !original ? characterOf(worn) : null;
            const c = worn ? catalog?.costumes.find((x) => x.id === worn) : null;
            const loading = slotState[d.position]?.startsWith("loading");
            const pu = unitOfCharacter(d.characterId);
            return (
              <button
                key={d.position}
                disabled={!catalog || !stage}
                onClick={() => setPicking(d.position)}
                className="group flex w-full items-center gap-2.5 rounded-md bg-slate-900 p-1.5 pr-2 text-left ring-1 ring-slate-800 transition hover:ring-slate-600"
                title={i18n.lang === "en" ? `Position ${d.position}: ${pjskName(d.characterId)}'s part. Click to choose who dances it.` : `ポジション${d.position}：${pjskName(d.characterId)}のパート（クリックで変更）`}
              >
                <div className="relative shrink-0">
                  <img src={pjskCharIcon(d.characterId)} alt="" className="h-9 w-9 rounded-full" style={{ boxShadow: `0 0 0 2px ${pu.color}` }} />
                  <span className="absolute -bottom-1 -left-1 rounded bg-slate-950 px-1 text-[9px] font-semibold text-slate-300 ring-1 ring-slate-700">{d.position}</span>
                </div>
                <ChevronRight size={14} className="shrink-0 text-slate-600" />
                {member && c ? (
                  <>
                    <div className="relative h-11 w-8 shrink-0 overflow-hidden rounded bg-[#1c2230]">
                      {c.thumb && <img src={costumeThumb(c.id)} alt="" className="h-full w-full object-cover" />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-sm font-medium">
                        <MemberIcon cid={member} size={16} />
                        {hasuName(member)}
                      </div>
                      <div className="truncate text-[11px] text-slate-400">{catalog && i18n.costumeName(c, catalog).name}</div>
                    </div>
                  </>
                ) : original ? (
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">{pjskName(d.characterId)}</div>
                    <div className="truncate text-[11px] text-slate-400">{t("originalHint")}</div>
                  </div>
                ) : (
                  <div className="flex flex-1 items-center gap-1.5 text-sm text-slate-500">
                    <UserPlus size={16} /> {t("nobody")}
                  </div>
                )}
                {loading && <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-slate-500 border-t-transparent" />}
              </button>
            );
          })}
        </div>
      </section>

      <p className="text-[10px] leading-snug text-slate-600 wide:hidden">{t("credits")}</p>

      {picking !== null && pickingDancer && catalog && stage && (
        <CostumePicker
          title={i18n.lang === "en" ? `Position ${picking} · ${pjskName(pickingDancer.characterId)}'s part` : `ポジション${picking}・${pjskName(pickingDancer.characterId)}のパート`}
          pjskCharacter={pickingDancer.characterId}
          original={stage.hasOriginal(picking)}
          worn={cast.get(picking) ?? null}
          catalog={catalog}
          stage={stage}
          onClose={() => setPicking(null)}
          onWear={(costume) => setSlot(picking, costume)}
        />
      )}
    </div>
  );
}
