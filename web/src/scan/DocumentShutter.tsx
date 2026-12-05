/**
 * 書類スキャン (手動シャッター)。 レシートスキャンとは別の受け皿 (/v1/documents) へ送る。
 * 撮影後はサーバ側で読み取りが走り、 この画面は数秒ごとに状態を取り直して表示する。
 *
 * @implements SPEC-SCAN-DOC-005 (spec/feature/scan-documents.md)
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useCamera } from "./useCamera.js";
import { captureFrame } from "./captureUpload.js";
import { getDocument, uploadDocument, type ScannedDocumentView } from "./documentsApi.js";
import { DocumentCard } from "./DocumentCard.js";

interface DocShot {
  id: string;
  doc: ScannedDocumentView | null;
  /** 明細として既存の取込へ流れた (書類としては残らない) */
  routed: boolean;
}

const POLL_MS = 4000;

export function DocumentShutter() {
  const { videoRef, running, error } = useCamera();
  const [shots, setShots] = useState<DocShot[]>([]);
  const [capturing, setCapturing] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const lockRef = useRef(false);

  const shoot = useCallback(async () => {
    if (lockRef.current) return;
    const video = videoRef.current;
    if (!video || video.videoWidth === 0) return;
    lockRef.current = true;
    setCapturing(true);
    setFailure(null);
    try {
      // 書類は文字が細かいのでレシートより大きく撮る
      const frame = await captureFrame(video, { maxDim: 1600, quality: 0.92 });
      const doc = await uploadDocument({ b64: frame.b64, metadata: { source: "document-shutter", w: frame.w, h: frame.h } });
      setShots((prev) => [{ id: doc.id, doc, routed: false }, ...prev]);
    } catch (e: unknown) {
      setFailure(e instanceof Error ? e.message : String(e));
    } finally {
      lockRef.current = false;
      setCapturing(false);
    }
  }, [videoRef]);

  // 読み取り中の書類だけ取り直す
  useEffect(() => {
    const pending = shots.filter((s) => !s.routed && (!s.doc || s.doc.ocr_status === "pending" || s.doc.ocr_status === "processing"));
    if (pending.length === 0) return;
    const t = setTimeout(() => {
      void Promise.all(pending.map(async (s) => ({ id: s.id, doc: await getDocument(s.id).catch(() => s.doc) })))
        .then((updates) => setShots((prev) => prev.map((s) => {
          const u = updates.find((x) => x.id === s.id);
          if (!u) return s;
          return u.doc ? { ...s, doc: u.doc } : { ...s, routed: true };
        })));
    }, POLL_MS);
    return () => clearTimeout(t);
  }, [shots]);

  return (
    <div>
      <div className="scan-stage" style={{ position: "relative", maxWidth: 480 }}>
        <video ref={videoRef} playsInline muted style={{ width: "100%", borderRadius: 8, background: "#000" }} />
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", margin: "0.5rem 0", flexWrap: "wrap" }}>
        <button type="button" className="fd-btn" disabled={!running || capturing} onClick={() => void shoot()}>
          {capturing ? "送信中…" : "書類を撮る"}
        </button>
        {error && <span className="error">{error}</span>}
        {failure && <span className="error">送信できませんでした: {failure}</span>}
        <span className="text-xs text-subtle">
          給与明細・源泉徴収票・検収書・契約書など。 クレカ / 銀行の明細は明細取込へ流れます
        </span>
      </div>
      <div style={{ display: "grid", gap: "0.5rem" }}>
        {shots.map((s) => (s.doc || s.routed) && (
          <DocumentCard key={s.id} doc={s.doc!} routedToStatement={s.routed} />
        ))}
      </div>
    </div>
  );
}
