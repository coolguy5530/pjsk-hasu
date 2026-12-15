import { useEffect, useRef, useState } from "react";
import { Camera, Layers, Loader2, Pause, Play, Video } from "lucide-react";
import { MvStage, type CameraMode, type LoadReport } from "./mv/MvStage";
import { CleistaSource } from "./mv/source";
import type { MvIndex, MvSong } from "./mv/format";
import { loadCostumeCatalog, type CostumeCatalog } from "./vendor/hasu/live/wardrobe";
import { defaultCast, parseCast, writeCast } from "./cast";
import { NowPlaying } from "./ui/NowPlaying";
import { SongBrowser } from "./ui/SongBrowser";
import { LangSwitch, useI18n } from "./ui/i18n";
import { LoadPanel } from "./ui/LoadPanel";

const source = new CleistaSource();

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

function setQuery(params: Record<string, string | null>) {
  const url = new URL(window.location.href);
  for (const [k, v] of Object.entries(params)) {
    if (v) url.searchParams.set(k, v);
    else url.searchParams.delete(k);
  }
  window.history.replaceState(null, "", url);
}

export default function App() {
  const stageRef = useRef<HTMLDivElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [stage, setStage] = useState<MvStage | null>(null);
  const [index, setIndex] = useState<MvIndex | null>(null);
  const [catalog, setCatalog] = useState<CostumeCatalog | null>(null);
  const [song, setSong] = useState<MvSong | null>(null);
  const [vocal, setVocal] = useState<string>("");
  const [cast, setCast] = useState<Map<number, string>>(new Map());
  const [slotState, setSlotState] = useState<Record<number, string>>({});
  const [load, setLoad] = useState<LoadReport | null>(null);
  const [audioLoad, setAudioLoad] = useState<{ buffered: number; duration: number } | null>(null);
  const [buffering, setBuffering] = useState(false);
  /** the user picked the song (a gesture): start it once it's loaded */
  const autoplay = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [cameraMode, setCameraMode] = useState<CameraMode>("mv");
  const [showStage, setShowStage] = useState(true);
  const [stageState, setStageState] = useState<"loading" | "ready" | "none" | "error">("none");
  const i18n = useI18n();
  const { t, meta: metaFile } = i18n;
  const [tab, setTab] = useState<"now" | "songs">(new URLSearchParams(location.search).get("mv") ? "now" : "songs");

  useEffect(() => {
    const s = new MvStage(stageRef.current!, source);
    s.onStageChange = setStageState;
    s.onSlotChange = (pos, state, message) => setSlotState((x) => ({ ...x, [pos]: message ? `${state}: ${message}` : state }));
    setStage(s);
    return () => s.dispose();
  }, []);

  useEffect(() => {
    Promise.all([source.index(), loadCostumeCatalog()])
      .then(([i, c]) => {
        setIndex(i);
        setCatalog(c);
      })
      .catch((e) => setError(String(e)));
  }, []);

  // The clock: the audio's time while it plays; while paused, where the user last put it (phones load no
  // audio before a tap, so a seek or ?t= can't go to the audio element yet; play() carries it over).
  const clock = useRef(Number(new URLSearchParams(location.search).get("t")) || 0);
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const a = audioRef.current;
      if (!a || !stage || stage.capturing) return;
      if (!a.paused) clock.current = a.currentTime;
      stage.update(clock.current);
      stage.frame();
      setTime(clock.current);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [stage]);

  const seek = (t: number) => {
    clock.current = t;
    const a = audioRef.current;
    if (a && a.readyState >= 1) a.currentTime = t;
  };

  function pick(s: MvSong, c = catalog, v: string | null = null, c0: Map<number, string> | null = null, play = false) {
    if (!c || !stage) return;
    const next = c0 ?? defaultCast(s, c);
    const voc = v && s.vocals.some((x) => x.ab === v) ? v : s.vocal;
    setSong(s);
    setVocal(voc);
    setCast(next);
    setSlotState({});
    setError(null);
    audioRef.current?.pause();
    setQuery({ mv: String(s.musicId), vocal: voc === s.vocal ? null : voc, cast: writeCast(next, s) || null });
    autoplay.current = play;
    stage
      .load(s, next, setLoad)
      .then((ready) => {
        if (!ready) return;
        setLoad(null);
        // start it, like the game (a URL load has no gesture: the browser may refuse, and the play button waits)
        if (autoplay.current) {
          const a = audioRef.current;
          if (a?.paused) {
            if (a.readyState >= 1 && Math.abs(a.currentTime - clock.current) > 0.05) a.currentTime = clock.current;
            a.play().catch(() => {});
          }
        }
      })
      .catch((e) => setError(String(e)));
  }

  // pick() needs the stage; the URL's song waits for it
  useEffect(() => {
    if (!stage || !index || !catalog || song) return;
    const params = new URLSearchParams(location.search);
    const initial = index.songs.find((x) => x.musicId === Number(params.get("mv")));
    if (initial) pick(initial, catalog, params.get("vocal"), parseCast(params.get("cast"), initial));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, index, catalog]);

  function setSlot(position: number, costume: string | null) {
    if (!song) return;
    const next = new Map(cast);
    if (costume) next.set(position, costume);
    else next.delete(position);
    // a male position between a member and the MV's own dancer takes other clips: load the song again
    if (stage?.needsReload(position, costume)) return pick(song, catalog, vocal, next);
    setCast(next);
    setQuery({ cast: writeCast(next, song) || null });
    void stage?.setCostume(position, costume);
  }

  const toggle = () => {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) {
      if (Math.abs(a.currentTime - clock.current) > 0.05) a.currentTime = clock.current;
      void a.play();
    } else a.pause();
  };

  return (
    <div className="flex h-full flex-col wide:flex-row">
      <div className="relative aspect-video max-h-[42vh] w-full shrink-0 bg-black wide:aspect-auto wide:max-h-none wide:w-auto wide:flex-1">
        <div ref={stageRef} className="absolute inset-0" />
        {load && <LoadPanel report={load} audio={audioLoad} onSkip={() => stage?.skip()} />}
        {buffering && playing && !load && (
          <div className="pointer-events-none absolute left-1/2 top-3 flex -translate-x-1/2 items-center gap-2 rounded-full bg-black/70 px-3 py-1 text-xs">
            <Loader2 className="h-3 w-3 animate-spin" /> {t("buffering")}
          </div>
        )}
        {error && !load && <div className="absolute inset-x-3 top-3 rounded bg-red-900/80 p-2 text-xs">{error}</div>}
        <div className="absolute inset-x-0 bottom-0 flex items-center gap-3 bg-gradient-to-t from-black/80 to-transparent p-3">
          <button onClick={toggle} disabled={!song} className="rounded-full bg-white/15 p-2 hover:bg-white/25 disabled:opacity-40">
            {playing ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}
          </button>
          <span className="w-24 text-xs tabular-nums">{fmt(time)} / {fmt(duration || song?.duration || 0)}</span>
          <input
            type="range" min={0} max={duration || song?.duration || 1} step={0.01} value={time} className="flex-1"
            onChange={(e) => seek(Number(e.target.value))}
          />
          <button
            onClick={() => {
              setShowStage(!showStage);
              stage?.setShowStage(!showStage);
            }}
            disabled={stageState === "none" || stageState === "error"}
            title={stageState === "none" || stageState === "error" ? t("stageNone") : showStage ? t("stageOn") : t("stageOff")}
            className={`relative rounded-full p-2 hover:bg-white/25 disabled:opacity-40 ${showStage && stageState === "ready" ? "bg-white/25" : "bg-white/10"}`}
          >
            <Layers className="h-5 w-5" />
            {stageState === "loading" && <Loader2 className="absolute -right-1 -top-1 h-3 w-3 animate-spin" />}
          </button>
          <button
            onClick={() => {
              const m = cameraMode === "mv" ? "free" : "mv";
              setCameraMode(m);
              stage?.setCameraMode(m);
            }}
            title={cameraMode === "mv" ? t("mvCamera") : t("freeCamera")}
            className="rounded-full bg-white/15 p-2 hover:bg-white/25"
          >
            {cameraMode === "mv" ? <Video className="h-5 w-5" /> : <Camera className="h-5 w-5" />}
          </button>
        </div>
        <audio
          ref={audioRef}
          crossOrigin="anonymous"
          src={song ? source.audioUrl(vocal) : undefined}
          preload="auto"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onWaiting={() => setBuffering(true)}
          onPlaying={() => setBuffering(false)}
          onCanPlay={() => setBuffering(false)}
          onProgress={(e) => {
            const a = e.currentTarget;
            const end = a.buffered.length ? a.buffered.end(a.buffered.length - 1) : 0;
            setAudioLoad(Number.isFinite(a.duration) ? { buffered: end, duration: a.duration } : null);
          }}
          onLoadedMetadata={(e) => {
            setDuration(e.currentTarget.duration);
            e.currentTarget.currentTime = clock.current;
          }}
        />
      </div>

      <aside className="flex min-h-0 flex-1 flex-col overflow-hidden border-slate-800 bg-slate-950 text-slate-200 wide:w-[26rem] wide:flex-none wide:border-l">
        <nav className="flex items-center border-b border-slate-800 pr-2 text-sm">
          {(["now", "songs"] as const).map((tb) => (
            <button
              key={tb}
              onClick={() => setTab(tb)}
              disabled={tb === "now" && !song}
              className={`flex-1 border-b-2 px-3 py-2.5 font-medium transition disabled:opacity-40 ${tab === tb ? "border-amber-400 text-white" : "border-transparent text-slate-400 hover:text-white"}`}
            >
              {tb === "now" ? t("nowPlaying") : `${t("songs")}${index ? ` (${index.songs.length})` : ""}`}
            </button>
          ))}
          <LangSwitch />
        </nav>
        {tab === "now" && song ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <NowPlaying
              song={song}
              meta={metaFile?.songs[String(song.musicId)]}
              metaFile={metaFile}
              vocal={vocal}
              setVocal={(ab) => {
                setVocal(ab);
                setQuery({ vocal: ab === song.vocal ? null : ab });
              }}
              cast={cast}
              setSlot={setSlot}
              catalog={catalog}
              stage={stage}
              slotState={slotState}
              jacket={source.jacketUrl(song)}
            />
          </div>
        ) : (
          <SongBrowser
            songs={index?.songs ?? []}
            metaFile={metaFile}
            current={song?.musicId ?? null}
            jacketUrl={(s) => source.jacketUrl(s)}
            onPick={(s) => {
              seek(0);
              pick(s, catalog, null, null, true);
              setTab("now");
            }}
          />
        )}
        <footer className="hidden border-t border-slate-800 px-3 py-2 text-[10px] leading-snug text-slate-500 wide:block">{t("credits")}</footer>
      </aside>
    </div>
  );
}
