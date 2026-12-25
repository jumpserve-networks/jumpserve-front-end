"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { PDFDocumentProxy, RenderTask } from "unpdf/pdfjs";

const SourcePdf = createContext<PDFDocumentProxy | null | undefined>(null);

export function PaperPdfSource({ sourceHref, children }: { sourceHref: string; children: ReactNode }) {
  const [loaded, setLoaded] = useState<{ href: string; pdf: PDFDocumentProxy | null }>();

  useEffect(() => {
    const controller = new AbortController();
    let pdfDocument: PDFDocumentProxy | undefined;
    async function load() {
      try {
        // The download route checks access and redirects to the approved PDF attachment.
        const response = await fetch(sourceHref, { cache: "no-store", referrerPolicy: "no-referrer",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]) });
        if (!response.ok) throw new Error("Source PDF unavailable.");
        const { getDocumentProxy, registerImageDecoders } = await import("unpdf");
        registerImageDecoders();
        const data = await response.arrayBuffer();
        controller.signal.throwIfAborted();
        pdfDocument = await getDocumentProxy(data, { maxImageSize: 16_777_216, canvasMaxAreaInBytes: 67_108_864 });
        if (controller.signal.aborted) {
          await pdfDocument.loadingTask.destroy();
          return;
        }
        setLoaded({ href: sourceHref, pdf: pdfDocument });
      } catch {
        if (!controller.signal.aborted) setLoaded({ href: sourceHref, pdf: null });
      }
    }
    void load();
    return () => {
      controller.abort();
      if (pdfDocument) void pdfDocument.loadingTask.destroy().catch(() => {});
    };
  }, [sourceHref]);

  const pdf = loaded?.href === sourceHref ? loaded.pdf : undefined;
  return <SourcePdf value={pdf}>{children}</SourcePdf>;
}

export function usePaperPdf() {
  return useContext(SourcePdf);
}

export function usePaperPageCanvas(pageNumber: number) {
  const pdf = usePaperPdf();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [result, setResult] = useState<{ pdf: PDFDocumentProxy; pageNumber: number; ready: boolean }>();

  useEffect(() => {
    const target = canvas.current;
    if (!pdf || !target) return;
    let cancelled = false;
    let render: RenderTask | undefined;
    async function draw(document: PDFDocumentProxy, surface: HTMLCanvasElement) {
      try {
        const page = await document.getPage(pageNumber);
        if (cancelled) return;
        const { width, height } = page.getViewport({ scale: 1 });
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw new Error("Invalid PDF bounds.");
        const scale = Math.min(3, 1600 / Math.max(width, height));
        const viewport = page.getViewport({ scale });
        surface.width = Math.ceil(viewport.width);
        surface.height = Math.ceil(viewport.height);
        render = page.render({ canvas: surface, viewport, annotationMode: 0, background: "white" });
        await render.promise;
        if (!cancelled) setResult({ pdf: document, pageNumber, ready: true });
      } catch {
        if (!cancelled) setResult({ pdf: document, pageNumber, ready: false });
      }
    }
    void draw(pdf, target);
    return () => { cancelled = true; render?.cancel(); };
  }, [pdf, pageNumber]);

  const ready = result?.pdf === pdf && result?.pageNumber === pageNumber ? result.ready : undefined;
  return { canvas, ready };
}
