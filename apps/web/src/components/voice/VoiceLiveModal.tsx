import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowLeftRight,
  AudioWaveform,
  Camera,
  CameraOff,
  ChevronDown,
  ChevronUp,
  Hand,
  Languages,
  Loader2,
  Mic,
  MicOff,
  Monitor,
  MonitorOff,
  Send,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { API_BASE, getAccessToken, openDuplexVoiceWS, api } from "../../api/client";
import { useAppStore } from "../../store/appStore";
import { ModelPicker } from "../common/ModelPicker";

type VoiceMode = "duplex" | "camera" | "screen" | "translate";
type DuplexState = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error";

interface VoiceOption {
  id: string;
  name: string;
  locale?: string;
  gender?: string;
  engine?: string;
}

interface TranscriptEntry {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  thought?: string;
  timestamp: string;
  imagePreview?: string;
  translation?: {
    sourceLang: string;
    targetLang: string;
    translatedText: string;
  };
}

const LANGUAGES = [
  { code: "auto", label: "Auto-detect" },
  { code: "en", label: "English" },
  { code: "es", label: "Spanish" },
  { code: "fr", label: "French" },
  { code: "de", label: "German" },
  { code: "it", label: "Italian" },
  { code: "pt", label: "Portuguese" },
  { code: "ur", label: "Urdu" },
  { code: "hi", label: "Hindi" },
  { code: "ar", label: "Arabic" },
  { code: "zh", label: "Chinese" },
  { code: "ja", label: "Japanese" },
  { code: "ko", label: "Korean" },
  { code: "tr", label: "Turkish" },
  { code: "ru", label: "Russian" },
];

const MODE_TABS: Array<{ id: VoiceMode; label: string; icon: React.ComponentType<{ className?: string }>; desc: string }> = [
  { id: "duplex", label: "Duplex Voice", icon: AudioWaveform, desc: "Real-time voice + barge-in" },
  { id: "camera", label: "Live Camera", icon: Camera, desc: "Show objects to AI" },
  { id: "screen", label: "Screen Share", icon: Monitor, desc: "Real-time screen help" },
  { id: "translate", label: "Translator", icon: Languages, desc: "Two-way speech translation" },
];

function nowTime(): string {
  return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function makeId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeVoices(payload: unknown): VoiceOption[] {
  const rawList = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && Array.isArray((payload as Record<string, unknown>).voices)
      ? ((payload as Record<string, unknown>).voices as unknown[])
      : [];

  return rawList
    .map((item): VoiceOption | null => {
      if (typeof item === "string") return { id: item, name: item };
      if (!item || typeof item !== "object") return null;
      const obj = item as Record<string, unknown>;
      const id = String(obj.id ?? obj.short_name ?? obj.name ?? "");
      if (!id) return null;
      return {
        id,
        name: String(obj.friendly_name ?? obj.name ?? obj.label ?? id),
        locale: obj.locale ? String(obj.locale) : undefined,
        gender: obj.gender ? String(obj.gender) : undefined,
        engine: obj.engine ? String(obj.engine) : undefined,
      };
    })
    .filter((v): v is VoiceOption => v !== null);
}

function base64ToBlob(base64: string, mimeType = "audio/mpeg"): Blob {
  const cleaned = base64.includes(",") ? base64.split(",")[1] : base64;
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

type SpeechRecognitionCtor = new () => {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

function getSpeechRecognition(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as Record<string, unknown>;
  return (win.SpeechRecognition || win.webkitSpeechRecognition || null) as SpeechRecognitionCtor | null;
}

export function VoiceLiveModal() {
  const voiceModalOpen = useAppStore((s) => s.voiceModalOpen);
  const setVoiceModalOpen = useAppStore((s) => s.setVoiceModalOpen);
  const storeVoiceMode = useAppStore((s) => s.voiceMode);
  const setStoreVoiceMode = useAppStore((s) => s.setVoiceMode);
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const models = useAppStore((s) => s.models);
  const pushToast = useAppStore((s) => s.pushToast);

  const mode = (["duplex", "camera", "screen", "translate"].includes(storeVoiceMode)
    ? storeVoiceMode
    : "duplex") as VoiceMode;

  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const [selectedVoice, setSelectedVoice] = useState<string>(() => {
    try {
      return localStorage.getItem("omnistudio_tts_voice") || "en-IN-NeerjaExpressiveNeural";
    } catch {
      return "en-IN-NeerjaExpressiveNeural";
    }
  });
  const [modelId, setModelId] = useState<string>(selectedModelId || "");
  const [muted, setMuted] = useState(false);
  const [micActive, setMicActive] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [duplexState, setDuplexState] = useState<DuplexState>("idle");
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [transcripts, setTranscripts] = useState<TranscriptEntry[]>([]);
  const [interimText, setInterimText] = useState("");
  const [draftText, setDraftText] = useState("");
  const [showThoughts, setShowThoughts] = useState(false);
  const [autoVision, setAutoVision] = useState(false);
  const [visionBusy, setVisionBusy] = useState(false);
  const [cameraActive, setCameraActive] = useState(false);
  const [screenActive, setScreenActive] = useState(false);
  const [facingMode, setFacingMode] = useState<"user" | "environment">("user");
  const [sourceLang, setSourceLang] = useState("en");
  const [targetLang, setTargetLang] = useState("es");
  const [translateBusy, setTranslateBusy] = useState(false);
  const [autoSpeak, setAutoSpeak] = useState(true);
  const [audioLevels, setAudioLevels] = useState<number[]>(() => Array(24).fill(0.12));

  const wsRef = useRef<WebSocket | null>(null);
  const recognitionRef = useRef<InstanceType<SpeechRecognitionCtor> | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  const audioQueueRef = useRef<string[]>([]);
  const playingAudioRef = useRef<HTMLAudioElement | null>(null);
  const isPlayingQueueRef = useRef(false);
  const activeUrlsRef = useRef<Set<string>>(new Set());
  const autoVisionTimerRef = useRef<number | null>(null);
  const assistantTurnIdRef = useRef<string | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const micActiveRef = useRef(false);
  const duplexStateRef = useRef<DuplexState>("idle");
  const modeRef = useRef<VoiceMode>(mode);
  const mutedRef = useRef(false);
  const voiceRef = useRef(selectedVoice);
  const modelRef = useRef(modelId);

  useEffect(() => {
    micActiveRef.current = micActive;
  }, [micActive]);
  useEffect(() => {
    duplexStateRef.current = duplexState;
  }, [duplexState]);
  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);
  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);
  useEffect(() => {
    voiceRef.current = selectedVoice;
    try {
      localStorage.setItem("omnistudio_tts_voice", selectedVoice);
    } catch {
      // ignore storage errors
    }
  }, [selectedVoice]);
  useEffect(() => {
    modelRef.current = modelId;
  }, [modelId]);

  useEffect(() => {
    if (selectedModelId && !modelId) {
      setModelId(selectedModelId);
    }
  }, [selectedModelId, modelId]);

  const speechSupported = useMemo(() => Boolean(getSpeechRecognition()), []);

  const notify = useCallback(
    (message: string, type: "info" | "success" | "error" | "warning" = "info") => {
      pushToast(message, undefined, type);
    },
    [pushToast]
  );

  // Choose default vision model when switching to camera/screen
  useEffect(() => {
    if (mode === "camera" || mode === "screen") {
      const current = models.find((m) => m.id === modelId);
      if (!current?.supports_vision) {
        const visionModel =
          models.find((m) => m.id === "qwen2.5-vl-72b" && m.available) ||
          models.find((m) => m.supports_vision && m.available);
        if (visionModel) setModelId(visionModel.id);
      }
    }
  }, [mode, models, modelId]);

  // Fetch neural voices from backend
  useEffect(() => {
    if (!voiceModalOpen) return;
    let cancelled = false;
    api
      .get<unknown>("/voice/voices")
      .then((res) => {
        if (cancelled) return;
        const list = normalizeVoices(res);
        setVoices(list);
        if (list.length > 0 && !list.some((v) => v.id === selectedVoice)) {
          setSelectedVoice(list[0].id);
        }
      })
      .catch(() => {
        // Keep default fallback option silently
      });
    return () => {
      cancelled = true;
    };
  }, [voiceModalOpen, selectedVoice]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [transcripts, interimText]);

  const revokeUrl = useCallback((url: string) => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
    activeUrlsRef.current.delete(url);
  }, []);

  const stopAudioPlayback = useCallback(() => {
    audioQueueRef.current.forEach((url) => revokeUrl(url));
    audioQueueRef.current = [];
    if (playingAudioRef.current) {
      try {
        playingAudioRef.current.pause();
        playingAudioRef.current.src = "";
      } catch {
        // ignore
      }
      playingAudioRef.current = null;
    }
    isPlayingQueueRef.current = false;
  }, [revokeUrl]);

  const playNextInQueue = useCallback(() => {
    if (isPlayingQueueRef.current) return;
    const nextUrl = audioQueueRef.current.shift();
    if (!nextUrl) {
      if (duplexStateRef.current === "speaking") {
        setDuplexState(micActiveRef.current ? "listening" : "idle");
      }
      return;
    }
    if (mutedRef.current) {
      revokeUrl(nextUrl);
      playNextInQueue();
      return;
    }
    isPlayingQueueRef.current = true;
    setDuplexState("speaking");
    const audio = new Audio(nextUrl);
    playingAudioRef.current = audio;
    const done = () => {
      revokeUrl(nextUrl);
      playingAudioRef.current = null;
      isPlayingQueueRef.current = false;
      playNextInQueue();
    };
    audio.onended = done;
    audio.onerror = done;
    audio.play().catch(done);
  }, [revokeUrl]);

  const enqueueAudioUrl = useCallback(
    (url: string) => {
      activeUrlsRef.current.add(url);
      audioQueueRef.current.push(url);
      playNextInQueue();
    },
    [playNextInQueue]
  );

  const speakWithTTS = useCallback(
    async (text: string, overrideVoice?: string) => {
      if (!text.trim() || mutedRef.current || !autoSpeak) return;
      try {
        const token = getAccessToken();
        const res = await fetch(`${API_BASE}/voice/tts`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            text: text.trim(),
            voice: overrideVoice || voiceRef.current || undefined,
          }),
        });
        if (!res.ok) return;
        const blob = await res.blob();
        if (blob.size > 0) {
          enqueueAudioUrl(URL.createObjectURL(blob));
        }
      } catch {
        // non-blocking TTS fallback
      }
    },
    [autoSpeak, enqueueAudioUrl]
  );

  const pickVoiceForLocale = useCallback(
    (langCode: string): string => {
      if (!langCode || langCode === "auto") return voiceRef.current;
      const match = voices.find((v) => v.locale?.toLowerCase().startsWith(langCode.toLowerCase()));
      return match ? match.id : voiceRef.current;
    },
    [voices]
  );

  const stopMicVisualizer = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    analyserRef.current = null;
  }, []);

  const stopMediaPreview = useCallback(() => {
    if (autoVisionTimerRef.current !== null) {
      window.clearInterval(autoVisionTimerRef.current);
      autoVisionTimerRef.current = null;
    }
    setAutoVision(false);
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraActive(false);
    setScreenActive(false);
  }, []);

  const stopRecognition = useCallback(() => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.onend = null;
        recognitionRef.current.abort();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
    }
    setMicActive(false);
    setInterimText("");
  }, []);

  const disconnectWS = useCallback(() => {
    if (wsRef.current) {
      try {
        wsRef.current.onclose = null;
        wsRef.current.onerror = null;
        wsRef.current.onmessage = null;
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }
    setWsConnected(false);
  }, []);

  const cleanupAll = useCallback(() => {
    stopRecognition();
    stopMicVisualizer();
    stopMediaPreview();
    stopAudioPlayback();
    disconnectWS();
    activeUrlsRef.current.forEach((url) => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    });
    activeUrlsRef.current.clear();
    assistantTurnIdRef.current = null;
    setDuplexState("idle");
  }, [disconnectWS, stopAudioPlayback, stopMediaPreview, stopMicVisualizer, stopRecognition]);

  const handleBargeIn = useCallback(() => {
    stopAudioPlayback();
    assistantTurnIdRef.current = null;
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "barge_in" }));
    }
    setDuplexState(micActiveRef.current ? "listening" : "idle");
  }, [stopAudioPlayback]);

  const sendConfig = useCallback(() => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({
          type: "config",
          voice: voiceRef.current,
          model_id: modelRef.current || undefined,
          mode: modeRef.current,
        })
      );
    }
  }, []);

  useEffect(() => {
    if (wsConnected) sendConfig();
  }, [selectedVoice, modelId, mode, wsConnected, sendConfig]);

  const appendAssistantDelta = useCallback((delta: string, field: "text" | "thought") => {
    if (!delta) return;
    setTranscripts((prev) => {
      const targetId = assistantTurnIdRef.current;
      if (!targetId) {
        const newId = makeId();
        assistantTurnIdRef.current = newId;
        return [
          ...prev,
          {
            id: newId,
            role: "assistant",
            text: field === "text" ? delta : "",
            thought: field === "thought" ? delta : "",
            timestamp: nowTime(),
          },
        ];
      }
      return prev.map((entry) =>
        entry.id === targetId
          ? {
              ...entry,
              text: field === "text" ? entry.text + delta : entry.text,
              thought: field === "thought" ? (entry.thought || "") + delta : entry.thought,
            }
          : entry
      );
    });
  }, []);

  const connectDuplexWS = useCallback(() => {
    if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
      return;
    }
    setErrorMsg("");
    setDuplexState("connecting");
    try {
      const ws = openDuplexVoiceWS();
      wsRef.current = ws;

      ws.onopen = () => {
        setWsConnected(true);
        setDuplexState(micActiveRef.current ? "listening" : "idle");
        sendConfig();
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
          const type = String(msg.type || "");
          if (type === "state") {
            const st = String(msg.state || msg.status || "idle") as DuplexState;
            if (["idle", "listening", "thinking", "speaking", "error"].includes(st)) {
              setDuplexState(st);
            }
          } else if (type === "transcript") {
            const role = msg.role === "assistant" ? "assistant" : msg.role === "system" ? "system" : "user";
            const text = String(msg.text || msg.content || "").trim();
            if (text && role === "assistant") {
              if (!assistantTurnIdRef.current) {
                assistantTurnIdRef.current = makeId();
                setTranscripts((prev) => [...prev, { id: assistantTurnIdRef.current!, role: "assistant", text, timestamp: nowTime() }]);
              } else {
                setTranscripts((prev) =>
                  prev.map((e) => (e.id === assistantTurnIdRef.current ? { ...e, text } : e))
                );
              }
            }
          } else if (type === "thought") {
            appendAssistantDelta(String(msg.delta || msg.text || ""), "thought");
          } else if (type === "token") {
            appendAssistantDelta(String(msg.delta || msg.text || ""), "text");
          } else if (type === "audio_chunk") {
            const b64 = String(msg.audio_base64 || msg.audio || msg.data || "");
            const mime = String(msg.mime_type || "audio/mpeg");
            if (b64) {
              const blob = base64ToBlob(b64, mime);
              enqueueAudioUrl(URL.createObjectURL(blob));
            }
          } else if (type === "done") {
            if (msg.text && !assistantTurnIdRef.current) {
              setTranscripts((prev) => [
                ...prev,
                { id: makeId(), role: "assistant", text: String(msg.text), timestamp: nowTime() },
              ]);
            }
            assistantTurnIdRef.current = null;
            if (!isPlayingQueueRef.current) {
              setDuplexState(micActiveRef.current ? "listening" : "idle");
            }
          } else if (type === "error") {
            const err = String(msg.message || msg.error || "Voice session error");
            setErrorMsg(err);
            setDuplexState("error");
            assistantTurnIdRef.current = null;
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onerror = () => {
        setWsConnected(false);
        setErrorMsg("Real-time duplex WebSocket connection failed. You can still use Vision & Translation modes.");
        setDuplexState("error");
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (duplexStateRef.current === "connecting") {
          setDuplexState("idle");
        }
      };
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not open duplex WebSocket.");
      setDuplexState("error");
    }
  }, [appendAssistantDelta, enqueueAudioUrl, sendConfig]);

  // Connect WS on modal open; clean up everything on close/unmount
  useEffect(() => {
    if (voiceModalOpen) {
      connectDuplexWS();
    } else {
      cleanupAll();
    }
    return () => {
      cleanupAll();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voiceModalOpen]);

  // Animated idle/speaking visualizer bars when mic analyser isn't driving it
  useEffect(() => {
    if (!voiceModalOpen || analyserRef.current) return;
    if (duplexState !== "speaking" && duplexState !== "thinking") {
      setAudioLevels(Array(24).fill(0.1));
      return;
    }
    const id = window.setInterval(() => {
      setAudioLevels(
        Array.from({ length: 24 }, (_, idx) => {
          const wave = Math.abs(Math.sin(Date.now() / 180 + idx * 0.45));
          return duplexState === "speaking" ? 0.22 + wave * 0.72 : 0.14 + wave * 0.3;
        })
      );
    }, 90);
    return () => window.clearInterval(id);
  }, [voiceModalOpen, duplexState]);

  const startMicVisualizer = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micStreamRef.current = stream;
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      audioCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      source.connect(analyser);
      analyserRef.current = analyser;
      const bins = new Uint8Array(analyser.frequencyBinCount);

      const tick = () => {
        if (!analyserRef.current) return;
        analyserRef.current.getByteFrequencyData(bins);
        const bars = Array.from({ length: 24 }, (_, i) => {
          const v = bins[i % bins.length] / 255;
          return Math.max(0.08, v);
        });
        setAudioLevels(bars);
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    } catch {
      // Visualizer is optional; STT can proceed
    }
  }, []);

  const captureFrameBase64 = useCallback((): string | null => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || !video.videoWidth || !video.videoHeight) return null;
    const maxW = 960;
    const scale = video.videoWidth > maxW ? maxW / video.videoWidth : 1;
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.72);
  }, []);

  const handleAnalyzeFrame = useCallback(
    async (questionOverride?: string) => {
      const frame = captureFrameBase64();
      if (!frame) {
        setErrorMsg(`Start ${modeRef.current === "screen" ? "Screen Share" : "Live Camera"} first so a frame can be captured.`);
        return;
      }
      const question =
        (questionOverride ?? draftText).trim() ||
        (modeRef.current === "screen"
          ? "Briefly describe what is on my screen and help me with the most relevant next step or any visible issue."
          : "Describe what you see clearly and concisely.");
      setDraftText("");
      setErrorMsg("");
      setVisionBusy(true);
      setDuplexState("thinking");

      // Also push frame over duplex WS if connected
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: "frame", image_base64: frame }));
      }

      setTranscripts((prev) => [
        ...prev,
        { id: makeId(), role: "user", text: question, imagePreview: frame, timestamp: nowTime() },
      ]);

      try {
        const recentContext = transcripts
          .slice(-4)
          .map((t) => `${t.role}: ${t.text}`)
          .join("\n");
        const res = await api.post<{ answer?: string; text?: string; response?: string; content?: string }>(
          "/voice/vision-frame",
          {
            image_base64: frame,
            question,
            model_id: modelRef.current || undefined,
            session_context: recentContext || undefined,
          }
        );
        const answer = res.answer || res.text || res.response || res.content || "No vision response returned.";
        setTranscripts((prev) => [...prev, { id: makeId(), role: "assistant", text: answer, timestamp: nowTime() }]);
        setDuplexState("idle");
        await speakWithTTS(answer);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Vision frame analysis failed.";
        setErrorMsg(msg);
        setDuplexState("error");
      } finally {
        setVisionBusy(false);
      }
    },
    [captureFrameBase64, draftText, speakWithTTS, transcripts]
  );

  const handleTranslate = useCallback(
    async (textOverride?: string) => {
      const text = (textOverride ?? draftText).trim();
      if (!text) return;
      setDraftText("");
      setErrorMsg("");
      setTranslateBusy(true);
      setDuplexState("thinking");

      const userId = makeId();
      setTranscripts((prev) => [...prev, { id: userId, role: "user", text, timestamp: nowTime() }]);

      try {
        const res = await api.post<{
          translated_text?: string;
          translation?: string;
          text?: string;
          detected_lang?: string;
          source_lang?: string;
        }>("/voice/translate", {
          text,
          target_lang: targetLang,
          source_lang: sourceLang === "auto" ? undefined : sourceLang,
          model_id: modelRef.current || undefined,
        });
        const translated = res.translated_text || res.translation || res.text || "";
        setTranscripts((prev) => [
          ...prev,
          {
            id: makeId(),
            role: "assistant",
            text: translated,
            timestamp: nowTime(),
            translation: {
              sourceLang: res.detected_lang || res.source_lang || sourceLang,
              targetLang,
              translatedText: translated,
            },
          },
        ]);
        setDuplexState("idle");
        if (translated) {
          await speakWithTTS(translated, pickVoiceForLocale(targetLang));
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : "Translation failed.");
        setDuplexState("error");
      } finally {
        setTranslateBusy(false);
      }
    },
    [draftText, pickVoiceForLocale, sourceLang, speakWithTTS, targetLang]
  );

  const sendDuplexText = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      setErrorMsg("");

      // Auto barge-in when speaking
      if (isPlayingQueueRef.current || duplexStateRef.current === "speaking") {
        handleBargeIn();
      }

      if (modeRef.current === "camera" || modeRef.current === "screen") {
        void handleAnalyzeFrame(trimmed);
        return;
      }
      if (modeRef.current === "translate") {
        void handleTranslate(trimmed);
        return;
      }

      setTranscripts((prev) => [...prev, { id: makeId(), role: "user", text: trimmed, timestamp: nowTime() }]);
      assistantTurnIdRef.current = null;
      setDuplexState("thinking");

      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        connectDuplexWS();
        setErrorMsg("Reconnecting to voice server — please send again in a moment.");
        return;
      }
      wsRef.current.send(
        JSON.stringify({
          type: "audio_text",
          text: trimmed,
          voice: voiceRef.current,
          model_id: modelRef.current || undefined,
        })
      );
    },
    [connectDuplexWS, handleAnalyzeFrame, handleBargeIn, handleTranslate]
  );

  const toggleMic = useCallback(async () => {
    if (micActive) {
      stopRecognition();
      stopMicVisualizer();
      if (duplexState === "listening") setDuplexState("idle");
      return;
    }
    const SpeechRec = getSpeechRecognition();
    if (!SpeechRec) {
      setErrorMsg("Speech recognition is not supported in this browser. Use Chrome/Edge or type below.");
      return;
    }
    setErrorMsg("");
    await startMicVisualizer();

    const recognition = new SpeechRec();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = mode === "translate" && sourceLang !== "auto" ? sourceLang : "en-US";

    recognition.onresult = (event) => {
      let interim = "";
      let finalChunk = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const res = event.results[i];
        const txt = res[0]?.transcript || "";
        if (res.isFinal) finalChunk += txt;
        else interim += txt;
      }
      // Instant barge-in if user starts speaking during AI playback
      if ((interim.trim().length > 2 || finalChunk.trim().length > 0) && isPlayingQueueRef.current) {
        handleBargeIn();
      }
      setInterimText(interim);
      if (finalChunk.trim()) {
        setInterimText("");
        sendDuplexText(finalChunk.trim());
      }
    };

    recognition.onerror = (ev) => {
      if (ev.error !== "no-speech" && ev.error !== "aborted") {
        setErrorMsg(`Microphone error: ${ev.error}`);
      }
    };

    recognition.onend = () => {
      if (micActiveRef.current) {
        try {
          recognition.start();
        } catch {
          // ignore rapid restart errors
        }
      }
    };

    try {
      recognition.start();
      recognitionRef.current = recognition;
      setMicActive(true);
      setDuplexState("listening");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not start microphone.");
    }
  }, [duplexState, handleBargeIn, micActive, mode, sendDuplexText, sourceLang, startMicVisualizer, stopMicVisualizer, stopRecognition]);

  const startCamera = useCallback(
    async (facing: "user" | "environment" = facingMode) => {
      stopMediaPreview();
      setErrorMsg("");
      try {
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing }, audio: false });
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        }
        mediaStreamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
        setCameraActive(true);
        notify("Live camera connected", "success");
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : "Camera access denied.");
      }
    },
    [facingMode, notify, stopMediaPreview]
  );

  const startScreenShare = useCallback(async () => {
    stopMediaPreview();
    setErrorMsg("");
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      mediaStreamRef.current = stream;
      const track = stream.getVideoTracks()[0];
      if (track) {
        track.onended = () => {
          stopMediaPreview();
        };
      }
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
      setScreenActive(true);
      notify("Screen share active", "success");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Screen share cancelled or unavailable.");
    }
  }, [notify, stopMediaPreview]);

  // Auto-vision polling loop
  useEffect(() => {
    if (autoVision && (cameraActive || screenActive) && (mode === "camera" || mode === "screen")) {
      autoVisionTimerRef.current = window.setInterval(() => {
        if (!visionBusy) {
          void handleAnalyzeFrame(
            mode === "screen"
              ? "Check the current screen for any changes or errors. Respond in 1-2 short sentences."
              : "Briefly note what is visible right now in 1-2 short sentences."
          );
        }
      }, 6000);
      return () => {
        if (autoVisionTimerRef.current !== null) {
          window.clearInterval(autoVisionTimerRef.current);
          autoVisionTimerRef.current = null;
        }
      };
    }
    return undefined;
  }, [autoVision, cameraActive, screenActive, mode, visionBusy, handleAnalyzeFrame]);

  const handleModeSwitch = (nextMode: VoiceMode) => {
    if (nextMode === mode) return;
    stopMediaPreview();
    setStoreVoiceMode(nextMode);
    setErrorMsg("");
  };

  const handleClose = () => {
    cleanupAll();
    setVoiceModalOpen(false);
  };

  const handleSubmitDraft = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draftText.trim()) return;
    const text = draftText;
    setDraftText("");
    sendDuplexText(text);
  };

  if (!voiceModalOpen) return null;

  const stateBadge: Record<DuplexState, { label: string; cls: string }> = {
    idle: { label: "Ready", cls: "border-white/10 bg-zinc-800/80 text-zinc-300" },
    connecting: { label: "Connecting…", cls: "border-amber-500/30 bg-amber-500/10 text-amber-300" },
    listening: { label: "Listening", cls: "border-emerald-500/30 bg-emerald-500/15 text-emerald-300" },
    thinking: { label: "Thinking", cls: "border-violet-500/30 bg-violet-500/15 text-violet-300" },
    speaking: { label: "Speaking", cls: "border-cyan-500/30 bg-cyan-500/15 text-cyan-300" },
    error: { label: "Error", cls: "border-rose-500/30 bg-rose-500/15 text-rose-300" },
  };

  const orbGradient =
    duplexState === "speaking"
      ? "from-cyan-400 via-blue-500 to-violet-600 shadow-cyan-500/40"
      : duplexState === "listening"
        ? "from-emerald-400 via-teal-500 to-cyan-600 shadow-emerald-500/40"
        : duplexState === "thinking"
          ? "from-violet-400 via-fuchsia-500 to-indigo-600 shadow-violet-500/40"
          : duplexState === "error"
            ? "from-rose-500 via-red-500 to-orange-500 shadow-rose-500/30"
            : "from-indigo-500 via-violet-500 to-sky-500 shadow-indigo-500/30";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 backdrop-blur-md md:p-6">
      <div className="relative flex h-full max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-3xl border border-white/10 bg-zinc-950/95 shadow-2xl">
        {/* Top Bar */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 bg-zinc-900/70 px-5 py-3.5">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500 to-cyan-500 text-white shadow-lg shadow-violet-500/20">
              <Sparkles className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white">OmniStudio Live Voice & Vision</h2>
              <div className="flex items-center gap-2 text-[11px] text-zinc-400">
                <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 ${stateBadge[duplexState].cls}`}>
                  <Activity className="h-2.5 w-2.5" />
                  {stateBadge[duplexState].label}
                </span>
                <span className="inline-flex items-center gap-1">
                  {wsConnected ? (
                    <>
                      <Wifi className="h-3 w-3 text-emerald-400" />
                      <span className="text-emerald-300">Duplex connected</span>
                    </>
                  ) : (
                    <>
                      <WifiOff className="h-3 w-3 text-zinc-500" />
                      <button
                        type="button"
                        onClick={connectDuplexWS}
                        className="text-zinc-400 underline decoration-zinc-600 hover:text-zinc-200"
                      >
                        Reconnect
                      </button>
                    </>
                  )}
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Voice selector */}
            <select
              value={selectedVoice}
              onChange={(e) => setSelectedVoice(e.target.value)}
              className="max-w-[200px] rounded-xl border border-white/10 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 outline-none focus:border-violet-500/50"
              title="Neural TTS Voice"
            >
              {voices.length === 0 && <option value={selectedVoice}>{selectedVoice}</option>}
              {voices.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name} {v.locale ? `(${v.locale})` : ""}
                </option>
              ))}
            </select>

            <ModelPicker value={modelId} onChange={setModelId} compact align="right" />

            <button
              type="button"
              onClick={() => {
                setMuted((m) => !m);
                if (!muted) stopAudioPlayback();
              }}
              className={`rounded-xl border p-2 transition ${
                muted
                  ? "border-rose-500/30 bg-rose-500/15 text-rose-300"
                  : "border-white/10 bg-zinc-900 text-zinc-300 hover:text-white"
              }`}
              title={muted ? "Unmute AI audio" : "Mute AI audio"}
            >
              {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </button>

            <button
              type="button"
              onClick={handleClose}
              className="rounded-xl border border-white/10 bg-zinc-900 p-2 text-zinc-400 transition hover:bg-zinc-800 hover:text-white"
              title="Close Live Session"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Mode Switcher */}
        <nav className="flex items-center gap-2 overflow-x-auto border-b border-white/10 bg-zinc-900/40 px-5 py-2.5">
          {MODE_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = mode === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => handleModeSwitch(tab.id)}
                className={`flex shrink-0 items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-medium transition ${
                  active
                    ? "border-violet-500/40 bg-violet-500/15 text-violet-200 shadow-sm"
                    : "border-white/5 bg-zinc-900/60 text-zinc-400 hover:border-white/15 hover:text-zinc-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}

          {mode === "translate" && (
            <div className="ml-auto flex shrink-0 items-center gap-2">
              <select
                value={sourceLang}
                onChange={(e) => setSourceLang(e.target.value)}
                className="rounded-lg border border-white/10 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 outline-none"
              >
                {LANGUAGES.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => {
                  if (sourceLang === "auto") return;
                  const s = sourceLang;
                  setSourceLang(targetLang);
                  setTargetLang(s);
                }}
                className="rounded-lg border border-white/10 bg-zinc-900 p-1.5 text-zinc-400 hover:text-white"
                title="Swap languages"
              >
                <ArrowLeftRight className="h-3.5 w-3.5" />
              </button>
              <select
                value={targetLang}
                onChange={(e) => setTargetLang(e.target.value)}
                className="rounded-lg border border-white/10 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 outline-none"
              >
                {LANGUAGES.filter((l) => l.code !== "auto").map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.label}
                  </option>
                ))}
              </select>
            </div>
          )}
        </nav>

        {/* Main Body */}
        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-12">
          {/* Left Stage: Orb / Camera / Screen */}
          <div className="relative flex flex-col items-center justify-center border-b border-white/10 bg-[radial-gradient(circle_at_50%_40%,rgba(99,102,241,0.14),transparent_65%)] p-6 lg:col-span-7 lg:border-b-0 lg:border-r">
            {errorMsg && (
              <div className="mb-4 w-full max-w-xl rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
                {errorMsg}
              </div>
            )}

            {(mode === "camera" || mode === "screen") && (
              <div className="relative flex w-full max-w-2xl flex-col gap-3">
                <div className="relative aspect-video w-full overflow-hidden rounded-2xl border border-white/10 bg-zinc-900/90 shadow-inner">
                  <video
                    ref={videoRef}
                    autoPlay
                    playsInline
                    muted
                    className={`h-full w-full object-contain ${cameraActive || screenActive ? "block" : "hidden"}`}
                  />
                  {!cameraActive && !screenActive && (
                    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
                      <div className="flex h-16 w-16 items-center justify-center rounded-2xl border border-white/10 bg-zinc-800/80 text-zinc-400">
                        {mode === "camera" ? <Camera className="h-7 w-7" /> : <Monitor className="h-7 w-7" />}
                      </div>
                      <div>
                        <p className="text-sm font-medium text-zinc-200">
                          {mode === "camera" ? "Live Camera Preview" : "Live Screen Share Preview"}
                        </p>
                        <p className="mt-1 max-w-sm text-xs text-zinc-400">
                          {mode === "camera"
                            ? "Stream frames to your selected vision model and hear spoken answers in real time."
                            : "Share a window or desktop screen for live visual debugging, walkthroughs, and guidance."}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => (mode === "camera" ? void startCamera() : void startScreenShare())}
                        className="mt-1 inline-flex items-center gap-2 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-violet-600/20 transition hover:bg-violet-500"
                      >
                        {mode === "camera" ? <Camera className="h-4 w-4" /> : <Monitor className="h-4 w-4" />}
                        {mode === "camera" ? "Enable Camera" : "Share Screen"}
                      </button>
                    </div>
                  )}

                  {(cameraActive || screenActive) && (
                    <div className="absolute left-3 top-3 flex items-center gap-2 rounded-full border border-emerald-500/30 bg-black/70 px-3 py-1 text-[11px] font-medium text-emerald-300 backdrop-blur">
                      <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
                      {mode === "camera" ? "Camera Live" : "Screen Live"}
                    </div>
                  )}
                </div>

                {/* Vision controls */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {mode === "camera" ? (
                      <>
                        <button
                          type="button"
                          onClick={() => (cameraActive ? stopMediaPreview() : void startCamera())}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
                        >
                          {cameraActive ? <CameraOff className="h-3.5 w-3.5 text-rose-400" /> : <Camera className="h-3.5 w-3.5" />}
                          {cameraActive ? "Stop Camera" : "Start Camera"}
                        </button>
                        {cameraActive && (
                          <button
                            type="button"
                            onClick={() => {
                              const next = facingMode === "user" ? "environment" : "user";
                              setFacingMode(next);
                              void startCamera(next);
                            }}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
                          >
                            Flip Camera
                          </button>
                        )}
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => (screenActive ? stopMediaPreview() : void startScreenShare())}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
                      >
                        {screenActive ? <MonitorOff className="h-3.5 w-3.5 text-rose-400" /> : <Monitor className="h-3.5 w-3.5" />}
                        {screenActive ? "Stop Sharing" : "Start Screen Share"}
                      </button>
                    )}

                    <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-white/10 bg-zinc-900/80 px-3 py-1.5 text-xs text-zinc-300">
                      <input
                        type="checkbox"
                        checked={autoVision}
                        disabled={!cameraActive && !screenActive}
                        onChange={(e) => setAutoVision(e.target.checked)}
                        className="accent-violet-500"
                      />
                      Auto-watch (6s)
                    </label>
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleAnalyzeFrame()}
                    disabled={visionBusy || (!cameraActive && !screenActive)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-cyan-600 px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-cyan-500 disabled:opacity-40"
                  >
                    {visionBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                    {mode === "screen" ? "Analyze Screen" : "Analyze Frame"}
                  </button>
                </div>
                <canvas ref={canvasRef} className="hidden" />
              </div>
            )}

            {(mode === "duplex" || mode === "translate") && (
              <div className="flex flex-col items-center gap-6">
                {/* Pulsing Conversational Orb */}
                <div className="relative flex h-56 w-56 items-center justify-center">
                  <div
                    className={`absolute inset-0 rounded-full bg-gradient-to-tr ${orbGradient} opacity-20 blur-2xl transition-all duration-500 ${
                      duplexState === "speaking" || duplexState === "listening" ? "scale-125 animate-pulse" : "scale-95"
                    }`}
                  />
                  <div
                    className={`absolute inset-5 rounded-full border border-white/15 transition-transform duration-500 ${
                      duplexState === "listening" || duplexState === "speaking" ? "animate-ping opacity-20" : "opacity-0"
                    }`}
                  />
                  <div
                    className={`relative flex h-40 w-40 items-center justify-center rounded-full bg-gradient-to-br ${orbGradient} shadow-2xl transition-transform duration-300 ${
                      duplexState === "speaking"
                        ? "scale-110"
                        : duplexState === "listening"
                          ? "scale-105"
                          : duplexState === "thinking"
                            ? "animate-pulse scale-100"
                            : "scale-95"
                    }`}
                  >
                    <div className="flex h-32 w-32 items-center justify-center rounded-full bg-zinc-950/35 backdrop-blur-sm">
                      {duplexState === "thinking" || translateBusy ? (
                        <Loader2 className="h-10 w-10 animate-spin text-white" />
                      ) : mode === "translate" ? (
                        <Languages className="h-10 w-10 text-white" />
                      ) : (
                        <AudioWaveform className="h-10 w-10 text-white" />
                      )}
                    </div>
                  </div>
                </div>

                <div className="text-center">
                  <p className="text-base font-medium text-white">
                    {mode === "translate"
                      ? `Live Translator: ${LANGUAGES.find((l) => l.code === sourceLang)?.label} → ${LANGUAGES.find((l) => l.code === targetLang)?.label}`
                      : duplexState === "listening"
                        ? "Go ahead, I’m listening…"
                        : duplexState === "speaking"
                          ? "Speaking — tap Interrupt or speak to barge in"
                          : duplexState === "thinking"
                            ? "Reasoning & synthesizing voice…"
                            : "Tap the microphone to begin real-time voice"}
                  </p>
                  {interimText && (
                    <p className="mt-2 max-w-md rounded-xl border border-emerald-500/20 bg-emerald-500/10 px-3 py-1.5 text-xs italic text-emerald-200">
                      “{interimText}”
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* Audio Visualizer Bars */}
            <div className="mt-6 flex h-12 w-full max-w-md items-center justify-center gap-1">
              {audioLevels.map((lvl, idx) => (
                <div
                  key={idx}
                  className={`w-1.5 rounded-full transition-all duration-75 ${
                    duplexState === "speaking"
                      ? "bg-gradient-to-t from-cyan-500 to-violet-400"
                      : duplexState === "listening"
                        ? "bg-gradient-to-t from-emerald-500 to-teal-300"
                        : duplexState === "thinking"
                          ? "bg-violet-400/70"
                          : "bg-zinc-700"
                  }`}
                  style={{ height: `${Math.max(10, Math.round(lvl * 44))}px` }}
                />
              ))}
            </div>

            {/* Primary Controls */}
            <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
              <button
                type="button"
                onClick={() => void toggleMic()}
                className={`inline-flex items-center gap-2 rounded-2xl px-5 py-3 text-sm font-semibold shadow-lg transition ${
                  micActive
                    ? "bg-emerald-500 text-zinc-950 shadow-emerald-500/30 hover:bg-emerald-400"
                    : "bg-white text-zinc-950 shadow-white/10 hover:bg-zinc-200"
                }`}
              >
                {micActive ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
                {micActive ? "Mic Active" : "Start Mic"}
              </button>

              {duplexState === "speaking" && (
                <button
                  type="button"
                  onClick={handleBargeIn}
                  className="inline-flex items-center gap-2 rounded-2xl border border-amber-500/40 bg-amber-500/15 px-4 py-3 text-sm font-semibold text-amber-200 transition hover:bg-amber-500/25"
                >
                  <Hand className="h-4 w-4" />
                  Barge-In / Interrupt
                </button>
              )}

              <button
                type="button"
                onClick={() => setAutoSpeak((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-2xl border px-3.5 py-3 text-xs font-medium transition ${
                  autoSpeak
                    ? "border-cyan-500/30 bg-cyan-500/10 text-cyan-200"
                    : "border-white/10 bg-zinc-900 text-zinc-400"
                }`}
              >
                <Volume2 className="h-3.5 w-3.5" />
                Auto-TTS {autoSpeak ? "On" : "Off"}
              </button>

              <button
                type="button"
                onClick={handleClose}
                className="inline-flex items-center gap-1.5 rounded-2xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs font-semibold text-rose-300 transition hover:bg-rose-500/20"
              >
                <Square className="h-3.5 w-3.5" />
                End Session
              </button>
            </div>
            {!speechSupported && (
              <p className="mt-3 text-[11px] text-amber-300/80">
                Browser Web Speech API unavailable — use the text box on the right to converse or translate.
              </p>
            )}
          </div>

          {/* Right Panel: Live Transcript */}
          <div className="flex min-h-[280px] flex-col bg-zinc-950/80 lg:col-span-5">
            <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
              <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Live Transcript</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowThoughts((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200"
                >
                  Thoughts {showThoughts ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                </button>
                <button
                  type="button"
                  onClick={() => setTranscripts([])}
                  className="text-[11px] text-zinc-500 hover:text-zinc-300"
                >
                  Clear
                </button>
              </div>
            </div>

            <div className="flex-1 space-y-3 overflow-y-auto p-4">
              {transcripts.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center text-center text-zinc-500">
                  <AudioWaveform className="mb-2 h-8 w-8 opacity-40" />
                  <p className="text-xs">Your live conversation, vision answers, or translations will appear here.</p>
                </div>
              ) : (
                transcripts.map((entry) => (
                  <div
                    key={entry.id}
                    className={`rounded-2xl border p-3 text-xs leading-relaxed ${
                      entry.role === "user"
                        ? "ml-6 border-violet-500/25 bg-violet-500/10 text-violet-100"
                        : "mr-6 border-white/10 bg-zinc-900/80 text-zinc-200"
                    }`}
                  >
                    <div className="mb-1 flex items-center justify-between text-[10px] uppercase tracking-wider text-zinc-400">
                      <span>{entry.role === "user" ? "You" : "OmniStudio AI"}</span>
                      <span>{entry.timestamp}</span>
                    </div>
                    {entry.imagePreview && (
                      <img
                        src={entry.imagePreview}
                        alt="Captured frame"
                        className="mb-2 max-h-28 rounded-lg border border-white/10 object-cover"
                      />
                    )}
                    {showThoughts && entry.thought && (
                      <div className="mb-2 rounded-lg border border-white/5 bg-zinc-950/60 p-2 font-mono text-[10px] text-zinc-400">
                        {entry.thought}
                      </div>
                    )}
                    <p className="whitespace-pre-wrap">{entry.text}</p>
                    {entry.translation && (
                      <div className="mt-2 flex items-center justify-between border-t border-white/5 pt-1.5 text-[10px] text-cyan-300">
                        <span>
                          {entry.translation.sourceLang.toUpperCase()} → {entry.translation.targetLang.toUpperCase()}
                        </span>
                        <button
                          type="button"
                          onClick={() => void speakWithTTS(entry.translation!.translatedText, pickVoiceForLocale(entry.translation!.targetLang))}
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-white/10"
                        >
                          <Volume2 className="h-3 w-3" /> Replay
                        </button>
                      </div>
                    )}
                  </div>
                ))
              )}
              <div ref={scrollEndRef} />
            </div>

            {/* Text fallback / vision question input */}
            <form onSubmit={handleSubmitDraft} className="flex items-center gap-2 border-t border-white/10 bg-zinc-900/60 p-3">
              <input
                type="text"
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                placeholder={
                  mode === "camera"
                    ? "Ask about what the camera sees…"
                    : mode === "screen"
                      ? "Ask about your screen…"
                      : mode === "translate"
                        ? "Type phrase to translate & speak…"
                        : "Or type a message to send…"
                }
                className="flex-1 rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 placeholder-zinc-500 outline-none focus:border-violet-500/50"
              />
              <button
                type="submit"
                disabled={!draftText.trim() || visionBusy || translateBusy}
                className="flex h-9 w-9 items-center justify-center rounded-xl bg-violet-600 text-white transition hover:bg-violet-500 disabled:opacity-40"
                title="Send"
              >
                <Send className="h-4 w-4" />
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}

export default VoiceLiveModal;
