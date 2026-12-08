# 參與 discord-bot-spec

[English](CONTRIBUTING.md) | 繁體中文

開 issue 或 pull request 前請先讀完這份說明。內容以[英文版](CONTRIBUTING.md)為準。這個 repo 放的是 bot 與部署端各自實作的規格，改這裡就是改契約：審查先看語意，再看措辭。

以下規則適用於所有人，包括 AI coding agent（[AGENTS.md](AGENTS.md)）。

## 流程

1. 每個提案與會改變語意的修改，都先開 issue 並指派負責人，指派後才開工（見 [Issue](#issue)）。措辭修正、測試與工具可以直接開 pull request。
2. 從 `main` 開 branch。不要直接 push 到 `main`，所有變更都走 pull request。
3. 執行 `npm install`，會一併安裝檢查 commit 訊息的 git hook。
4. 修改完執行 `npm test`（用 schema 驗證範例、跑部署端檢查、驗證測試向量）。
5. 開 pull request 並填寫範本（見 [Pull request](#pull-request)）。CI 通過才能合併。
6. pull request 以 squash 合併，所以 pull request 標題會變成 `main` 上的 commit 訊息。

## 與 bot repo 共用的規則

實作這些規格的 bot repo 原封不動採用以下各節：[Commit 訊息](#commit-訊息)、[Pull request](#pull-request)、[Issue](#issue) 與 [Triage 與領域文件](#triage-與領域文件)。bot repo 自己的 CONTRIBUTING.md 指向這裡，只補上它特有的部分：commit scope、issue 表單與 pull request 範本。這幾節合併進來的修改，從此適用於所有 bot repo，bot repo 那邊不必跟著改。

## Commit 訊息

所有 commit 都必須遵守 [Conventional Commits 1.0.0](https://www.conventionalcommits.org/zh-hant/v1.0.0/)，而且用**英文**寫。

```
<type>(<可省略的 scope>): <祈使句的簡短摘要>

<可省略的 body：改了什麼、為什麼>

<可省略的 footer：BREAKING CHANGE: ...、Refs: #123>
```

- 可用的 type：`feat`、`fix`、`docs`、`style`、`refactor`、`perf`、`test`、`build`、`ci`、`chore`、`revert`。
- 標題最多 100 字元，摘要用小寫字母開頭，結尾不加句號。
- 破壞性變更在 type 後面加 `!`（`feat!: ...`），或加上 `BREAKING CHANGE:` footer（見[破壞性變更](#破壞性變更)）。
- 改規格時用哪個 type：
  - `feat`：新的規格、規格的新版本，或在 Draft 裡新增能力。
  - `fix`：修正 Draft，讓它表達原本的意思（自相矛盾、schema 放過文字禁止的東西）。
  - `docs`：不改語意的措辭、翻譯、README。
  - `test`：只動測試與部署端檢查；`ci`、`build`、`chore` 照一般用法。
- 建議的 scope（不強制）：`requirements`、`config-schema`、`js-module`、`gateway-protocol`、`gateway-filter`（各自包含規格連同它的 schema、範例、向量）、`schemas`（同時動多個 schema）、`examples`、`test-vectors`、`tools`、`runtime-node`（`runtimes/node/` 的 Node.js runtime）、`deps`。
- 範例：
  - `feat(requirements): add queue.minAttempts`
  - `fix(config-schema): reject defaults inside secret subtrees`
  - `docs(gateway-protocol): clarify the envelope field table`
  - `docs: add zh-TW translation of the contributing guide`

檢查分三層：

- **本機**：husky 的 `commit-msg` hook 執行 [commitlint](https://commitlint.js.org/)（設定在 `commitlint.config.js`）。
- **CI**：檢查 pull request 裡的每個 commit 和 pull request 標題（`.github/workflows/ci.yml`）。
- **審查**：`main` 只合併檢查通過的 pull request。

commit 前可以手動檢查訊息：`printf '%s\n' "<訊息>" | npx --no-install commitlint`。

## Pull request

- **一個 pull request 只處理一件事。** pull request 會 squash 成一個 commit，所以內容必須能用一個 Conventional Commits 標題說完。不相關的修改（例如新規則，加上另一份規格的措辭整理）拆成不同的 pull request。
- **標題**：Conventional Commits、英文、100 字元以內，規則和 commit 訊息完全相同。它會變成 `main` 上的 commit 訊息，CI 會檢查。Draft 的破壞性變更加 `!`。
- **說明**：用英文填完[範本](.github/pull_request_template.md)的每一節。每個勾選群組至少勾一項，不要刪掉群組。寫清楚 bot 要改什麼、部署端要改什麼。
- **Issue**：用 `Closes #<n>` 連結這個 pull request 解決的 issue；只是部分相關時用 `Refs #<n>`。
- **實作端**：如果修改需要 bot 或部署端跟著改，在說明裡寫出來，並附上那些專案已有的 pull request 或 issue。
- **Draft pull request** 用在還在進行中的工作。`npm test` 通過、範本填完，才標成 ready。
- **方便審查**：回應審查意見時加新的 commit（合併時反正會 squash）。審查者已經看過的歷史，除非對方要求，不要改寫。
- **合併**：CI 通過、所有審查討論都已解決，並由 maintainer 核准。只有 maintainer 能合併，而且一律 squash。

## Issue

請使用 issue 表單（[`.github/ISSUE_TEMPLATE/`](.github/ISSUE_TEMPLATE/)），空白 issue 已關閉。

| 表單 | 用途 |
|---|---|
| **Specification change** | 提議新增或修改規則、欄位、允許值或規格 |
| **Defect** | 文件之間互相矛盾、schema 放過文字禁止的東西（或反過來）、範例或測試向量錯誤、`tools/` 的 bug |

- **先認領再動工。** 這些 repo 有多人同時開發。每個提案與新功能（在 bot repo 就是每個 feature request）都先開 issue，並在任何人動工前指派給要做的人。先看 assignee：已經有別人認領時，先在 issue 裡跟對方講好再接手。一個 issue 只指派一人；不做了就把自己取消指派。pull request 用 `Closes #<n>` 連結該 issue。
- **語言**：英文。
- **標題**：`<area>: <summary>`，`<area>` 用上面的 commit scope（例如 `gateway-filter: allow string matching on message content`、`tools: check rejects a valid tarball`）。摘要用小寫字母開頭，結尾不加句號。
- **一個 issue 只談一個問題。** 寫出規格名稱、版本與章節（例如 `requirements v1 §5`）。
- **提案**先寫問題，再寫修改內容，接著寫 bot 要改什麼、部署端要改什麼，以及會不會破壞 Draft、需不需要出新版本。
- **資料規則**同樣適用（見[資料規則](#資料規則)）：issue 裡也不能出現真實的 token、ID、帳號或個人資訊。
- 一段文字能有兩種讀法，就是 defect：用 **Defect** 表單回報，並引用兩種讀法。

## Triage 與領域文件

細節寫在 [`docs/agents/`](docs/agents/)（英文），這個 repo 與所有 bot repo 都適用，人與 AI coding agent 都一樣：

- [`issue-tracker.md`](docs/agents/issue-tracker.md)：issue 放在你工作的那個 repo 的 GitHub Issues，寫法照 [Issue](#issue) 一節，並列出開、讀、指派、連結、關閉 issue 的指令。
- [`triage-labels.md`](docs/agents/triage-labels.md)：triage label `needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`，每個 repo 都要有，與它 issue 表單的 label 並存。
- [`domain.md`](docs/agents/domain.md)：單一 context 的領域文件，每個 repo 根目錄的 `GLOSSARY.md` 與 `docs/adr/`，第一次確定術語或決策時才建立。

bot repo 不複製這些檔案：它的 AGENTS.md 直接連到這裡。

## 規格規則

### 版本

- 每份規格各自有版本：`spec/<名稱>/v<N>.md`、`schemas/<名稱>/v<N>.json`、`test-vectors/<名稱>/v<N>.json`。
- **Draft**：還沒有被這個 repo 任何一個打了 tag 的版本收錄。可以修改，包括會讓照它寫的 bot 或部署端不再相容的修改；請在 pull request 說明。
- **已發佈**：一旦被打了 tag 的版本收錄，語意就永遠不變。只允許不改語意的編修（錯字、措辭、連結、範例、翻譯）。其他任何修改，包括新增選填欄位或新的允許值，都放進新的版本檔，與舊版並存；舊版保留。
- `spec/requirements/v<N>.md` 的版本對照表（Versioning 一節）必須保持正確：配套規格出新版本時，要一起發佈新的 `requirements` 版本。

### 一起更新

改變規格語意的 pull request，要在同一個 pull request 更新：

- `schemas/` 的 JSON Schema（如果這份規格有）；
- `examples/` 的範例；
- `test/` 的測試，包括 `tools/checks.mjs` 裡 schema 表達不了的部署端檢查；
- `test-vectors/` 的測試向量（如果有影響）；
- 其他規格與 `README.md` 裡的交叉引用。

新規則兩邊都要有測試：一份必須通過、一份必須被拒絕的文件。

### 破壞性變更

照目前規格寫的 bot 或部署端會因此不再符合規格，就是破壞性變更，例如 schema 拒絕原本接受的文件，或新增 MUST。已發佈的版本絕不做破壞性變更（改發新版本）。Draft 的破壞性變更要加 `!`，並在 pull request 說明。

### 中立的措辭

- 描述能力，不寫產品：規格、schema、範例都不出現雲端供應商、主機平台或產品名稱。
- RFC 2119 關鍵字（MUST、SHOULD、MAY）只用在要求上，並寫清楚要求的對象（bot、部署端、runtime、forwarder）。

## 文件與翻譯

- 以英文為準。`README.md`、`CONTRIBUTING.md` 與 `spec/` 底下的所有文件是權威版本。
- 翻譯放在英文檔旁邊，檔名帶語系（例如 `CONTRIBUTING.zh-TW.md`），或放在 `<語系>/` 目錄下。
- 改文件時先改英文版。能的話在同一個 pull request 一起更新翻譯；來不及的話，在 pull request 註明哪些翻譯還沒跟上。

## 資料規則

- 不得提交真實的 token、API Key、Discord ID、帳號、email 或其他個人資訊。範例、測試與測試向量一律用明顯的假值。
- `test-vectors/` 裡的金鑰是公開的測試金鑰，必須標示 TEST ONLY。
- 這個 repo 沒有自動 secret 掃描，由審查者人工確認。

## 授權

提交貢獻即表示你同意以 [MIT License](LICENSE) 授權你的貢獻。
