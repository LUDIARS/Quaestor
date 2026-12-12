# mail-intake

## 目的

Gmail の受信メールを決定的に分類し、請求書 PDF の取り込みとクラウド通知を行う。本文・添付本体・URL は DB、ログ、Discord に保存しない。

## 完了条件

- SPEC-MAIL-INTAKE-001: 同じ message_id は二度処理しない。
- SPEC-MAIL-INTAKE-002: 本文と添付本体を DB・ログ・Discord に出さない。
- SPEC-MAIL-INTAKE-003: Gmail 認証情報または webhook 未設定は disabled/skip として成功と区別する。
- SPEC-MAIL-INTAKE-004: 発行元・日付・金額が揃う PDF だけ receipts 化し既存投入・突合を通す。
  受領書類 (`inbound_documents`) はメール添付 (`source='mail'`) とスキャンした請求書 (`source='scan'`、
  `message_id` / `sha256` は NULL) を同じ台帳で持つ (schema v20)。 メール取込の処理はメール由来の行だけを作り、
  `message_id` が NULL であり得ることを前提にする (spec/feature/scan-document-kinds.md SPEC-SCAN-KIND-005)。
- SPEC-MAIL-INTAKE-005: ルールは先頭一致で、未一致は ignore とする。
- SPEC-MAIL-INTAKE-006: invoice/cloud_notice は結果にかかわらず message_id ごとに一通通知する。
- SPEC-MAIL-INTAKE-007: Duet の受け取りフォルダ (`mailIntake.duetInbox.dir`、env `QUAESTOR_DUET_INBOX_DIR` が優先) に置かれた
  請求書 PDF を、Gmail 取得と同じ請求書処理 (SHA-256 の重複はじき・PDF 抽出・receipts 化) で取り込む。Quaestor 自身の
  Gmail 認証に依らない補完経路 (2026-12-12、K.M. さん: Gmail 認証切れを避けるために Duet へ移す)。
  - フォルダは本社 PC の受け取り役セッション (Castra の `duet-pdf-inbox` スキル) が書く。PDF はフォルダ直下、メール側の情報は
    `.duet-inbox/meta/<sha256>.json` (`version`・`sha256`・`gmail_message_id`・`gmail_thread_id`?・`from_address`・`from_name`?・
    `subject`・`received_at` ISO 8601)。情報が無い・壊れている・別ファイルの sha256 の PDF は取り込まず理由を状態に出す。
  - 送り手が請求書として選んだメールなので、ルールの分類に関係なく invoice として扱う (一致したルールの番号は記録)。
    同じ Gmail message_id は二度処理しない (SPEC-MAIL-INTAKE-001)。通知・学習は行わない (Gmail の回収と同じ)。
  - フォルダ直下の `.pdf` だけを `intervalSec` (既定 300 秒、最短 60 秒) ごとに見る。ファイルは書き換えも削除もしない。
    設定したフォルダが無ければ起動を拒否する。状態は `GET /v1/mail/duet-inbox`、すぐ見るときは `POST /v1/mail/duet-inbox/import` (loopback のみ)。
    ログはファイル名と状態だけ (件名・差出人は出さない、SPEC-MAIL-INTAKE-002)。
