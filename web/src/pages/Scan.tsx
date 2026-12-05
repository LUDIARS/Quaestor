import { useState } from "react";
import { ManualShutter } from "../scan/ManualShutter.js";
import { ArScanner } from "../scan/ArScanner.js";
import { DocumentShutter } from "../scan/DocumentShutter.js";
import { ReceiptQueue } from "../components/ReceiptQueue.js";

type ScanMode = "manual" | "ar";
/** 撮る対象。 レシートスキャンと書類スキャンは受け皿が別 (spec/feature/scan-documents.md) */
type ScanTarget = "receipt" | "document";

const MODE_KEY = "quaestor.scan.mode";
const TARGET_KEY = "quaestor.scan.target";

function loadMode(): ScanMode {
  try {
    const v = localStorage.getItem(MODE_KEY);
    if (v === "manual" || v === "ar") return v;
  } catch { /* ignore */ }
  return "manual"; // 既定は手動シャッター
}

function loadTarget(): ScanTarget {
  try {
    if (localStorage.getItem(TARGET_KEY) === "document") return "document";
  } catch { /* ignore */ }
  return "receipt";
}

/**
 * 取り込みページ。 撮る対象でレシートスキャンと書類スキャンを分ける。
 *  - レシート: manual (パシャパシャ手動シャッター、 既定) / ar (白枠を自動検出して自動キャプチャ、 opt-in)
 *  - 書類    : 給与明細・源泉徴収票・検収書など。 書類として保存し、 明細だけは明細取込へ流す
 * 切替と解析キュー ([[ReceiptQueue]]) はカメラの下に出す (カメラをファーストビューに)。
 *
 * @implements SPEC-SCAN-DOC-005 (spec/feature/scan-documents.md)
 */
export function Scan() {
  const [mode, setMode] = useState<ScanMode>(loadMode());
  const [target, setTarget] = useState<ScanTarget>(loadTarget());
  function changeMode(m: ScanMode) {
    setMode(m);
    try { localStorage.setItem(MODE_KEY, m); } catch { /* ignore */ }
  }
  function changeTarget(t: ScanTarget) {
    setTarget(t);
    try { localStorage.setItem(TARGET_KEY, t); } catch { /* ignore */ }
  }

  return (
    <div>
      <h1 className="sr-only">書類撮影</h1>
      {target === "document"
        ? <DocumentShutter />
        : (mode === "manual" ? <ManualShutter /> : <ArScanner />)}

      {/* 切替はカメラの下 (カメラをファーストビューに置く) */}
      <div className="flex items-center gap-2" style={{ margin: "0.5rem 0" }}>
        <span className="text-xs text-subtle">撮る対象:</span>
        <ModeButton active={target === "receipt"} onClick={() => changeTarget("receipt")}>レシート</ModeButton>
        <ModeButton active={target === "document"} onClick={() => changeTarget("document")}>書類</ModeButton>
      </div>
      {target === "receipt" && (
        <div className="flex items-center gap-2" style={{ margin: "0.5rem 0" }}>
          <span className="text-xs text-subtle">撮影方式:</span>
          <ModeButton active={mode === "manual"} onClick={() => changeMode("manual")}>手動シャッター</ModeButton>
          <ModeButton active={mode === "ar"} onClick={() => changeMode("ar")}>AR 自動検出</ModeButton>
        </div>
      )}

      {target === "receipt" && <ReceiptQueue origin="scan tab" />}
    </div>
  );
}

function ModeButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      className={active ? "fd-btn" : "fd-btn-ghost"}
      style={{ padding: "0.15rem 0.6rem", fontSize: "0.8rem" }}
      onClick={onClick}
      aria-pressed={active}
    >
      {children}
    </button>
  );
}
