/**
 * The loading panel over the stage: one row per step MvStage.load reports (MV data with its bytes, dancers,
 * stage, props, graphics warm-up), the audio's buffered seconds, which step has stalled, and Skip, after
 * pjsk.cleista.cc's player. The song starts when it's done, so nothing appears mid-song with a freeze.
 */
import { AlertTriangle, Check, Loader2, Minus, SkipForward } from "lucide-react";
import type { LoadReport, LoadRow, LoadRowKey } from "../mv/MvStage";
import { useI18n, type StringKey } from "./i18n";

const LABEL: Record<LoadRowKey, StringKey> = {
  data: "loadData", dancers: "loadDancers", stage: "loadStage", props: "loadProps", gpu: "loadGpu",
};

const mb = (n: number) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;

function fraction(r: LoadRow): number | null {
  if (r.state === "done" || r.state === "none" || r.state === "skipped") return 1;
  if (r.bytesTotal && r.bytes !== undefined) return Math.min(1, r.bytes / r.bytesTotal);
  if (r.total) return Math.min(1, (r.done ?? 0) / r.total);
  return null;
}

export function LoadPanel({ report, audio, onSkip }: {
  report: LoadReport;
  /** buffered / total seconds of the song's audio, when it's loading */
  audio: { buffered: number; duration: number } | null;
  onSkip: () => void;
}) {
  const { t } = useI18n();
  const rows = report.rows.filter((r) => r.state !== "waiting" || r.key === "dancers" || r.key === "data");
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]">
      <div className="w-full max-w-sm rounded-lg border border-slate-700 bg-slate-950/95 p-4 text-sm text-slate-200 shadow-2xl">
        <div className="mb-3 flex items-center gap-2 font-medium">
          {report.phase === "failed" ? <AlertTriangle size={16} className="text-red-400" /> : <Loader2 size={16} className="animate-spin text-amber-300" />}
          {report.phase === "failed" ? t("loadFailed") : t("loading")}
        </div>
        <ul className="space-y-2">
          {rows.map((r) => {
            const f = fraction(r);
            const detail =
              r.state === "none" ? t("loadNone")
                : r.state === "skipped" ? t("loadSkipped")
                  : r.state === "failed" ? t("loadFailedRow")
                    : r.bytesTotal ? `${mb(r.bytes ?? 0)} / ${mb(r.bytesTotal)}`
                      : r.total ? `${r.done ?? 0} / ${r.total}` : "";
            return (
              <li key={r.key}>
                <div className="flex items-center gap-2 text-xs">
                  <span className="w-4 shrink-0">
                    {r.state === "done" ? <Check size={14} className="text-emerald-400" />
                      : r.state === "active" ? <Loader2 size={14} className="animate-spin text-amber-300" />
                        : r.state === "failed" ? <AlertTriangle size={14} className="text-red-400" />
                          : <Minus size={14} className="text-slate-600" />}
                  </span>
                  <span className={`flex-1 ${report.stalled === r.key ? "text-amber-300" : ""}`}>{t(LABEL[r.key])}</span>
                  <span className="tabular-nums text-slate-400">{detail}</span>
                </div>
                {r.state === "active" && (
                  <div className="ml-6 mt-1 h-1 overflow-hidden rounded bg-slate-800">
                    <div
                      className={`h-full rounded bg-amber-400 transition-[width] duration-300 ${f === null ? "w-1/3 animate-pulse" : ""}`}
                      style={f === null ? undefined : { width: `${Math.max(3, f * 100)}%` }}
                    />
                  </div>
                )}
              </li>
            );
          })}
          {audio && audio.duration > 0 && (
            <li className="flex items-center gap-2 text-xs">
              <span className="w-4 shrink-0">
                {audio.buffered >= audio.duration - 0.5 ? <Check size={14} className="text-emerald-400" /> : <Loader2 size={14} className="animate-spin text-amber-300" />}
              </span>
              <span className="flex-1">{t("loadAudio")}</span>
              <span className="tabular-nums text-slate-400">{Math.floor(audio.buffered)} / {Math.ceil(audio.duration)} s</span>
            </li>
          )}
        </ul>
        {report.stalled && report.phase === "loading" && (
          <p className="mt-3 rounded bg-amber-500/10 px-2 py-1.5 text-xs text-amber-200">
            {t("loadStalled").replace("{0}", t(LABEL[report.stalled]))}
          </p>
        )}
        {report.error && <p className="mt-3 break-words rounded bg-red-500/10 px-2 py-1.5 text-xs text-red-200">{report.error}</p>}
        {report.phase === "loading" && report.rows.find((r) => r.key === "data")?.state === "done" && (
          <button onClick={onSkip} className="mt-3 flex items-center gap-1.5 text-xs text-slate-400 hover:text-white" title={t("skipHint")}>
            <SkipForward size={13} /> {t("skip")}
          </button>
        )}
      </div>
    </div>
  );
}
