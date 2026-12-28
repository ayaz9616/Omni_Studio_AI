import React, { useEffect, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import mammoth from "mammoth";
import * as XLSX from "xlsx";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  Highlighter,
  Loader2,
  Search,
  X,
  ZoomIn,
  ZoomOut
} from "lucide-react";
import { api, downloadAuthFile, fetchAuthBlob } from "../../api/client";
import { useAppStore } from "../../store/appStore";
import type { FilePreviewData, FileRecord } from "../../types";
import { MarkdownRenderer } from "../chat/MarkdownRenderer";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface InlineFileViewerProps {
  file: FileRecord;
}

function detectKind(file: FileRecord): string {
  const k = (file.file_kind || "").toLowerCase();
  const ext = file.filename.split(".").pop()?.toLowerCase() ?? "";
  if (k === "pdf" || ext === "pdf" || file.mime_type === "application/pdf") return "pdf";
  if (k === "docx" || ext === "docx" || ext === "doc") return "docx";
  if (k === "xlsx" || ["xlsx", "xls", "csv"].includes(ext)) return ext === "csv" ? "csv" : "xlsx";
  if (k === "pptx" || ["pptx", "ppt"].includes(ext)) return "pptx";
  if (k === "image" || file.mime_type.startsWith("image/")) return "image";
  if (k === "audio" || file.mime_type.startsWith("audio/")) return "audio";
  if (k === "video" || file.mime_type.startsWith("video/")) return "video";
  if (["md", "markdown"].includes(ext)) return "markdown";
  return k || "text";
}

const PdfRenderer: React.FC<{
  buffer: ArrayBuffer;
  initialPage: number | null;
  highlight: string | null;
}> = ({ buffer, initialPage, highlight }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [pageNum, setPageNum] = useState(initialPage || 1);
  const [pageInput, setPageInput] = useState(String(initialPage || 1));
  const [scale, setScale] = useState(1.2);
  const [searchQuery, setSearchQuery] = useState(highlight ? highlight.slice(0, 48) : "");
  const [searchMatches, setSearchMatches] = useState<number[]>([]);
  const [searching, setSearching] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const task = pdfjsLib.getDocument({ data: buffer.slice(0) });
    task.promise
      .then((doc) => {
        if (cancelled) return;
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        const start = initialPage && initialPage >= 1 && initialPage <= doc.numPages ? initialPage : 1;
        setPageNum(start);
        setPageInput(String(start));
      })
      .catch((err) => {
        if (!cancelled) setPageError(err instanceof Error ? err.message : "Failed to load PDF");
      });
    return () => {
      cancelled = true;
      void task.destroy();
    };
  }, [buffer, initialPage]);

  useEffect(() => {
    if (!pdfDoc || !canvasRef.current) return;
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    pdfDoc.getPage(pageNum).then((page) => {
      if (cancelled || !canvasRef.current) return;
      const viewport = page.getViewport({ scale });
      const canvas = canvasRef.current;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      renderTask = page.render({ canvasContext: ctx, viewport });
      renderTask.promise.catch(() => {});
    });
    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [pdfDoc, pageNum, scale]);

  const runSearch = async () => {
    if (!pdfDoc || !searchQuery.trim()) return;
    setSearching(true);
    const needle = searchQuery.trim().toLowerCase();
    const hits: number[] = [];
    for (let i = 1; i <= pdfDoc.numPages; i++) {
      try {
        const p = await pdfDoc.getPage(i);
        const txt = await p.getTextContent();
        const combined = txt.items.map((it: any) => it.str || "").join(" ").toLowerCase();
        if (combined.includes(needle)) hits.push(i);
      } catch {
        // skip page
      }
    }
    setSearchMatches(hits);
    if (hits.length > 0) {
      setPageNum(hits[0]);
      setPageInput(String(hits[0]));
    }
    setSearching(false);
  };

  const goPage = (n: number) => {
    const clamped = Math.max(1, Math.min(numPages || 1, n));
    setPageNum(clamped);
    setPageInput(String(clamped));
  };

  if (pageError) {
    return <div className="p-6 text-xs text-rose-400">{pageError}</div>;
  }

  return (
    <div className="h-full flex flex-col">
      {/* Toolbar */}
      <div className="px-3 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={pageNum <= 1}
            onClick={() => goPage(pageNum - 1)}
            className="p-1 rounded-lg hover:bg-[var(--bg-hover)] disabled:opacity-35"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <input
            value={pageInput}
            onChange={(e) => setPageInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const n = Number(pageInput);
                if (!Number.isNaN(n)) goPage(n);
              }
            }}
            onBlur={() => {
              const n = Number(pageInput);
              if (!Number.isNaN(n)) goPage(n);
              else setPageInput(String(pageNum));
            }}
            className="w-10 text-center rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-mono py-0.5 outline-none"
          />
          <span className="text-xs font-mono text-[var(--text-muted)]">/ {numPages || "—"}</span>
          <button
            type="button"
            disabled={pageNum >= numPages}
            onClick={() => goPage(pageNum + 1)}
            className="p-1 rounded-lg hover:bg-[var(--bg-hover)] disabled:opacity-35"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setScale((s) => Math.max(0.6, Number((s - 0.15).toFixed(2))))}
            className="p-1 rounded-lg hover:bg-[var(--bg-hover)]"
            title="Zoom out"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="text-[11px] font-mono w-10 text-center text-[var(--text-secondary)]">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(2.6, Number((s + 0.15).toFixed(2))))}
            className="p-1 rounded-lg hover:bg-[var(--bg-hover)]"
            title="Zoom in"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-1">
          <div className="flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2 py-0.5">
            <Search className="w-3 h-3 text-[var(--text-muted)]" />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void runSearch();
              }}
              placeholder="Find text..."
              className="w-24 sm:w-32 bg-transparent text-xs outline-none"
            />
          </div>
          <button
            type="button"
            disabled={searching}
            onClick={() => void runSearch()}
            className="px-2 py-1 rounded-lg bg-indigo-500/20 text-indigo-300 text-[11px] font-medium"
          >
            {searching ? "..." : "Find"}
          </button>
        </div>
      </div>

      {/* Visual Citation Highlight banner */}
      {highlight && (
        <div className="px-3 py-2 border-b border-amber-500/30 bg-amber-500/12 flex items-start gap-2 text-xs text-amber-200 dark:text-amber-300 shrink-0">
          <Highlighter className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-400" />
          <span className="line-clamp-2 italic">“{highlight}”</span>
        </div>
      )}

      {/* Search hit pills */}
      {searchMatches.length > 0 && (
        <div className="px-3 py-1.5 border-b border-[var(--border-subtle)] flex items-center gap-1.5 overflow-x-auto text-[11px] shrink-0">
          <span className="text-[var(--text-muted)] shrink-0">Matches:</span>
          {searchMatches.map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => goPage(p)}
              className={`px-2 py-0.5 rounded font-mono ${
                pageNum === p
                  ? "bg-amber-500/25 text-amber-300 border border-amber-500/40"
                  : "bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
              }`}
            >
              p.{p}
            </button>
          ))}
        </div>
      )}

      {/* Canvas area */}
      <div className="flex-1 overflow-auto p-4 bg-zinc-900/40 flex justify-center">
        {!pdfDoc ? (
          <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] py-12">
            <Loader2 className="w-4 h-4 animate-spin" /> Rendering PDF...
          </div>
        ) : (
          <canvas ref={canvasRef} className="shadow-2xl rounded-sm bg-white" />
        )}
      </div>
    </div>
  );
};

export const InlineFileViewer: React.FC<InlineFileViewerProps> = ({ file }) => {
  const closeSidePane = useAppStore((s) => s.closeSidePane);
  const activeViewerPage = useAppStore((s) => s.activeViewerPage);
  const activeViewerHighlight = useAppStore((s) => s.activeViewerHighlight);

  const kind = detectKind(file);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pdfBuffer, setPdfBuffer] = useState<ArrayBuffer | null>(null);
  const [docxHtml, setDocxHtml] = useState<string | null>(null);
  const [sheets, setSheets] = useState<Array<{ name: string; rows: Array<Array<string | number | boolean | null>> }>>([]);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [slides, setSlides] = useState<Array<{ index: number; title?: string; text?: string; notes?: string; bullets?: string[] }>>([]);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;

    setLoading(true);
    setError(null);
    setPdfBuffer(null);
    setDocxHtml(null);
    setSheets([]);
    setSlides([]);
    setTextContent(null);
    setBlobUrl(null);
    setActiveSheetIdx(0);

    const load = async () => {
      try {
        if (kind === "pdf") {
          const res = await fetchAuthBlob(`/files/${file.id}/raw`);
          const buf = await res.arrayBuffer();
          if (active) setPdfBuffer(buf);
        } else if (kind === "image" || kind === "audio" || kind === "video") {
          const res = await fetchAuthBlob(`/files/${file.id}/raw`);
          const blob = await res.blob();
          createdUrl = URL.createObjectURL(blob);
          if (active) setBlobUrl(createdUrl);
        } else if (kind === "docx") {
          try {
            const res = await fetchAuthBlob(`/files/${file.id}/raw`);
            const buf = await res.arrayBuffer();
            const converted = await mammoth.convertToHtml({ arrayBuffer: buf });
            if (active) setDocxHtml(converted.value);
          } catch {
            const preview = await api.get<FilePreviewData>(`/files/${file.id}/preview`);
            if (active) {
              if (preview.html) setDocxHtml(preview.html);
              else setTextContent(preview.text ?? "");
            }
          }
        } else if (kind === "xlsx" || kind === "csv") {
          try {
            const res = await fetchAuthBlob(`/files/${file.id}/raw`);
            const buf = await res.arrayBuffer();
            const wb = XLSX.read(buf, { type: "array" });
            const parsed = wb.SheetNames.map((name) => {
              const sheet = wb.Sheets[name];
              const rows = XLSX.utils.sheet_to_json(sheet, { header: 1 }) as Array<Array<string | number | boolean | null>>;
              return { name, rows: rows.slice(0, 500) };
            });
            if (active) setSheets(parsed);
          } catch {
            const preview = await api.get<FilePreviewData>(`/files/${file.id}/preview`);
            if (active) {
              if (Array.isArray(preview.sheets) && preview.sheets.length) setSheets(preview.sheets);
              else setTextContent(preview.text ?? "");
            }
          }
        } else if (kind === "pptx") {
          const preview = await api.get<FilePreviewData>(`/files/${file.id}/preview`);
          if (active) {
            if (Array.isArray(preview.slides) && preview.slides.length) setSlides(preview.slides);
            else setTextContent(preview.text ?? "");
          }
        } else {
          try {
            const preview = await api.get<FilePreviewData>(`/files/${file.id}/preview`);
            if (active) setTextContent(preview.text ?? "");
          } catch {
            const res = await fetchAuthBlob(`/files/${file.id}/raw`);
            const txt = await res.text();
            if (active) setTextContent(txt);
          }
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : "Failed to load file preview");
      } finally {
        if (active) setLoading(false);
      }
    };

    void load();
    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [file.id, kind]);

  const currentSheet = sheets[activeSheetIdx];
  const ext = file.filename.split(".").pop()?.toLowerCase() ?? "text";

  return (
    <div className="h-full flex flex-col bg-[var(--bg-surface)]">
      {/* Header */}
      <div className="h-14 px-3 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-cyan-500/15 text-cyan-400 flex items-center justify-center shrink-0">
            <FileText className="w-4 h-4" />
          </div>
          <div className="min-w-0 leading-tight">
            <div className="text-xs font-semibold text-[var(--text-primary)] truncate">{file.filename}</div>
            <div className="text-[10px] font-mono text-[var(--text-muted)] uppercase">
              {kind}
              {file.size_bytes > 0 ? ` · ${(file.size_bytes / 1024).toFixed(1)} KB` : ""}
              {file.page_count ? ` · ${file.page_count}p` : ""}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => void downloadAuthFile(`/files/${file.id}/raw`, file.filename)}
            title="Download file"
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <Download className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={closeSidePane}
            title="Close viewer"
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Viewer body */}
      <div className="flex-1 min-h-0 overflow-hidden">
        {loading ? (
          <div className="h-full flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
            <Loader2 className="w-4 h-4 animate-spin text-indigo-400" /> Loading preview...
          </div>
        ) : error ? (
          <div className="p-6 text-xs text-rose-400">{error}</div>
        ) : kind === "pdf" && pdfBuffer ? (
          <PdfRenderer
            buffer={pdfBuffer}
            initialPage={activeViewerPage}
            highlight={activeViewerHighlight}
          />
        ) : kind === "docx" && docxHtml !== null ? (
          <div className="h-full overflow-y-auto p-6 bg-white text-zinc-900">
            <div className="max-w-2xl mx-auto prose prose-sm" dangerouslySetInnerHTML={{ __html: docxHtml }} />
          </div>
        ) : (kind === "xlsx" || kind === "csv") && sheets.length > 0 ? (
          <div className="h-full flex flex-col">
            {sheets.length > 1 && (
              <div className="px-2 py-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 flex items-center gap-1 overflow-x-auto shrink-0">
                {sheets.map((s, idx) => (
                  <button
                    key={s.name}
                    type="button"
                    onClick={() => setActiveSheetIdx(idx)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-medium whitespace-nowrap ${
                      idx === activeSheetIdx
                        ? "bg-[var(--bg-surface)] text-indigo-400 border border-[var(--border-subtle)]"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {s.name}
                  </button>
                ))}
              </div>
            )}
            <div className="flex-1 overflow-auto">
              <table className="w-full text-xs border-collapse font-mono">
                <tbody>
                  {currentSheet?.rows.map((row, rIdx) => (
                    <tr key={rIdx} className={rIdx === 0 ? "bg-[var(--bg-elevated)] font-semibold sticky top-0" : "hover:bg-[var(--bg-hover)]"}>
                      <td className="px-2 py-1 border border-[var(--border-subtle)] text-[var(--text-muted)] bg-[var(--bg-elevated)]/60 text-right w-10 select-none">
                        {rIdx + 1}
                      </td>
                      {row.map((cell, cIdx) => (
                        <td key={cIdx} className="px-2.5 py-1 border border-[var(--border-subtle)] whitespace-nowrap max-w-[260px] truncate">
                          {cell === null || cell === undefined ? "" : String(cell)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : kind === "pptx" && slides.length > 0 ? (
          <div className="h-full overflow-y-auto p-4 space-y-4">
            {slides.map((slide, idx) => (
              <div
                key={idx}
                className="rounded-2xl border border-[var(--border-default)] bg-[var(--bg-elevated)] p-5 shadow-sm space-y-2"
              >
                <div className="flex items-center justify-between text-[10px] font-mono text-[var(--text-muted)]">
                  <span>SLIDE {slide.index ?? idx + 1}</span>
                </div>
                {slide.title && <h3 className="text-sm font-semibold text-[var(--text-primary)]">{slide.title}</h3>}
                {slide.text && <p className="text-xs text-[var(--text-secondary)] whitespace-pre-wrap leading-relaxed">{slide.text}</p>}
                {slide.bullets && slide.bullets.length > 0 && (
                  <ul className="list-disc pl-5 text-xs text-[var(--text-secondary)] space-y-1">
                    {slide.bullets.map((b, i) => (
                      <li key={i}>{b}</li>
                    ))}
                  </ul>
                )}
                {slide.notes && (
                  <div className="pt-2 border-t border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)] italic">
                    Notes: {slide.notes}
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : kind === "image" && blobUrl ? (
          <div className="h-full overflow-auto p-4 flex items-center justify-center bg-black/30">
            <img src={blobUrl} alt={file.filename} className="max-w-full max-h-full object-contain rounded-lg shadow-xl" />
          </div>
        ) : kind === "audio" && blobUrl ? (
          <div className="h-full flex flex-col items-center justify-center p-8 gap-4">
            <div className="w-16 h-16 rounded-2xl omni-gradient-bg flex items-center justify-center shadow-[var(--shadow-glow)]">
              <FileText className="w-8 h-8 text-white" />
            </div>
            <p className="text-sm font-medium text-[var(--text-primary)]">{file.filename}</p>
            <audio controls src={blobUrl} className="w-full max-w-md" />
          </div>
        ) : kind === "video" && blobUrl ? (
          <div className="h-full flex items-center justify-center p-4 bg-black">
            <video controls src={blobUrl} className="max-w-full max-h-full rounded-lg" />
          </div>
        ) : kind === "markdown" && textContent !== null ? (
          <div className="h-full overflow-y-auto p-5">
            <MarkdownRenderer content={textContent} />
          </div>
        ) : (
          <div className="h-full overflow-auto p-4">
            <MarkdownRenderer content={`\`\`\`${ext === "text" ? "txt" : ext}\n${textContent ?? ""}\n\`\`\``} />
          </div>
        )}
      </div>
    </div>
  );
};
