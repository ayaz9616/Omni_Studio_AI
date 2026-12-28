import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BarChart3,
  Brush,
  Download,
  Eraser,
  Film,
  Image as ImageIcon,
  Loader2,
  Mic,
  Music2,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
} from "lucide-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { api, downloadAuthFile, fetchAuthBlob } from "../../api/client";
import { useAppStore } from "../../store/appStore";
import type { FileRecord, MediaItem } from "../../types";
import { ModelPicker } from "../../components/common/ModelPicker";

type StudioTab = "image" | "edit" | "video" | "audio" | "podcast" | "charts";
type ChartType = "bar" | "line" | "area" | "pie" | "scatter";

interface VoiceOption {
  id: string;
  name: string;
  locale?: string;
}

interface PodcastTurn {
  speaker: string;
  text: string;
  start_sec?: number;
}

interface ChartSpec {
  title?: string;
  chart_type?: ChartType;
  x_key?: string;
  y_keys?: string[];
  data?: Array<Record<string, string | number>>;
  summary?: string;
}

const CHART_COLORS = ["#8b5cf6", "#06b6d4", "#10b981", "#f59e0b", "#f43f5e", "#3b82f6"];

const SAMPLE_CSV = `month,revenue,expenses,profit
Jan,42000,28000,14000
Feb,48500,30100,18400
Mar,53200,31500,21700
Apr,61000,34200,26800
May,58900,33800,25100
Jun,72400,36900,35500`;

const SAMPLE_JSON = JSON.stringify(
  [
    { model: "Fast-8B", latency_ms: 190, quality: 78 },
    { model: "Balanced-32B", latency_ms: 420, quality: 88 },
    { model: "Pro-70B", latency_ms: 860, quality: 94 },
    { model: "Reasoning-X", latency_ms: 1350, quality: 97 },
  ],
  null,
  2
);

const STUDIO_TABS: Array<{ id: StudioTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: "image", label: "Image", icon: ImageIcon },
  { id: "edit", label: "Edit / Inpaint", icon: Wand2 },
  { id: "video", label: "Video", icon: Film },
  { id: "audio", label: "Audio / SFX", icon: Music2 },
  { id: "podcast", label: "Podcast", icon: Mic },
  { id: "charts", label: "Charts", icon: BarChart3 },
];

function extractList<T>(payload: unknown, keys: string[]): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    for (const k of keys) {
      if (Array.isArray(obj[k])) return obj[k] as T[];
    }
  }
  return [];
}

function normalizeVoices(payload: unknown): VoiceOption[] {
  const raw = extractList<unknown>(payload, ["voices", "items"]);
  return raw
    .map((item): VoiceOption | null => {
      if (typeof item === "string") return { id: item, name: item };
      if (!item || typeof item !== "object") return null;
      const o = item as Record<string, unknown>;
      const id = String(o.id ?? o.short_name ?? o.name ?? "");
      if (!id) return null;
      return {
        id,
        name: String(o.friendly_name ?? o.name ?? id),
        locale: o.locale ? String(o.locale) : undefined,
      };
    })
    .filter((v): v is VoiceOption => v !== null);
}

function useAuthMediaUrl(path: string | null): string {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!path) {
      setUrl("");
      return;
    }
    let revoked = false;
    let objUrl = "";
    fetchAuthBlob(path)
      .then((res) => res.blob())
      .then((blob) => {
        if (revoked) return;
        objUrl = URL.createObjectURL(blob);
        setUrl(objUrl);
      })
      .catch(() => {
        if (!revoked) setUrl("");
      });
    return () => {
      revoked = true;
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [path]);
  return url;
}

const AuthMediaPreview: React.FC<{
  mediaId: string;
  mediaType: string;
  alt: string;
  className?: string;
  audioRef?: React.RefObject<HTMLAudioElement | null>;
}> = ({ mediaId, mediaType, alt, className, audioRef }) => {
  const src = useAuthMediaUrl(`/media/${mediaId}/raw`);
  if (!src) {
    return (
      <div className="flex items-center justify-center p-4 text-xs text-zinc-500">
        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> Loading media…
      </div>
    );
  }
  if (mediaType === "image") {
    return <img src={src} alt={alt} className={className} />;
  }
  if (mediaType === "video") {
    return <video src={src} controls className={className} />;
  }
  return <audio ref={audioRef} src={src} controls className={className || "w-full"} />;
};

export function MediaStudioPage() {
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<StudioTab>("image");
  const [capabilities, setCapabilities] = useState<Record<string, unknown> | null>(null);
  const [items, setItems] = useState<MediaItem[]>([]);
  const [galleryFilter, setGalleryFilter] = useState("all");
  const [loadingGallery, setLoadingGallery] = useState(false);
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const [workspaceFiles, setWorkspaceFiles] = useState<FileRecord[]>([]);
  const [modelId, setModelId] = useState(selectedModelId || "");
  const [busy, setBusy] = useState(false);
  const [statusBanner, setStatusBanner] = useState<{ kind: "unavailable" | "error" | "info"; title: string; message: string } | null>(null);

  // Image state
  const [imgPrompt, setImgPrompt] = useState("");
  const [imgModel, setImgModel] = useState("");
  const [imgSize, setImgSize] = useState("1024x1024");
  const [imgStyle, setImgStyle] = useState("photorealistic");
  const [latestResult, setLatestResult] = useState<MediaItem | null>(null);

  // Inpaint state
  const [editFile, setEditFile] = useState<File | null>(null);
  const [editImgUrl, setEditImgUrl] = useState<string>("");
  const [editPrompt, setEditPrompt] = useState("");
  const [brushSize, setBrushSize] = useState(32);
  const [eraseMode, setEraseMode] = useState(false);
  const isDrawingRef = useRef(false);
  const imgElRef = useRef<HTMLImageElement | null>(null);
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // Video state
  const [vidPrompt, setVidPrompt] = useState("");
  const [vidModel, setVidModel] = useState("");
  const [vidDuration, setVidDuration] = useState(5);
  const [vidImageB64, setVidImageB64] = useState<string>("");

  // Audio state
  const [audPrompt, setAudPrompt] = useState("");
  const [audModel, setAudModel] = useState("");
  const [audDuration, setAudDuration] = useState(10);

  // Podcast state
  const [podTopic, setPodTopic] = useState("");
  const [podText, setPodText] = useState("");
  const [podFileIds, setPodFileIds] = useState<string[]>([]);
  const [hostAVoice, setHostAVoice] = useState("en-US-AriaNeural");
  const [hostBVoice, setHostBVoice] = useState("en-US-GuyNeural");
  const [activePodcast, setActivePodcast] = useState<MediaItem | null>(null);
  const podcastAudioRef = useRef<HTMLAudioElement | null>(null);

  // Chart state
  const [chartInput, setChartInput] = useState(SAMPLE_CSV);
  const [chartGoal, setChartGoal] = useState("Compare monthly revenue, expenses, and profit");
  const [chartSpec, setChartSpec] = useState<ChartSpec | null>(null);
  const [chartTypeOverride, setChartTypeOverride] = useState<ChartType | null>(null);
  const chartContainerRef = useRef<HTMLDivElement | null>(null);

  const notify = useCallback(
    (msg: string, type: "info" | "success" | "error" | "warning" = "info") => {
      pushToast(msg, undefined, type);
    },
    [pushToast]
  );

  const loadGallery = useCallback(async () => {
    setLoadingGallery(true);
    try {
      const res = await api.get<unknown>("/media");
      const list = extractList<MediaItem>(res, ["items", "media"]);
      setItems(list);
      const pod = list.find((i) => i.media_type === "podcast" && i.status === "completed");
      if (pod && !activePodcast) setActivePodcast(pod);
    } catch {
      // silent
    } finally {
      setLoadingGallery(false);
    }
  }, [activePodcast]);

  useEffect(() => {
    void loadGallery();
    api.get<Record<string, unknown>>("/media/capabilities").then(setCapabilities).catch(() => {});
    api
      .get<unknown>("/voice/voices")
      .then((res) => {
        const list = normalizeVoices(res);
        setVoices(list);
        if (list.length >= 1) setHostAVoice((prev) => (list.some((v) => v.id === prev) ? prev : list[0].id));
        if (list.length >= 2) setHostBVoice((prev) => (list.some((v) => v.id === prev) ? prev : list[1].id));
      })
      .catch(() => {});
    api
      .get<unknown>("/files")
      .then((res) => setWorkspaceFiles(extractList<FileRecord>(res, ["files", "items"])))
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleMediaResponse = (res: unknown, fallbackLabel: string): MediaItem | null => {
    const obj = (res && typeof res === "object" ? res : {}) as Record<string, unknown>;
    const item = ((obj.item || obj.media || obj) as MediaItem) || null;
    if (item && item.status === "unavailable") {
      const meta = (item.metadata_json || obj) as Record<string, unknown>;
      setStatusBanner({
        kind: "unavailable",
        title: `${fallbackLabel} upstream not unlocked yet`,
        message: String(
          meta.reason ||
            meta.message ||
            obj.message ||
            "Enable an image/video/audio provider or key in your FreeLLMAPI dashboard, or configure a compatible BYOK provider in Settings."
        ),
      });
    } else if (item && item.status === "failed") {
      setStatusBanner({
        kind: "error",
        title: `${fallbackLabel} failed`,
        message: String((item.metadata_json as Record<string, unknown>)?.error || obj.message || "Generation failed."),
      });
    } else {
      setStatusBanner(null);
      notify(`${fallbackLabel} completed`, "success");
    }
    if (item?.id) {
      setLatestResult(item);
      setItems((prev) => [item, ...prev.filter((i) => i.id !== item.id)]);
    }
    return item;
  };

  const handleGenerateImage = async () => {
    if (!imgPrompt.trim()) return;
    setBusy(true);
    setStatusBanner(null);
    try {
      const res = await api.post<unknown>("/media/image", {
        prompt: imgPrompt.trim(),
        model: imgModel.trim() || undefined,
        size: imgSize,
        style: imgStyle === "none" ? undefined : imgStyle,
      });
      handleMediaResponse(res, "Image generation");
    } catch (err) {
      setStatusBanner({ kind: "error", title: "Image generation error", message: err instanceof Error ? err.message : "Failed" });
    } finally {
      setBusy(false);
    }
  };

  // Inpaint canvas helpers
  const initMaskCanvas = () => {
    const img = imgElRef.current;
    const canvas = maskCanvasRef.current;
    if (!img || !canvas) return;
    canvas.width = img.naturalWidth || img.width || 800;
    canvas.height = img.naturalHeight || img.height || 600;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  };

  const getCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = maskCanvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvas.width,
      y: ((e.clientY - rect.top) / rect.height) * canvas.height,
    };
  };

  const paintAt = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = maskCanvasRef.current;
    const pt = getCanvasPoint(e);
    if (!canvas || !pt) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.save();
    ctx.globalCompositeOperation = eraseMode ? "destination-out" : "source-over";
    ctx.fillStyle = "rgba(244, 63, 94, 0.85)";
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, brushSize * (canvas.width / 800), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  const clearMask = () => {
    const canvas = maskCanvasRef.current;
    if (!canvas) return;
    canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
  };

  const handleEditImageFile = (file: File | null) => {
    if (editImgUrl) URL.revokeObjectURL(editImgUrl);
    setEditFile(file);
    setEditImgUrl(file ? URL.createObjectURL(file) : "");
  };

  const handleSubmitEdit = async () => {
    if (!editFile || !editPrompt.trim()) return;
    setBusy(true);
    setStatusBanner(null);
    try {
      const fd = new FormData();
      fd.append("image", editFile);
      fd.append("prompt", editPrompt.trim());
      if (imgModel.trim()) fd.append("model", imgModel.trim());

      const maskCanvas = maskCanvasRef.current;
      if (maskCanvas) {
        // Export standard black/white mask where painted pixels = white (edit region)
        const out = document.createElement("canvas");
        out.width = maskCanvas.width;
        out.height = maskCanvas.height;
        const octx = out.getContext("2d");
        const sctx = maskCanvas.getContext("2d");
        if (octx && sctx) {
          octx.fillStyle = "#000000";
          octx.fillRect(0, 0, out.width, out.height);
          const srcData = sctx.getImageData(0, 0, maskCanvas.width, maskCanvas.height);
          const dstData = octx.getImageData(0, 0, out.width, out.height);
          for (let i = 0; i < srcData.data.length; i += 4) {
            if (srcData.data[i + 3] > 20) {
              dstData.data[i] = 255;
              dstData.data[i + 1] = 255;
              dstData.data[i + 2] = 255;
              dstData.data[i + 3] = 255;
            }
          }
          octx.putImageData(dstData, 0, 0);
        }
        const maskBlob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, "image/png"));
        if (maskBlob) fd.append("mask", maskBlob, "mask.png");
      }

      const res = await api.upload<unknown>("/media/image/edit", fd);
      handleMediaResponse(res, "Image edit / inpaint");
    } catch (err) {
      setStatusBanner({ kind: "error", title: "Image edit error", message: err instanceof Error ? err.message : "Failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleVideoFileSelect = (file: File | null) => {
    if (!file) {
      setVidImageB64("");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setVidImageB64(String(reader.result || ""));
    reader.readAsDataURL(file);
  };

  const handleGenerateVideo = async () => {
    if (!vidPrompt.trim()) return;
    setBusy(true);
    setStatusBanner(null);
    try {
      const res = await api.post<unknown>("/media/video", {
        prompt: vidPrompt.trim(),
        model: vidModel.trim() || undefined,
        image_base64: vidImageB64 || undefined,
        duration: vidDuration,
      });
      handleMediaResponse(res, "Video generation");
    } catch (err) {
      setStatusBanner({ kind: "error", title: "Video error", message: err instanceof Error ? err.message : "Failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateAudio = async () => {
    if (!audPrompt.trim()) return;
    setBusy(true);
    setStatusBanner(null);
    try {
      const res = await api.post<unknown>("/media/audio", {
        prompt: audPrompt.trim(),
        model: audModel.trim() || undefined,
        duration: audDuration,
      });
      handleMediaResponse(res, "Audio / SFX generation");
    } catch (err) {
      setStatusBanner({ kind: "error", title: "Audio error", message: err instanceof Error ? err.message : "Failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleGeneratePodcast = async () => {
    if (!podText.trim() && podFileIds.length === 0 && !podTopic.trim()) return;
    setBusy(true);
    setStatusBanner(null);
    try {
      const res = await api.post<unknown>("/media/podcast", {
        topic: podTopic.trim() || undefined,
        text: podText.trim() || undefined,
        file_ids: podFileIds.length > 0 ? podFileIds : undefined,
        host_a_voice: hostAVoice,
        host_b_voice: hostBVoice,
        model_id: modelId || undefined,
      });
      const item = handleMediaResponse(res, "Podcast Audio Overview");
      if (item) setActivePodcast(item);
    } catch (err) {
      setStatusBanner({ kind: "error", title: "Podcast error", message: err instanceof Error ? err.message : "Failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateChart = async () => {
    if (!chartInput.trim()) return;
    setBusy(true);
    setStatusBanner(null);
    try {
      const res = await api.post<Record<string, unknown>>("/media/chart", {
        data_csv_or_json: chartInput.trim(),
        goal: chartGoal.trim() || undefined,
        model_id: modelId || undefined,
      });
      const spec = (res.chart || res.spec || res) as ChartSpec;
      setChartSpec(spec);
      setChartTypeOverride(null);
      notify("Chart generated", "success");
    } catch (err) {
      setStatusBanner({ kind: "error", title: "Chart error", message: err instanceof Error ? err.message : "Failed" });
    } finally {
      setBusy(false);
    }
  };

  const exportChart = (format: "svg" | "png" | "json") => {
    if (!chartSpec) return;
    if (format === "json") {
      const blob = new Blob([JSON.stringify(chartSpec, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "chart-spec.json";
      a.click();
      URL.revokeObjectURL(url);
      return;
    }
    const svgEl = chartContainerRef.current?.querySelector("svg");
    if (!svgEl) return;
    const svgData = new XMLSerializer().serializeToString(svgEl);
    if (format === "svg") {
      const blob = new Blob([svgData], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "chart.svg";
      a.click();
      URL.revokeObjectURL(url);
      return;
    }
    const img = new Image();
    const svgBlob = new Blob([svgData], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(svgBlob);
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = svgEl.clientWidth * 2 || 1200;
      canvas.height = svgEl.clientHeight * 2 || 700;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#09090b";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      }
      URL.revokeObjectURL(url);
      const a = document.createElement("a");
      a.href = canvas.toDataURL("image/png");
      a.download = "chart.png";
      a.click();
    };
    img.src = url;
  };

  const handleDeleteMedia = async (id: string) => {
    try {
      await api.delete(`/media/${id}`);
      setItems((prev) => prev.filter((i) => i.id !== id));
      if (activePodcast?.id === id) setActivePodcast(null);
      if (latestResult?.id === id) setLatestResult(null);
      notify("Media deleted", "info");
    } catch (err) {
      notify(err instanceof Error ? err.message : "Delete failed", "error");
    }
  };

  const activeChartType: ChartType = chartTypeOverride || chartSpec?.chart_type || "bar";
  const chartData = chartSpec?.data || [];
  const xKey = chartSpec?.x_key || (chartData[0] ? Object.keys(chartData[0])[0] : "x");
  const yKeys =
    chartSpec?.y_keys && chartSpec.y_keys.length > 0
      ? chartSpec.y_keys
      : chartData[0]
        ? Object.keys(chartData[0]).filter((k) => k !== xKey && typeof chartData[0][k] === "number")
        : [];

  const podcastTurns: PodcastTurn[] = useMemo(() => {
    const raw = (activePodcast?.metadata_json as Record<string, unknown> | undefined)?.transcript;
    if (!Array.isArray(raw)) return [];
    return raw.map((t) => {
      const o = t as Record<string, unknown>;
      return {
        speaker: String(o.speaker || o.host || "Host"),
        text: String(o.text || o.line || ""),
        start_sec: typeof o.start_sec === "number" ? o.start_sec : undefined,
      };
    });
  }, [activePodcast]);

  const filteredGallery = useMemo(() => {
    if (galleryFilter === "all") return items;
    return items.filter((i) => i.media_type === galleryFilter);
  }, [items, galleryFilter]);

  const capInfo = capabilities?.[tab === "edit" ? "image" : tab] as Record<string, unknown> | undefined;

  return (
    <div className="h-full overflow-y-auto bg-zinc-950 p-5 text-zinc-100 lg:p-7">
      <div className="mx-auto flex max-w-6xl flex-col gap-6">
        {/* Header */}
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="flex items-center gap-2.5 text-xl font-semibold text-white">
              <Sparkles className="h-5 w-5 text-fuchsia-400" />
              Generative Media Studio
            </h1>
            <p className="mt-1 text-xs text-zinc-400">
              Image generation, brush-mask inpainting, video, audio/SFX, two-host AI podcasts, and interactive Recharts.
            </p>
          </div>
          {(tab === "podcast" || tab === "charts") && <ModelPicker value={modelId} onChange={setModelId} compact />}
        </div>

        {/* Tab Strip */}
        <div className="flex gap-2 overflow-x-auto pb-1">
          {STUDIO_TABS.map((t) => {
            const Icon = t.icon;
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setTab(t.id);
                  setStatusBanner(null);
                }}
                className={`flex shrink-0 items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-medium transition ${
                  active
                    ? "border-fuchsia-500/40 bg-fuchsia-500/15 text-fuchsia-100"
                    : "border-white/10 bg-zinc-900/60 text-zinc-400 hover:border-white/20 hover:text-zinc-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>

        {/* Capability hint if backend reports unavailable */}
        {capInfo && capInfo.available === false && !statusBanner && (
          <div className="flex items-start gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-100">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
            <div>
              <p className="font-semibold">Upstream {tab} generation is currently unavailable</p>
              <p className="mt-0.5 text-amber-200/80">
                {String(
                  capInfo.reason ||
                    "Unlock an upstream image/video/audio key in your FreeLLMAPI dashboard or add a compatible provider in Settings."
                )}
              </p>
            </div>
          </div>
        )}

        {/* Active Status Banner */}
        {statusBanner && (
          <div
            className={`flex items-start gap-3 rounded-2xl border p-4 text-xs ${
              statusBanner.kind === "unavailable"
                ? "border-amber-500/30 bg-amber-500/10 text-amber-100"
                : "border-rose-500/30 bg-rose-500/10 text-rose-100"
            }`}
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <p className="font-semibold">{statusBanner.title}</p>
              <p className="mt-1 opacity-85">{statusBanner.message}</p>
              {statusBanner.kind === "unavailable" && (
                <p className="mt-1.5 text-[11px] opacity-75">
                  Tip: Open your FreeLLMAPI dashboard, enable a media provider key, then click Sync Models in Settings.
                </p>
              )}
            </div>
          </div>
        )}

        {/* Tab Workspace */}
        <section className="rounded-2xl border border-white/10 bg-zinc-900/70 p-5 shadow-lg">
          {/* IMAGE TAB */}
          {tab === "image" && (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              <div className="space-y-4 lg:col-span-5">
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-zinc-300">Image Prompt</label>
                  <textarea
                    rows={4}
                    value={imgPrompt}
                    onChange={(e) => setImgPrompt(e.target.value)}
                    placeholder="Editorial product photo of matte-black headphones on volcanic stone, dramatic rim lighting…"
                    className="w-full rounded-xl border border-white/10 bg-zinc-950 p-3 text-xs text-zinc-100 outline-none focus:border-fuchsia-500/50"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">Size</label>
                    <select
                      value={imgSize}
                      onChange={(e) => setImgSize(e.target.value)}
                      className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-200"
                    >
                      <option value="1024x1024">1024 × 1024</option>
                      <option value="1792x1024">1792 × 1024 (Wide)</option>
                      <option value="1024x1792">1024 × 1792 (Portrait)</option>
                      <option value="512x512">512 × 512</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">Style</label>
                    <select
                      value={imgStyle}
                      onChange={(e) => setImgStyle(e.target.value)}
                      className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-200"
                    >
                      <option value="photorealistic">Photorealistic</option>
                      <option value="cinematic">Cinematic</option>
                      <option value="digital-art">Digital Art</option>
                      <option value="3d-render">3D Render</option>
                      <option value="anime">Anime</option>
                      <option value="minimalist">Minimalist</option>
                      <option value="none">None</option>
                    </select>
                  </div>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">Model (optional override)</label>
                  <input
                    type="text"
                    value={imgModel}
                    onChange={(e) => setImgModel(e.target.value)}
                    placeholder="Auto-select from FreeLLMAPI"
                    className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-200"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => void handleGenerateImage()}
                  disabled={busy || !imgPrompt.trim()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-fuchsia-600 py-2.5 text-xs font-semibold text-white hover:bg-fuchsia-500 disabled:opacity-40"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ImageIcon className="h-4 w-4" />}
                  Generate Image
                </button>
              </div>
              <div className="flex min-h-[280px] items-center justify-center rounded-2xl border border-white/10 bg-zinc-950/70 p-4 lg:col-span-7">
                {latestResult && latestResult.media_type === "image" && latestResult.status === "completed" ? (
                  <AuthMediaPreview
                    mediaId={latestResult.id}
                    mediaType="image"
                    alt={latestResult.prompt}
                    className="max-h-[420px] rounded-xl object-contain"
                  />
                ) : (
                  <div className="text-center text-xs text-zinc-500">
                    <ImageIcon className="mx-auto mb-2 h-8 w-8 opacity-40" />
                    Generated artwork will preview here when an upstream image model returns real output.
                  </div>
                )}
              </div>
            </div>
          )}

          {/* EDIT / INPAINT TAB */}
          {tab === "edit" && (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              <div className="space-y-4 lg:col-span-4">
                <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-white/15 bg-zinc-950/60 p-5 text-center transition hover:border-fuchsia-500/40">
                  <Upload className="h-5 w-5 text-zinc-400" />
                  <span className="text-xs text-zinc-300">{editFile ? editFile.name : "Upload image to edit / inpaint"}</span>
                  <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => handleEditImageFile(e.target.files?.[0] || null)}
                  />
                </label>

                <div className="space-y-2 rounded-xl border border-white/10 bg-zinc-950/60 p-3">
                  <div className="flex items-center justify-between text-xs text-zinc-300">
                    <span>Brush size</span>
                    <span className="font-mono text-zinc-400">{brushSize}px</span>
                  </div>
                  <input
                    type="range"
                    min={8}
                    max={120}
                    value={brushSize}
                    onChange={(e) => setBrushSize(Number(e.target.value))}
                    className="w-full accent-rose-500"
                  />
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => setEraseMode(false)}
                      className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg border py-1.5 text-xs ${
                        !eraseMode ? "border-rose-500/40 bg-rose-500/15 text-rose-200" : "border-white/10 bg-zinc-900 text-zinc-400"
                      }`}
                    >
                      <Brush className="h-3.5 w-3.5" /> Paint Mask
                    </button>
                    <button
                      type="button"
                      onClick={() => setEraseMode(true)}
                      className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg border py-1.5 text-xs ${
                        eraseMode ? "border-cyan-500/40 bg-cyan-500/15 text-cyan-200" : "border-white/10 bg-zinc-900 text-zinc-400"
                      }`}
                    >
                      <Eraser className="h-3.5 w-3.5" /> Erase
                    </button>
                    <button
                      type="button"
                      onClick={clearMask}
                      className="rounded-lg border border-white/10 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-400 hover:text-white"
                      title="Clear mask"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-zinc-300">Edit instruction</label>
                  <textarea
                    rows={3}
                    value={editPrompt}
                    onChange={(e) => setEditPrompt(e.target.value)}
                    placeholder="Replace the masked background with warm sunset studio lighting…"
                    className="w-full rounded-xl border border-white/10 bg-zinc-950 p-3 text-xs text-zinc-100 outline-none focus:border-fuchsia-500/50"
                  />
                </div>

                <button
                  type="button"
                  onClick={() => void handleSubmitEdit()}
                  disabled={busy || !editFile || !editPrompt.trim()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-fuchsia-600 py-2.5 text-xs font-semibold text-white hover:bg-fuchsia-500 disabled:opacity-40"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wand2 className="h-4 w-4" />}
                  Apply Edit / Inpaint
                </button>
              </div>

              <div className="flex min-h-[340px] items-center justify-center rounded-2xl border border-white/10 bg-zinc-950 p-3 lg:col-span-8">
                {editImgUrl ? (
                  <div className="relative inline-block max-h-[460px] overflow-hidden rounded-xl border border-white/10">
                    <img
                      ref={imgElRef}
                      src={editImgUrl}
                      alt="Source to edit"
                      onLoad={initMaskCanvas}
                      className="block max-h-[460px] w-auto select-none object-contain"
                      draggable={false}
                    />
                    <canvas
                      ref={maskCanvasRef}
                      onPointerDown={(e) => {
                        isDrawingRef.current = true;
                        e.currentTarget.setPointerCapture(e.pointerId);
                        paintAt(e);
                      }}
                      onPointerMove={(e) => {
                        if (isDrawingRef.current) paintAt(e);
                      }}
                      onPointerUp={() => {
                        isDrawingRef.current = false;
                      }}
                      className="absolute inset-0 h-full w-full cursor-crosshair touch-none"
                    />
                  </div>
                ) : (
                  <div className="text-center text-xs text-zinc-500">
                    <Brush className="mx-auto mb-2 h-8 w-8 opacity-40" />
                    Upload an image, then brush over regions you want to edit or replace.
                  </div>
                )}
              </div>
            </div>
          )}

          {/* VIDEO TAB */}
          {tab === "video" && (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              <div className="space-y-4 lg:col-span-5">
                <textarea
                  rows={4}
                  value={vidPrompt}
                  onChange={(e) => setVidPrompt(e.target.value)}
                  placeholder="Slow aerial dolly shot over mist-covered pine mountains at golden hour, 4k cinematic…"
                  className="w-full rounded-xl border border-white/10 bg-zinc-950 p-3 text-xs text-zinc-100 outline-none focus:border-fuchsia-500/50"
                />
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">Duration (sec)</label>
                    <select
                      value={vidDuration}
                      onChange={(e) => setVidDuration(Number(e.target.value))}
                      className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-200"
                    >
                      <option value={4}>4 seconds</option>
                      <option value={5}>5 seconds</option>
                      <option value={8}>8 seconds</option>
                      <option value={10}>10 seconds</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">Model</label>
                    <input
                      value={vidModel}
                      onChange={(e) => setVidModel(e.target.value)}
                      placeholder="Auto"
                      className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-200"
                    />
                  </div>
                </div>
                <label className="flex cursor-pointer items-center justify-between rounded-xl border border-dashed border-white/15 bg-zinc-950/60 px-3 py-2.5 text-xs text-zinc-300 hover:border-fuchsia-500/40">
                  <span className="flex items-center gap-2">
                    <Upload className="h-3.5 w-3.5" />
                    {vidImageB64 ? "Reference image attached" : "Optional: Image-to-Video frame"}
                  </span>
                  <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => handleVideoFileSelect(e.target.files?.[0] || null)}
                  />
                </label>
                {vidImageB64 && (
                  <div className="relative inline-block">
                    <img src={vidImageB64} alt="Seed frame" className="max-h-24 rounded-lg border border-white/10" />
                    <button
                      type="button"
                      onClick={() => setVidImageB64("")}
                      className="absolute -right-2 -top-2 rounded-full bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-200"
                    >
                      ×
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => void handleGenerateVideo()}
                  disabled={busy || !vidPrompt.trim()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-fuchsia-600 py-2.5 text-xs font-semibold text-white hover:bg-fuchsia-500 disabled:opacity-40"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Film className="h-4 w-4" />}
                  Generate Video
                </button>
              </div>
              <div className="flex min-h-[260px] items-center justify-center rounded-2xl border border-white/10 bg-zinc-950/70 p-4 lg:col-span-7">
                {latestResult && latestResult.media_type === "video" && latestResult.status === "completed" ? (
                  <AuthMediaPreview
                    mediaId={latestResult.id}
                    mediaType="video"
                    alt={latestResult.prompt}
                    className="max-h-[380px] w-full rounded-xl"
                  />
                ) : (
                  <div className="text-center text-xs text-zinc-500">
                    <Film className="mx-auto mb-2 h-8 w-8 opacity-40" />
                    Real video output appears here when an upstream video model is configured.
                  </div>
                )}
              </div>
            </div>
          )}

          {/* AUDIO / SFX TAB */}
          {tab === "audio" && (
            <div className="space-y-4">
              <textarea
                rows={3}
                value={audPrompt}
                onChange={(e) => setAudPrompt(e.target.value)}
                placeholder="Warm ambient lo-fi synth pad with subtle vinyl crackle and distant rain…"
                className="w-full rounded-xl border border-white/10 bg-zinc-950 p-3 text-xs text-zinc-100 outline-none focus:border-fuchsia-500/50"
              />
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex items-center gap-2 text-xs text-zinc-400">
                  Duration: <span className="font-mono text-zinc-200">{audDuration}s</span>
                  <input
                    type="range"
                    min={3}
                    max={30}
                    value={audDuration}
                    onChange={(e) => setAudDuration(Number(e.target.value))}
                    className="accent-fuchsia-500"
                  />
                </label>
                <input
                  value={audModel}
                  onChange={(e) => setAudModel(e.target.value)}
                  placeholder="Model (optional)"
                  className="rounded-xl border border-white/10 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-200"
                />
                <button
                  type="button"
                  onClick={() => void handleGenerateAudio()}
                  disabled={busy || !audPrompt.trim()}
                  className="ml-auto inline-flex items-center gap-2 rounded-xl bg-fuchsia-600 px-5 py-2 text-xs font-semibold text-white hover:bg-fuchsia-500 disabled:opacity-40"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Music2 className="h-4 w-4" />}
                  Generate Audio
                </button>
              </div>
              {latestResult && latestResult.media_type === "audio" && latestResult.status === "completed" && (
                <AuthMediaPreview
                  mediaId={latestResult.id}
                  mediaType="audio"
                  alt={latestResult.prompt}
                  className="w-full"
                />
              )}
            </div>
          )}

          {/* PODCAST TAB */}
          {tab === "podcast" && (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
              <div className="space-y-4 lg:col-span-5">
                <input
                  type="text"
                  value={podTopic}
                  onChange={(e) => setPodTopic(e.target.value)}
                  placeholder="Episode topic / title (optional)"
                  className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-fuchsia-500/50"
                />
                <textarea
                  rows={5}
                  value={podText}
                  onChange={(e) => setPodText(e.target.value)}
                  placeholder="Paste notes, articles, or talking points for the two AI hosts to debate and explain…"
                  className="w-full rounded-xl border border-white/10 bg-zinc-950 p-3 text-xs text-zinc-100 outline-none focus:border-fuchsia-500/50"
                />

                {workspaceFiles.length > 0 && (
                  <div className="space-y-1.5">
                    <span className="text-[11px] font-medium text-zinc-400">Include workspace files:</span>
                    <div className="max-h-28 space-y-1 overflow-y-auto rounded-xl border border-white/10 bg-zinc-950/60 p-2">
                      {workspaceFiles.map((f) => {
                        const checked = podFileIds.includes(f.id);
                        return (
                          <label key={f.id} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs text-zinc-300 hover:bg-white/5">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setPodFileIds((prev) =>
                                  checked ? prev.filter((id) => id !== f.id) : [...prev, f.id]
                                )
                              }
                              className="accent-fuchsia-500"
                            />
                            <span className="truncate">{f.filename}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">Host A Voice</label>
                    <select
                      value={hostAVoice}
                      onChange={(e) => setHostAVoice(e.target.value)}
                      className="w-full rounded-xl border border-white/10 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-200"
                    >
                      {voices.length === 0 && <option value={hostAVoice}>{hostAVoice}</option>}
                      {voices.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">Host B Voice</label>
                    <select
                      value={hostBVoice}
                      onChange={(e) => setHostBVoice(e.target.value)}
                      className="w-full rounded-xl border border-white/10 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-200"
                    >
                      {voices.length === 0 && <option value={hostBVoice}>{hostBVoice}</option>}
                      {voices.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => void handleGeneratePodcast()}
                  disabled={busy || (!podText.trim() && !podTopic.trim() && podFileIds.length === 0)}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-fuchsia-600 py-2.5 text-xs font-semibold text-white hover:bg-fuchsia-500 disabled:opacity-40"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mic className="h-4 w-4" />}
                  Generate Two-Host Podcast MP3
                </button>
              </div>

              <div className="flex flex-col gap-3 rounded-2xl border border-white/10 bg-zinc-950/70 p-4 lg:col-span-7">
                {activePodcast ? (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <h4 className="text-sm font-semibold text-white">{activePodcast.prompt || "Audio Overview"}</h4>
                        <span className="text-[11px] text-zinc-400">Stitched dual-host MP3</span>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void downloadAuthFile(
                            `/media/${activePodcast.id}/raw`,
                            `podcast-${activePodcast.id.slice(0, 8)}.mp3`
                          )
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
                      >
                        <Download className="h-3.5 w-3.5" /> MP3
                      </button>
                    </div>
                    <AuthMediaPreview
                      mediaId={activePodcast.id}
                      mediaType="podcast"
                      alt={activePodcast.prompt || "Audio Overview"}
                      className="w-full"
                      audioRef={podcastAudioRef}
                    />
                    <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                      {podcastTurns.length === 0 ? (
                        <p className="text-xs text-zinc-500">Dual-host transcript will display here when included by the generator.</p>
                      ) : (
                        podcastTurns.map((turn, idx) => {
                          const isHostA = idx % 2 === 0;
                          return (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => {
                                const el = podcastAudioRef.current;
                                if (!el || !el.duration) return;
                                el.currentTime =
                                  turn.start_sec !== undefined
                                    ? turn.start_sec
                                    : (idx / Math.max(1, podcastTurns.length)) * el.duration;
                                void el.play().catch(() => {});
                              }}
                              className={`flex w-full items-start gap-2.5 rounded-xl border p-2.5 text-left text-xs transition hover:bg-white/5 ${
                                isHostA
                                  ? "border-fuchsia-500/20 bg-fuchsia-500/5"
                                  : "border-cyan-500/20 bg-cyan-500/5"
                              }`}
                            >
                              <span
                                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                  isHostA ? "bg-fuchsia-500/20 text-fuchsia-200" : "bg-cyan-500/20 text-cyan-200"
                                }`}
                              >
                                {turn.speaker}
                              </span>
                              <span className="flex-1 text-zinc-200">{turn.text}</span>
                              <Play className="mt-0.5 h-3 w-3 shrink-0 text-zinc-500" />
                            </button>
                          );
                        })
                      )}
                    </div>
                  </>
                ) : (
                  <div className="flex h-full min-h-[240px] flex-col items-center justify-center text-center text-xs text-zinc-500">
                    <Mic className="mb-2 h-8 w-8 opacity-40" />
                    Generate a podcast overview to listen and click any transcript turn to jump.
                  </div>
                )}
              </div>
            </div>
          )}

          {/* CHARTS TAB */}
          {tab === "charts" && (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
              <div className="space-y-3 lg:col-span-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-zinc-300">CSV / JSON Data</span>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => setChartInput(SAMPLE_CSV)}
                      className="rounded border border-white/10 bg-zinc-950 px-2 py-0.5 text-[10px] text-zinc-400 hover:text-zinc-200"
                    >
                      Sample CSV
                    </button>
                    <button
                      type="button"
                      onClick={() => setChartInput(SAMPLE_JSON)}
                      className="rounded border border-white/10 bg-zinc-950 px-2 py-0.5 text-[10px] text-zinc-400 hover:text-zinc-200"
                    >
                      Sample JSON
                    </button>
                  </div>
                </div>
                <textarea
                  rows={8}
                  value={chartInput}
                  onChange={(e) => setChartInput(e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-zinc-950 p-3 font-mono text-[11px] text-zinc-200 outline-none focus:border-fuchsia-500/50"
                />
                <input
                  type="text"
                  value={chartGoal}
                  onChange={(e) => setChartGoal(e.target.value)}
                  placeholder="Visualization goal (optional)"
                  className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-200 outline-none"
                />
                <button
                  type="button"
                  onClick={() => void handleGenerateChart()}
                  disabled={busy || !chartInput.trim()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-fuchsia-600 py-2.5 text-xs font-semibold text-white hover:bg-fuchsia-500 disabled:opacity-40"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <BarChart3 className="h-4 w-4" />}
                  Generate Chart
                </button>
              </div>

              <div className="flex flex-col gap-3 rounded-2xl border border-white/10 bg-zinc-950/80 p-4 lg:col-span-8">
                {chartSpec && chartData.length > 0 ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h4 className="text-sm font-semibold text-white">{chartSpec.title || "Interactive Chart"}</h4>
                        {chartSpec.summary && <p className="text-[11px] text-zinc-400">{chartSpec.summary}</p>}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {(["bar", "line", "area", "pie", "scatter"] as ChartType[]).map((ct) => (
                          <button
                            key={ct}
                            type="button"
                            onClick={() => setChartTypeOverride(ct)}
                            className={`rounded-lg border px-2 py-1 text-[10px] font-medium capitalize ${
                              activeChartType === ct
                                ? "border-violet-500/40 bg-violet-500/20 text-violet-200"
                                : "border-white/10 bg-zinc-900 text-zinc-400"
                            }`}
                          >
                            {ct}
                          </button>
                        ))}
                        <button
                          type="button"
                          onClick={() => exportChart("png")}
                          className="rounded-lg border border-white/10 bg-zinc-900 px-2 py-1 text-[10px] text-zinc-300 hover:bg-zinc-800"
                        >
                          PNG
                        </button>
                        <button
                          type="button"
                          onClick={() => exportChart("svg")}
                          className="rounded-lg border border-white/10 bg-zinc-900 px-2 py-1 text-[10px] text-zinc-300 hover:bg-zinc-800"
                        >
                          SVG
                        </button>
                        <button
                          type="button"
                          onClick={() => exportChart("json")}
                          className="rounded-lg border border-white/10 bg-zinc-900 px-2 py-1 text-[10px] text-zinc-300 hover:bg-zinc-800"
                        >
                          JSON
                        </button>
                      </div>
                    </div>

                    <div ref={chartContainerRef} className="h-[340px] w-full">
                      <ResponsiveContainer width="100%" height="100%">
                        {activeChartType === "line" ? (
                          <LineChart data={chartData}>
                            <CartesianGrid stroke="#27272a" strokeDasharray="3 3" />
                            <XAxis dataKey={xKey} stroke="#a1a1aa" fontSize={11} />
                            <YAxis stroke="#a1a1aa" fontSize={11} />
                            <Tooltip contentStyle={{ backgroundColor: "#18181b", borderColor: "#3f3f46", fontSize: 12 }} />
                            <Legend />
                            {yKeys.map((k, i) => (
                              <Line key={k} type="monotone" dataKey={k} stroke={CHART_COLORS[i % CHART_COLORS.length]} strokeWidth={2} />
                            ))}
                          </LineChart>
                        ) : activeChartType === "area" ? (
                          <AreaChart data={chartData}>
                            <CartesianGrid stroke="#27272a" strokeDasharray="3 3" />
                            <XAxis dataKey={xKey} stroke="#a1a1aa" fontSize={11} />
                            <YAxis stroke="#a1a1aa" fontSize={11} />
                            <Tooltip contentStyle={{ backgroundColor: "#18181b", borderColor: "#3f3f46", fontSize: 12 }} />
                            <Legend />
                            {yKeys.map((k, i) => (
                              <Area
                                key={k}
                                type="monotone"
                                dataKey={k}
                                stroke={CHART_COLORS[i % CHART_COLORS.length]}
                                fill={CHART_COLORS[i % CHART_COLORS.length]}
                                fillOpacity={0.2}
                              />
                            ))}
                          </AreaChart>
                        ) : activeChartType === "pie" ? (
                          <PieChart>
                            <Tooltip contentStyle={{ backgroundColor: "#18181b", borderColor: "#3f3f46", fontSize: 12 }} />
                            <Legend />
                            <Pie
                              data={chartData}
                              dataKey={yKeys[0] || "value"}
                              nameKey={xKey}
                              cx="50%"
                              cy="50%"
                              outerRadius={115}
                              label
                            >
                              {chartData.map((_, i) => (
                                <Cell key={i} fill={CHART_COLORS[i % CHART_COLORS.length]} />
                              ))}
                            </Pie>
                          </PieChart>
                        ) : activeChartType === "scatter" ? (
                          <ScatterChart>
                            <CartesianGrid stroke="#27272a" strokeDasharray="3 3" />
                            <XAxis dataKey={yKeys[0] || xKey} name={yKeys[0] || xKey} stroke="#a1a1aa" fontSize={11} />
                            <YAxis dataKey={yKeys[1] || yKeys[0] || xKey} name={yKeys[1] || yKeys[0]} stroke="#a1a1aa" fontSize={11} />
                            <Tooltip contentStyle={{ backgroundColor: "#18181b", borderColor: "#3f3f46", fontSize: 12 }} />
                            <Scatter name={chartSpec.title || "Data"} data={chartData} fill="#8b5cf6" />
                          </ScatterChart>
                        ) : (
                          <BarChart data={chartData}>
                            <CartesianGrid stroke="#27272a" strokeDasharray="3 3" />
                            <XAxis dataKey={xKey} stroke="#a1a1aa" fontSize={11} />
                            <YAxis stroke="#a1a1aa" fontSize={11} />
                            <Tooltip contentStyle={{ backgroundColor: "#18181b", borderColor: "#3f3f46", fontSize: 12 }} />
                            <Legend />
                            {yKeys.map((k, i) => (
                              <Bar key={k} dataKey={k} fill={CHART_COLORS[i % CHART_COLORS.length]} radius={[6, 6, 0, 0]} />
                            ))}
                          </BarChart>
                        )}
                      </ResponsiveContainer>
                    </div>
                  </>
                ) : (
                  <div className="flex h-[340px] flex-col items-center justify-center text-center text-xs text-zinc-500">
                    <BarChart3 className="mb-2 h-8 w-8 opacity-40" />
                    Paste CSV or JSON and generate an interactive Recharts visualization with PNG / SVG / JSON export.
                  </div>
                )}
              </div>
            </div>
          )}
        </section>

        {/* Saved Media Gallery */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-zinc-200">Saved Media Gallery ({filteredGallery.length})</h2>
            <div className="flex flex-wrap items-center gap-1.5">
              {["all", "image", "video", "audio", "podcast", "tts"].map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setGalleryFilter(f)}
                  className={`rounded-lg border px-2.5 py-1 text-[11px] capitalize ${
                    galleryFilter === f
                      ? "border-white/20 bg-zinc-800 text-white"
                      : "border-white/5 bg-zinc-900/60 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {f}
                </button>
              ))}
              <button
                type="button"
                onClick={() => void loadGallery()}
                className="rounded-lg border border-white/10 bg-zinc-900 p-1.5 text-zinc-400 hover:text-white"
                title="Refresh gallery"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingGallery ? "animate-spin" : ""}`} />
              </button>
            </div>
          </div>

          {filteredGallery.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-white/10 bg-zinc-900/30 p-8 text-center text-xs text-zinc-500">
              No saved media items yet.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {filteredGallery.map((item) => (
                <div key={item.id} className="flex flex-col overflow-hidden rounded-2xl border border-white/10 bg-zinc-900/70">
                  <div className="flex h-40 items-center justify-center bg-zinc-950/90 p-2">
                    {item.status !== "completed" ? (
                      <div className="text-center text-xs text-amber-300/90">
                        <AlertTriangle className="mx-auto mb-1 h-5 w-5" />
                        {item.status}
                      </div>
                    ) : item.media_type === "image" ? (
                      <AuthMediaPreview
                        mediaId={item.id}
                        mediaType="image"
                        alt={item.prompt}
                        className="h-full w-full rounded-lg object-cover"
                      />
                    ) : item.media_type === "video" ? (
                      <AuthMediaPreview
                        mediaId={item.id}
                        mediaType="video"
                        alt={item.prompt}
                        className="h-full w-full rounded-lg"
                      />
                    ) : (
                      <div className="w-full px-3">
                        <div className="mb-2 flex items-center justify-center gap-1.5 text-xs text-cyan-300">
                          {item.media_type === "podcast" ? <Mic className="h-4 w-4" /> : <Music2 className="h-4 w-4" />}
                          <span className="capitalize">{item.media_type}</span>
                        </div>
                        <AuthMediaPreview mediaId={item.id} mediaType="audio" alt={item.prompt} className="w-full" />
                      </div>
                    )}
                  </div>
                  <div className="flex flex-1 flex-col justify-between gap-2 p-3">
                    <p className="line-clamp-2 text-xs text-zinc-200">{item.prompt || "Untitled media"}</p>
                    <div className="flex items-center justify-between text-[10px] text-zinc-500">
                      <span className="uppercase">{item.media_type}</span>
                      <div className="flex items-center gap-1.5">
                        {item.status === "completed" && (
                          <button
                            type="button"
                            onClick={() => void downloadAuthFile(`/media/${item.id}/raw`, `media-${item.id.slice(0, 8)}`)}
                            className="rounded p-1 hover:bg-white/10 hover:text-zinc-200"
                            title="Download"
                          >
                            <Download className="h-3.5 w-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleDeleteMedia(item.id)}
                          className="rounded p-1 hover:bg-rose-500/20 hover:text-rose-300"
                          title="Delete"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

export default MediaStudioPage;
