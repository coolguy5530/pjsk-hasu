/**
 * Who dances a position and in what: hasu-web-reader's costume picker (src/live/CastEditor.tsx CostumePicker,
 * laid out like Project Sekai's costume screen): the picked costume posing in a preview on the left (the
 * vendored costumePreview.ts, drawing with the stage's renderer), the members as chips and a grid of the
 * shown member's costumes, one tile per series with its hairstyles in a balloon. A click previews; Wear
 * (or a double-click) puts it on and closes.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Loader2, Shirt, UserX, X } from "lucide-react";
import { CostumePreview } from "../vendor/hasu/live/costumePreview";
import { isTouch } from "../vendor/hasu/live/LiveStage";
import { characterOf, type CatalogCostume, type CostumeCatalog } from "../vendor/hasu/live/wardrobe";
import type { MvStage } from "../mv/MvStage";
import { PJSK_ORIGINAL } from "../mv/pjskPerformer";
import { HASU_UNITS, costumeThumb, hasuColor, hasuFaceIcon, pjskCharIcon } from "./data";
import { useI18n } from "./i18n";

export function MemberIcon({ cid, size = 20, className = "" }: { cid: number; size?: number; className?: string }) {
  return (
    <img
      src={hasuFaceIcon(cid, size > 48 ? 128 : 64)}
      alt=""
      width={size}
      height={size}
      className={`shrink-0 rounded-full object-cover ${className}`}
      style={{ background: hasuColor(cid), boxShadow: `0 0 0 2px ${hasuColor(cid)}` }}
    />
  );
}

/** Closes on Escape and on a pointer down outside `ref`. */
function useDismiss(open: boolean, ref: React.RefObject<HTMLElement | null>, close: () => void) {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && closeRef.current();
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      closeRef.current();
    };
    document.addEventListener("pointerdown", down);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", down);
      window.removeEventListener("keydown", key, true);
    };
  }, [open, ref]);
}

const MEMBERS = HASU_UNITS.flatMap((u) => u.members);

export function CostumePicker({ title, pjskCharacter, original, worn, catalog, stage, onClose, onWear }: {
  /** "#2 · Kohane's part" */
  title: string;
  /** the position's PJSK character (the Original tile) */
  pjskCharacter: number;
  /** whether the MV names parts for its own dancer here (the Original tile is offered) */
  original: boolean;
  worn: string | null;
  catalog: CostumeCatalog;
  stage: MvStage;
  onClose: () => void;
  /** null = nobody in this position, PJSK_ORIGINAL = the MV's own dancer */
  onWear: (costume: string | null) => void;
}) {
  const i18n = useI18n();
  const { t, hasuName } = i18n;
  const costumeName = i18n.costumeName;
  const panelRef = useRef<HTMLDivElement>(null);
  useDismiss(true, panelRef, onClose);
  const [draft, setDraft] = useState<string | null>(worn);
  const [member, setMember] = useState<number>(worn && worn !== PJSK_ORIGINAL ? characterOf(worn) : MEMBERS[0]);
  /** a member's costume (not nobody, not the original dancer) */
  const costumeDraft = draft && draft !== PJSK_ORIGINAL ? draft : null;
  const [balloon, setBalloon] = useState<number | null>(null);
  useEffect(() => setBalloon(null), [member]);
  const tileRefs = useRef(new Map<number, HTMLButtonElement>());
  const changed = draft !== worn;
  const wear = (c = draft) => {
    if (c !== worn) onWear(c);
    onClose();
  };

  /**
   * Her costumes, one tile per series with its hairstyles inside: what can be worn first, and of those the stage
   * costumes (series 3xxx) first, this being a dance site.
   */
  const groups = useMemo(() => {
    const out = catalog.costumes.filter((c) => c.characterId === member);
    const stageFirst = (c: CatalogCostume) => (String(c.seriesId).startsWith("3") ? 0 : 1);
    out.sort((a, b) => Number(b.exported) - Number(a.exported) || stageFirst(a) - stageFirst(b) || a.seriesId - b.seriesId || a.hair - b.hair);
    const bySeries = new Map<number, CatalogCostume[]>();
    for (const c of out) bySeries.set(c.seriesId, [...(bySeries.get(c.seriesId) ?? []), c]);
    return [...bySeries.values()];
  }, [catalog, member]);
  /** Her usual hairstyle (masterdata 髪型, numbered per character): tiles say so only when they differ. */
  const usualHair = useMemo(() => {
    const count = new Map<number, number>();
    for (const g of groups) for (const c of g) count.set(c.hair, (count.get(c.hair) ?? 0) + 1);
    return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 1;
  }, [groups]);

  const draftCostume = costumeDraft ? catalog.costumes.find((c) => c.id === costumeDraft) : null;
  const card = "group relative flex flex-col overflow-hidden rounded-md text-left ring-1 transition";
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 backdrop-blur-sm">
      <div ref={panelRef} role="dialog" aria-modal="true" aria-label="Costume picker" className="flex h-[min(52rem,100%)] w-full max-w-6xl flex-col rounded-lg border border-slate-700 bg-slate-950 text-slate-200 shadow-2xl">
        <div className="flex items-center gap-2 border-b border-slate-800 px-4 py-2.5">
          <Shirt size={16} className="text-amber-300" />
          <div className="flex-1 font-medium">{title}</div>
          <button onClick={onClose} className="text-slate-400 hover:text-white" title={t("close")}>
            <X size={18} />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <PreviewPane
            stage={stage}
            worn={costumeDraft}
            tint={costumeDraft ? hasuColor(characterOf(costumeDraft)) : undefined}
            cover={draft === PJSK_ORIGINAL ? (
              <>
                <img src={pjskCharIcon(pjskCharacter)} alt="" className="h-16 w-16 rounded-full" />
                <span className="text-sm text-slate-300">{t("originalHint")}</span>
              </>
            ) : null}
          />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex gap-3 overflow-x-auto border-b border-slate-800 px-3 py-2 text-xs sm:flex-wrap sm:px-4">
              {HASU_UNITS.map((u) => (
                <div key={u.name} className="flex shrink-0 items-center gap-1">
                  <span className="mr-0.5 hidden text-[10px] uppercase tracking-wide text-slate-500 lg:inline">{i18n.hasuUnitName(u.name)}</span>
                  {u.members.map((cid) => (
                    <button
                      key={cid}
                      onClick={() => setMember(cid)}
                      className={`flex shrink-0 items-center gap-1.5 rounded-full py-0.5 pl-0.5 pr-2.5 ring-1 ${cid === member ? "bg-slate-800 text-white ring-slate-500" : "text-slate-400 ring-slate-800 hover:text-white"}`}
                    >
                      <MemberIcon cid={cid} size={22} />
                      {hasuName(cid)}
                    </button>
                  ))}
                </div>
              ))}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
              <div
                className="relative grid grid-cols-3 gap-2 sm:grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] sm:gap-3"
                onPointerDown={(e) => {
                  const el = e.target as HTMLElement;
                  if (!el.closest("[data-balloon]") && !el.closest("[data-tile]")) setBalloon(null);
                }}
              >
                <button
                  onClick={() => setDraft(null)}
                  onDoubleClick={() => wear(null)}
                  className={`${card} items-center justify-center gap-1 p-3 ${!draft ? "bg-amber-500/10 ring-2 ring-amber-400" : "bg-slate-900 ring-slate-800 hover:ring-slate-500"}`}
                >
                  <UserX size={22} className="text-slate-500" />
                  <span className="text-sm font-medium">{t("nobody")}</span>
                  <span className="text-center text-[11px] text-slate-400">{t("leaveEmpty")}</span>
                </button>
                {original && (
                  <button
                    onClick={() => setDraft(PJSK_ORIGINAL)}
                    onDoubleClick={() => wear(PJSK_ORIGINAL)}
                    className={`${card} items-center justify-center gap-1 p-3 ${draft === PJSK_ORIGINAL ? "bg-amber-500/10 ring-2 ring-amber-400" : "bg-slate-900 ring-slate-800 hover:ring-slate-500"}`}
                  >
                    <img src={pjskCharIcon(pjskCharacter)} alt="" className="h-8 w-8 rounded-full" />
                    <span className="text-sm font-medium">{t("original")}</span>
                    <span className="text-center text-[11px] text-slate-400">{t("originalHint")}</span>
                  </button>
                )}
                {groups.map((group) => {
                  const series = group[0].seriesId;
                  const wearable = group.filter((c) => c.exported);
                  const c = group.find((x) => x.id === draft) ?? group.find((x) => x.id === worn) ?? wearable[0] ?? group[0];
                  const { name: label } = costumeName(c, catalog);
                  const { detail } = costumeName(c, catalog);
                  const selected = group.some((x) => x.id === draft);
                  return (
                    <button
                      key={series}
                      ref={(el) => (el ? tileRefs.current.set(series, el) : tileRefs.current.delete(series))}
                      data-tile
                      disabled={!c.exported}
                      onClick={() => {
                        setDraft(c.id);
                        setBalloon(wearable.length > 1 && balloon !== series ? series : null);
                      }}
                      onDoubleClick={() => wear(c.id)}
                      title={`${c.nameJa} (${c.id})\n${t("doubleClickToWear")}`}
                      className={`${card} ${selected ? "bg-amber-500/10 ring-2 ring-amber-400" : c.exported ? "bg-slate-900 ring-slate-800 hover:ring-slate-500" : "cursor-not-allowed bg-slate-900/40 ring-slate-900"}`}
                    >
                      <div className="relative aspect-[3/4] w-full bg-[#1c2230]">
                        {c.thumb ? (
                          <img src={costumeThumb(c.id)} alt="" loading="lazy" className={`h-full w-full object-cover ${c.exported ? "" : "opacity-30 grayscale"}`} />
                        ) : (
                          <div className="flex h-full items-center justify-center text-slate-700"><Shirt size={36} /></div>
                        )}
                        {!c.exported && (
                          <span className="absolute inset-x-0 bottom-1 text-center text-[10px] uppercase tracking-wide text-slate-500">{t("notExported")}</span>
                        )}
                        {group.some((x) => x.id === worn) && (
                          <span className="absolute right-1 top-1 rounded bg-amber-400 px-1 text-[10px] font-medium uppercase tracking-wide text-slate-950">{t("wearing")}</span>
                        )}
                        {c.hair !== usualHair && (
                          <span className="absolute bottom-1 left-1 rounded bg-sky-500/85 px-1 text-[10px] font-medium text-white" title="Not her usual hairstyle (masterdata 髪型)">
                            {t("hairstyle")} {c.hair}
                          </span>
                        )}
                        {wearable.length > 1 && (
                          <span className="absolute bottom-1 right-1 rounded bg-slate-950/85 px-1 text-[10px] text-slate-200">{wearable.length}<span className="hidden sm:inline"> {t("hairstyles")}</span> ▾</span>
                        )}
                      </div>
                      <div className="px-2 py-1.5">
                        <div className={`truncate text-xs font-medium ${c.exported ? "" : "text-slate-500"}`}>{label}</div>
                        {detail && <div className="hidden truncate text-[10px] text-slate-500 sm:block" title={detail}>{detail}</div>}
                      </div>
                    </button>
                  );
                })}
                {balloon !== null && (() => {
                  const group = groups.find((g) => g[0].seriesId === balloon);
                  const tile = tileRefs.current.get(balloon);
                  if (!group || !tile) return null;
                  return (
                    <div
                      data-balloon
                      className="absolute z-10 flex max-w-full gap-2 overflow-x-auto rounded-lg bg-slate-800 p-2 shadow-xl ring-1 ring-slate-600"
                      style={{
                        top: tile.offsetTop + tile.offsetHeight + 6,
                        left: Math.max(0, Math.min(tile.offsetLeft, ((tile.offsetParent as HTMLElement | null)?.clientWidth ?? 0) - (group.length * 88 + 16))),
                      }}
                    >
                      {group.map((v) => (
                        <button
                          key={v.id}
                          disabled={!v.exported}
                          onClick={() => {
                            setDraft(v.id);
                            setBalloon(null);
                          }}
                          onDoubleClick={() => wear(v.id)}
                          title={`${v.nameJa} (${v.id})`}
                          className={`flex w-20 shrink-0 flex-col overflow-hidden rounded ring-1 ${v.id === draft ? "ring-2 ring-amber-400" : v.exported ? "ring-slate-700 hover:ring-slate-400" : "cursor-not-allowed opacity-40 ring-slate-800"}`}
                        >
                          <div className="aspect-[3/4] w-full bg-[#1c2230]">
                            {v.thumb && <img src={costumeThumb(v.id)} alt="" className="h-full w-full object-cover" />}
                          </div>
                          <span className="bg-slate-900 py-0.5 text-center text-[10px]">{t("hairstyle")} {v.hair}</span>
                        </button>
                      ))}
                    </div>
                  );
                })()}
              </div>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 border-t border-slate-800 px-3 py-2.5 text-xs sm:gap-3 sm:px-4">
          <div className="flex min-w-0 flex-1 items-center overflow-hidden rounded-full bg-slate-900 ring-1 ring-slate-700 sm:flex-none">
            {draftCostume && <span className="bg-amber-500/20 py-1 pl-1 pr-2"><MemberIcon cid={draftCostume.characterId} size={18} /></span>}
            <span className="truncate px-2.5 py-1">
              {draftCostume ? `${hasuName(draftCostume.characterId)} · ${costumeName(draftCostume, catalog).name}` : t(draft === PJSK_ORIGINAL ? "original" : "nobody")}
            </span>
          </div>
          <div className="hidden flex-1 sm:block" />
          <button
            onClick={() => wear()}
            className="rounded bg-amber-500 px-4 py-1.5 font-medium text-slate-950 hover:bg-amber-400"
          >
            {changed ? t("wear") : t("done")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** The preview: the picked costume in her signature pose, on a glow of her colour. Drag to turn, wheel to zoom. */
function PreviewPane({ stage, worn, tint, cover }: { stage: MvStage; worn: string | null; tint: string | undefined; cover: ReactNode }) {
  const { t } = useI18n();
  const boxRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<CostumePreview | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    const preview = new CostumePreview(boxRef.current!, stage);
    preview.onStatus = setStatus;
    previewRef.current = preview;
    return () => {
      preview.dispose();
      previewRef.current = null;
    };
  }, [stage]);
  useEffect(() => {
    if (worn) void previewRef.current?.show(worn);
  }, [worn, stage]);
  useEffect(() => previewRef.current?.setTint(tint), [tint, stage]);
  return (
    <div className="relative h-52 shrink-0 overflow-hidden border-b border-slate-800 sm:h-64 md:h-auto md:w-[36%] md:border-b-0 md:border-r">
      <div ref={boxRef} className="absolute inset-0" />
      {worn && status !== "ready" && (
        <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center">
          <span className="flex items-center gap-1.5 rounded-full bg-slate-950/80 px-2.5 py-1 text-[11px] text-slate-300">
            {status === "loading" ? <><Loader2 size={12} className="animate-spin" /> {t("loadingCostume")}</> : t("costumeFailed")}
          </span>
        </div>
      )}
      <div className="pointer-events-none absolute bottom-2 right-3 text-[10px] text-slate-500">{isTouch() ? t("swipeToTurn") : t("dragToTurn")}</div>
      {/* something the preview can't show (the MV's own dancer): over the last costume */}
      {cover && <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-slate-950">{cover}</div>}
    </div>
  );
}
