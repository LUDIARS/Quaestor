---
task: scan-documents-split
project: Quaestor
kind: 実装
created: 2026-12-05
memory_links: []
---

# レシートスキャンと書類スキャンを分け、 取り込み残しを書類へ回す

Actio: actio:9d56dcf3-d633-41d6-b24f-a7ce245fb9e4

## 依頼 (neco, 2026-12-05)

- Qs で給料明細と契約書のスキャンに対応し、 いま取り込まれていないものを取り込む
- レシートスキャンと書類スキャンで分ける
- pending になっている給与明細・源泉徴収票・検収書などを書類スキャンへ回す
- 書類の形は様々なので、 フォーマットは 2 枚以上同じ形のものが来てから作る
- クレカ明細はレシートスキャン含めて、 投入時に既存の取り込みフローへ流す

## 受入条件

- 書類スキャンで撮った書類が汎用の形で `scanned_documents` に入る (spec/feature/scan-documents.md SPEC-SCAN-DOC-001)
- 同じ形が 2 枚以上で書類フォーマットができる (SPEC-SCAN-DOC-002)
- 明細は既存の明細取込 (transactions) に入り、 書類として残らない (SPEC-SCAN-DOC-003)
- `npm run scan:triage` で取り込み残しを振り分けられる。 元レシートは消さない (SPEC-SCAN-DOC-004)
- 家計の支出・収入に二重計上しない
- Revisor 審査を通りマージ・反映し、 本番 DB で振り分けを実行して件数を報告する

## 後続 (別 task)

- 取込完了後、 給料 (またはフリーランス所得) のグラフを作り、 光熱費・家賃・クレカ利用額も載せる
