# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.8.4] - 2026-11-17

### Added

- **语义记忆检索**（三文鱼："现在这种程度根本没法用"）：普通聊天没有稀有词，
  recall 大量 `fallback-gate:no-identifier` skip。新增 `searchLocalSemantic()`：
  用户消息 embedding（沙丁鱼 bge 768 维）+ 本地 notes 向量库余弦检索，
  稀有词没命中时先走语义层，命中即注入（不再直接 skip/fallback）。
  - 向量库：`E:\AI_Workspace\notes-local-vectors.db`（由 `notes_vectors.py` 构建，
    notes 按 `##` 分节 embedding）
  - 阈值/条数：`recall.semanticLocalThreshold`（默认 0.45）、`recall.semanticLocalHits`（默认 3）
  - 向量内存缓存（首次全量加载后每轮扫内存）
  - 沙丁鱼离线 / DB 缺失时静默退回原逻辑
- 记忆触发词扩充：`记忆/记得/忘了/想起/记住/想一想`；possessive 正则加「你」
- `recall.maxNoteHits` 2 → 4（一次注入更多记忆）

## [0.8.3] - 2026-11-15

### Added

- **记忆按会话隔离**（三文鱼要求）：其他窗口的记忆不能混进本窗口，
  但主窗口（7a8a2b18）允许混全部。
  - `recall.js`：`crossSession` 判断加 `isMainWindow`；非主窗口的 own notes 无命中时
    **不再回退共享根**（回退=跨窗口借记忆，正是要禁止的）。
  - `recall.js`：语义向量库（`AI_Workspace/notes` 旧公共库）只有主窗口可用，其他会话跳过。
  - `think.js`：其他会话 `notesDir` 只指向自己的 `notes/<sessionId>/`，主窗口全量。
  - `think.js`：`agent/pre-step` 探测 sessionId 存 `globalThis.__currentSessionId`。
  - 活体配置 `recall.crossSession` 由 `true` 改为 `false`。
  - 测试：`recall-tests` 的隔离项 `crossSession: off reads only this window` 通过。

## [0.8.2] - 2026-11-14

### Fixed

- **Chinese questions could never trigger think-recall at all.** `searchRare()` only admitted
  name-shaped identifiers (`kind === 'id'`, length >= 4) into `triggers`, so a pure Chinese
  query ("记忆插件的命中率怎么样") returned `no-identifier` and nothing was ever injected.
  Measured hit rate stayed at 20-33% for exactly this reason.
  Now Chinese 3-grams (`kind === 'zh'`) are also admitted, but they only vote when **two or more
  distinct 3-grams hit the same section** (a single 3-gram hit was measured 2026-10-25 to match
  unrelated sections; two agreeing ones are much rarer). Verified on this corpus:
  `坦克模型的解包工具` -> `day-20261113.md:566` ("要做坦克游戏呢，然后坦克模型和需要去解包wotb"),
  `屏幕取字工具怎么用` -> `day-20261113.md:440` ("u 盘浏览器 + 屏幕取字工具都完工了").
  Caveat: when the notes genuinely contain no answer ("记忆插件的命中率"), the Chinese route
  still returns other sections that share 3-grams (e.g. 显存命中率) — that is noise from a
  missing fact, not a scoring bug.

### Changed

- Injected previews now show the **matching line** instead of the section header, because Chinese
  sections can be long and the header alone points at the wrong place.

## [0.8.0] - 2026-10-28

### Changed

- **Note scoring is now TF-IDF weighted instead of raw hit counts.** `searchNotes()` used to rank a
  file by `Σ occurrences`, which handed long files and 2-gram fragments the win: `的卡`, `个学`
  appear dozens of times in a long day file, while a decisive rare name like `瓦特` or `00381` got
  the same weight as a fragment. Now:

  ```
  score = Σ (1 + log(hits)) × idf(term) × (title hit ? titleWeight : 1)
  ```

  Measured on 20 real questions, through this plugin's **own** `extractKeywords` + `searchNotes`
  (not a re-implementation): **top1 2→5, top3 7→12, top5 11→15**.

- **`recall.strict` no longer means "silently do nothing".** Under strict mode a message without an
  identifier used to `return next()` immediately — the log showed 192 skips against 590 injections,
  i.e. roughly a third of questions never woke retrieval at all. "No rare term found" now falls
  through to the broad path instead of ending the turn. Set `recall.fallback: false` for the old
  behaviour.

### Added

- **A small classifier decides whether a plain question deserves a lookup** (`lib/gate.js` +
  `model/gate-model.json`, 1.3 MB, pure JS, zero dependencies). It does not replace the rules — it
  filters their false positives. Measured over **659 hand-labelled real conversational turns**
  (13.2% positive), the identifier/intent-keyword rule admits 56% of the turns that genuinely need
  the archive but also fires on **22.0% of the turns that do not** (126/572). With the classifier
  in front of it: **59% admitted** (51/87) and **7.5% false fire** (43/572) — both numbers improve,
  which is the whole point (a filter that only trades recall for precision would be useless here).
  - Input is one sentence; features are character 1-3 grams; logistic regression. Inference is
    sub-millisecond. If the model file is missing or unreadable the layer is skipped silently and
    the rules still apply — no blind switch to open.
  - Trained on 659 hand-labelled turns (400 stratified + 259 chosen by active learning for being
    near the decision boundary) plus 75 synthetic technical-query samples. Threshold
    `recall.gateThreshold` defaults to **0.50**.
  - The last 259 labels came from `active-select.py`: score the 3,031 unlabelled turns, label only
    those the current model was least sure about. Auditing the corpus first mattered — there were
    4,906 user messages decaying in the logs while the first model was trained on 400 of them.
- **`recall-injected` now records `q` and `paths`.** `q` is the user's actual question (first 60
  chars); `paths` are the note files that were hit (last 60 chars each, notes only, deduped, max 3).
  This is the raw material for training on real usage later — a task the current model cannot do
  because its training data has no "same thing asked differently" pairs.

### Fixed

- `searchNotes` no longer lets one archive `.jsonl` occupy every hit slot when notes are present;
  the training-data log only records `.md`.
- A flaky test: `notes cache: a rewritten note is re-read` failed about one run in three when the
  rewrite kept the byte length (NTFS mtime resolution cannot separate two writes in the same
  millisecond). The fixture now changes the size too.

## [0.8.2] - 2026-10-28

### Added

- **An unreachable threshold pair is announced instead of quietly idling.** A trigger that sits at
  or above DSH's own compaction line, or at or above the context window itself, parses cleanly,
  logs `idle` on every turn, and folds nothing — forever. That is not hypothetical: one install ran
  `triggerSurfaceTokens: 750000` against a 1000000-token window for three weeks and never folded,
  because the built-in compactor (`dsh-compaction-basic`, `thresholdRatio` 0.8) always reached the
  history first. Now `resolveThresholds()` returns `warnings` (`trigger-behind-native-compaction`,
  `trigger-at-or-above-window`, `target-not-below-trigger`) and the plugin writes one
  `mark: "threshold-warning"` line per distinct resolved pair, so the next misconfiguration is one
  grep away instead of three weeks away. Five tests cover it, including "no window, no claim".

  Worth knowing when reading the numbers: `surfaceTokens` comes from DSH's own meter, and on this
  machine's Chinese-heavy history it under-reports the real request by a measured ~1.75x
  (452,024 surface = 790,915 real prompt tokens, stable across 35 consecutive turns). A trigger
  tuned in surface units therefore sits ~1.75x higher in real tokens than it looks.

### Changed

- **The shipped `triggerRatio` default is now `0.33`, not `0.75`** (`targetRatio` `0.14`, not
  `0.18`; `emergencyTriggerRatio` `0.42`, not `0.8`; `emergencyTriggerSurfaceTokens` `320000`, not
  `800000`). The old ratio was itself the bug: the ratio is applied to DSH's meter, which
  under-reports Chinese-heavy prompts by ~1.75x, so `0.75 × window` meant a *real* prompt of
  ~1.31 × window — past the window, and far past `dsh-compaction-basic`'s 0.8 line, which
  therefore always fired first. Any install that had no absolute `triggerSurfaceTokens` set (the
  common case) inherited a threshold that could never be reached. `0.33 × 1M = 330k` meter units
  ≈ 578k real tokens, still ~222k real tokens ahead of the compactor.

  **This only affects installs that do not set the thresholds explicitly.** A `config.json`
  carrying `triggerSurfaceTokens` / `targetSurfaceTokens` is untouched — absolute keys still win
  over ratios, exactly as before.

  On English-heavy history the meter stays close to the real count, so a ratio this low folds
  earlier than strictly necessary. That is the deliberate direction: folding early costs one
  archive write, folding late costs the original text.

## [0.8.1] - 2026-10-28

### Fixed

- **Injection no longer hard-depends on `@deepseek-ai/dsh-llm`.** Building the injected message
  imported that package. It exists inside a DSH installation but *not* in this repository, so on any
  host without DSH's `node_modules` the retrieval succeeded and then the injection threw
  `Cannot find package '@deepseek-ai/dsh-llm'` — silent for the user, and it kept CI red since
  0.6.4 while passing on a machine that happened to have DSH installed. A missing package now falls
  back to a minimal message constructor. Nothing changes on a real DSH host.
- **Unit tests no longer depend on the trained model.** `recall.gate: false` disables the classifier
  layer and the test harness sets it by default, so the decision logic is tested against fixed input
  rather than whatever `model/gate-model.json` currently contains. The classifier has its own tests:
  the bundled model loads and separates obvious cases, and a missing model file degrades to
  "no opinion" instead of blocking recall.

### Added

- `test/diagnose-recalls.mjs` — prints platform, home, archive listing, extracted keywords, direct
  `searchArchive` hits and the last log line. It is what found the dependency bug: the numbers up to
  `hits: 1` were fine and the failure showed up one line later.

### Documented

- **The notes are regenerable, and that is now measured rather than assumed.** Everything the plugin
  remembers is derived from `<DSH_HOME>/sessions/**/session.jsonl.zstd`. Verified end to end: one
  1.7 MB session log mined into 254 user messages, 1,948 replies and 4 note files; the entire notes
  directory was then deleted and `refreshNotes` reproduced the same 4 files with the same counts.
  So "the memory can be recovered from the logs" is a property with a test behind it, not a slogan.

## [0.7.1] - 2026-10-26

### Added

- **The entity table builds itself.** `lib/rare.js` now exports `rebuildAutoMap()`, and recall
  calls it whenever `entity-map.auto.json` is older than `recall.autoMapMinutes` (default 30).
  The table is generated from `notes.dir` with one narrow signal: a name-shaped term (digits,
  dots, dashes, inner capitals, length 4-24) that the user typed **into a `##` heading**, living
  in at most `recall.autoMapMaxDf` (default 4) note files.
  - Body text was measured first and rejected: 3,032 candidates, almost all code symbols, file
    names and function names. Headings are the user's own words and cut it to ~200 useful terms.
  - The hand-written `entity-map.json` is read first and is never overwritten.
  - Duplicate locations across session folders are collapsed to one row.
- **Credential guard for titles.** A heading matching `密码|口令|password|token|api key|密钥` keeps
  its location but its wording becomes `(含凭据，标题已隐藏)`. Titles are injected into the model's
  context, so copying the heading verbatim would write a password into the conversation log.

### Verified

- 21 tests in `test/rare-tests.mjs` (was 16): auto-table generation from a heading, prose
  rejection, duplicate collapse, and the credential guard.
- Real notes on this machine: 202 terms -> 238 rows, and `forge-tax` resolves to
  `day-20261025.md:1404` through the auto table.

## [0.7.0] - 2026-10-26

### Added

- **Precise recall layer (`lib/rare.js`)**, tried before the keyword matcher.
  - `recall.entityMapFile` points at a JSON table of `{key, file, line, title}`. A curated hit
    is deterministic: the key appears in the message, the plugin serves that exact location.
    The table is plain JSON on disk, so a user extends it by editing one file.
  - Without a table hit, an **identifier-shaped** term (digits, dots, dashes or an inner
    capital, length >= 5) that lives in **at most `recall.rareMaxDf` (default 2) files** is
    used to locate the section.
  - Both paths refuse to serve today's own note file: reading back what was written minutes ago
    is self-reference, not memory.
- **`recall.strict`** (default `false`). `false` keeps the old behaviour: if the precise layer
  finds nothing, the previous keyword/embedding path still runs. `true` means "no precise hit,
  no injection at all": quieter, and every injected line is one that could be located.

### Fixed

- **Recall was always one turn behind.** `agent/pre-step` fires while the current user message
  is still in the inbox, so `lastUserText(session)` returned the *previous* turn's words
  (measured 2026-10-26: `events: 6`, no `user/message`, empty text on a fresh session). The
  handler now reads the claimed `payload.messages` first and only falls back to the session.
- **Short messages were skipped before the precise layer could run.** The `tooShort` gate now
  applies only when the precise layer found nothing, so a four-character topic is no longer
  discarded as chit-chat.
- **A precise hit is no longer diluted.** When the table or the rare-term path hits, the
  keyword/embedding fallback does not also run (it used to turn one correct hit into three,
  two of them unrelated).

### Verified

- 16 new tests in `test/rare-tests.mjs` (fake notes + table in a temp dir): table hit, Chinese
  key, identifier shapes, refusals (chat, 2-gram junk, prose English), today-file exclusion.
- Real-conversation check in an isolated `DSH_HOME`: `dpapi` -> `route: rare`, one hit,
  158 chars injected; `有点牛逼啊` -> skipped as `strict-no-rare:no-identifier`.
- Full suite (all seven test files) passes.

## [0.6.4] - 2026-10-24

### Added

- **`engines.dsh` in the manifest** (`>=0.1.0-rc.2 <0.3.0-0`). A DSH build that checks plugin
  compatibility can now answer "does this plugin support my runtime?" before mounting it. An
  undeclared range means "no gate at all", which is how a plugin ends up silently doing nothing
  on a version it never supported.
- **A `boot` line in `logs/history-fold.jsonl`** on every load:
  `{"mark":"boot","plugin":...,"version":...,"host":"v24.x","tools":true}`. Without it, "loaded
  and then did nothing" and "never loaded at all" look identical from the outside. The line obeys
  `enabled: false` -- a disabled plugin stays completely silent, as the tests require.

### Verified

- Mounted on `@deepseek-ai/dsh@0.2.1-rc.2` in an isolated `DSH_HOME`: plugin loads and `ctx.tools`
  is present. Hook signatures for `tools/pre-execute`, `tools/post-execute` and `session/event`
  are unchanged from 0.1.x; `agent/pre-step` only exists from 0.2.x onward.
- 128 unit tests pass (19 fold + 23 recall + 17 notes + 30 edge + 31 ratio + 8 profile).

## [0.6.3] - 2026-10-22

### Added

- **ecall.crossSession (default alse).** Off keeps the 0.6.0 isolation (only this window's
  notes folder). On searches every session's notes folder, i.e. "remember everything I ever talked
  about anywhere" -- useful when the same topic was worked on in another window, at the cost of
  other windows' content appearing in this one's recall.
- 1 test: with the flag off another window's note must not leak; with it on it must be found.

## [0.6.2] - 2026-10-22

### Fixed

- **Empty sessions were re-decoded on every pass.** A session with no human messages produces no
  notes, but the skip rule required a note on disk, so those sessions (5 of them live) were decoded
  again every 10 minutes. The stamp now records how many files the pass wrote (""<stamp>|wrote=N""):
  N=0 skips without looking at disk, N>0 still requires a note to exist. Empty folders are no
  longer created at all.
- 1 new test (empty session skipped on the second pass); suite now **127**.

## [0.6.1] - 2026-10-22

Two remaining risks from the 0.6.0 review, closed.

### Fixed

- **Odd session folders no longer collide.** A folder whose name is not `session-<uuid>` used to become
  the note id verbatim, so two projects that both contain a folder named `s` shared one notes folder.
  Those now get `f_<sha1(path)[0..10]>`. Verified on the live home: 71 log files, 71 unique ids.
- **No implicit session cap.** The pass used to stop after 200 logs; the default is now "every session
  found" (`maxSessions: 0`), with a positive value as an explicit opt-in.

### Notes

- 2 new tests (id collision across projects, no default cap); suite now **126**.

## [0.6.0] - 2026-10-22

Notes were one flat folder fed by whichever session log changed last, so two windows took turns
owning the same memory.

### Changed

- **Notes are per session**: `<notesDir>/<session id>/day-*.md`. Automatic recall now searches only
  its own session's folder (`ownNotesDir`) and never pulls another window's memory in. A session
  with no folder yet falls back to the shared root, so hand-written notes and pre-split layouts
  keep working.
- **`refreshNotes` mines every session log**, not only the newest, skipping logs whose
  mtime+size stamp is unchanged (stamp file `<notesDir>/.stamps.json`). Steady state costs one
  `stat` per session.
- The `recall_memory` tool can cross sessions on purpose: `searchNotes(base, kw, { recursive: true })`
  walks one level of session folders, and results name the folder they came from.

### Notes

- 4 new tests: per-session folder isolation (two sessions must not merge), idempotent re-run across
  sessions, `ownNotesDir` fallback, recursive tool search. Suite now **123**.
- Existing flat notes were migrated into `notes/<session id>/` (backup kept).

## [0.5.1] - 2026-10-22

The notes dir reached 3.6 MB across 52 files, and every turn re-read and re-lowercased all of it.

### Changed

- **`searchNotes` keeps a parsed cache keyed on (file, mtime, size).** Notes are rewritten wholesale
  whenever the session log changes, so nearly every file is unchanged between turns; the steady-state
  cost is now one `stat` per file. Measured on the real 3.6 MB / 52-file notes dir: **167 ms cold →
  5 ms warm**. Cached files that disappear from the directory are dropped, so a pruned notes dir
  cannot pin memory.
- **Scoring counts occurrences in the whole body once per keyword** instead of lowercasing every line
  per keyword, and quotes the line that mentions the winning keyword *most often* (first on a tie)
  rather than merely the first line containing it.

### Notes

- 3 new tests (stale-cache rewrite, deletion, densest-line choice); suite now 121. Verified in the
  sandbox copy as well as in the repo.

## [0.5.0] - 2026-10-22

Recall could only ever reach what had been *folded*. Everything else -- the whole session before the
first fold, and everything after the last one -- was reachable only by reading the raw log by hand.
This release makes the plugin mine that log itself.

### Added

- **`lib/notes.js`: the session log becomes memory.** On a timer (`notes.refreshMinutes`, default
  10) the module reads the newest `sessions/**/session.jsonl.zstd` and writes markdown into
  `notes.dir` (default `history-fold/notes`), which recall already searches every turn:

  - `day-YYYYMMDD.md` -- every episode of that day: what was asked, the outcome, the paths touched.
  - `events-YYYY-MM.md` -- one line per durable statement (decision, rule, install, path, root
    cause), deduped, each with its date and seq so the day file can be opened.

  A pass only runs when the log's mtime/size changed, is deferred out of any hook's critical path,
  and a failure is logged as `notes-refresh` / `module-failed` rather than taking recall down.

- **Multi-frame zstd decoding in pure Node** (`scanZstdFrames`, `decodeSessionLog`). DSH appends one
  zstd frame per write batch and `zlib.zstdDecompressSync` stops after the first frame -- measured:
  the 27.4 MB live log decodes to 183 bytes that way, versus 108 MB / 111k lines / 15,740 frames in
  1.1 s by walking frame and block headers. No Python sidecar required. A torn final frame (normal
  for a live log) costs that frame only.

### Fixed

- **Embedding-dimension drift no longer ranks garbage.** The cache is validated against the query
  vector's length, so vectors from a different model are rebuilt instead of scoring every row at
  ~0.1 (measured 0.115 before, 0.669 after).
- The background vector builder wrote its cache to a path missing the model name, so a completed
  build was never read again. It now goes through the same `cachePathOf` as every other reader and
  writer.

### Notes

- 13 new tests (`test/notes-tests.mjs`; suite now 118). Sandbox run logged
  `notes-refresh ok:true ms:165 written:4` inside a real DSH process.

## [0.4.0] - 2026-10-18

Recall stopped being a keyword grep and became an actual retrieval layer.

### Added

- **Semantic retrieval through a local embedding service** (`lib/semantic.js`).
  Config `recall.semantic.endpoint` (default `http://127.0.0.1:8021/v1/embeddings`) and `model`.
  Vectors are cached next to each archive as `<archive>.<model>.vec.json`, keyed per row, so a fold
  only embeds the new rows. A large backlog is embedded in the background: the hook uses whatever
  is already cached and never waits. Any failure falls back to the gram matcher, so a stopped
  embedding service changes nothing but quality.

  The rule is *relative*, not a fixed cutoff: bge-small scores Chinese chat in a narrow 0.45-0.60
  band, so the best row must clear `minScore` **and** beat the median by `minMargin`.

- **`recall_memory(query, limit)` -- an explicit door.** The hook decides what to inject on its
  own; this lets the model ask. Registered when the build exposes `ctx.tools` (hence the new
  `export const inject = ['tools']`). A missing archive answers `hits: 0` instead of throwing.
  It uses looser thresholds than the hook (0.35, no margin), because the caller asked and can
  judge the results.

- **Two queries per search**: the raw sentence and the keyword join, merged by best score.
  Measured on the real archive, each won different questions.

### Changed

- The keyword gate only skips genuinely short messages (<12 chars after stripping meme captions).
  Embeddings take the whole sentence, so a sentence with few extractable keywords is still
  searchable; the gram matcher still requires `minKeywords`, because it has nothing else.
- The injected block now tells the model that `recall_memory` exists, so an injection is a door
  rather than a dead end.

### Fixed

- A skipped recall logs why (`recall-skip` with the shape of the visible tail), instead of looking
  identical to a broken plugin.
- Question words and repeated-character spam are not search terms; any 2-gram that appears inside
  a stopword is dropped too (`为什么` no longer becomes `为什` / `么是`).
- Meme captions (`[表情: ...]`) never become search terms, and an archive row that only carries
  one cannot count as a hit.
- The vector cache is keyed by model name: mixing bge-small (512-dim) and bge-base (768-dim)
  vectors ranked everything at 0.08.

## [0.3.0] - 2026-10-18

The plugin now has two modules. `lib/fold.js` is the fold, unchanged in behaviour; `lib/recall.js`
is new and does the thing the fold's index has always promised but never delivered: it actually
goes and looks.

### Added

- **A second module: automatic recall (`lib/recall.js`).**

  The fold replaces old history with an index that says "the full text is archived at …". Whether
  anyone ever follows that pointer was left to the model's judgement — and measurement settled
  it: this plugin had been loaded for ten days with `folding` at 0 and nobody ever opened its
  log. A mechanism that depends on remembering to use it is not a mechanism.

  So on each turn's first step, recall takes the user's message, extracts keywords (latin words
  plus overlapping 2-character CJK grams, with a stopword list), greps the session's own archive
  and optionally a directory of markdown notes, and injects at most `maxChars` of excerpts — each
  one tagged with the path of its source. Nothing is injected on chit-chat, and every skip that
  is not obvious writes a `recall-skip` line explaining itself.

  It prefers `agent.inject()` over `agent.steer()`: both deliver at the next step
  (`dsh-agent-loop`: `steer` wakes the driver, `inject` does not), and we are already inside a
  running turn, so there is nothing to wake.

- **Meme captions are never search terms.** Live measurement: a one-word reply carrying
  `[表情: 室内实景背景，女仆装半身…]` produced the keywords 表情/室内/内实/实景/景背/背景 and
  pulled back three archived meme captions. Archive rows are now scored against the text with
  captions stripped, so a node that only carries one cannot count as a hit.

### Changed

- **One plugin, two files, with separate failure domains.** `lib/index.js` applies both modules
  with independent `try/catch` blocks and logs `module-failed` when either throws: the fold
  failing is the worst case (lost history), recall failing is a missed hint, and one must never
  cause the other. Each module has its own `enabled`.
- `recall` configuration lives under a `recall` key in the same `config.json`; the fold's keys are
  untouched, so existing installations keep working without edits.

### Fixed

- `lastUserText` reads `data`, `data.message` and `data.payload`, and accepts `text`, `content`
  as a string, or a content array. The first live run produced no recall lines at all because a
  shape it did not recognise returned `""` and the handler skipped in silence.

## [Unreleased]

### Changed

- **The shipped defaults are no longer inert: `enabled: true`, `dryRun: false`.**

  The old defaults (`enabled: false`, `dryRun: true`) meant that installing this plugin changed
  nothing at all — the very thing it exists to do, keeping the request small, could only begin
  after a reader found the config file, wrote two keys and restarted. A plugin whose whole
  purpose is to fold should not install itself into a no-op. Reporting it as "safe by default"
  hid that: there is no such thing as safety in a plugin that never acts.

  What actually bounds the fold was always elsewhere, and it still does: the fold can only fire
  above `triggerRatio` (0.75 of the model's context window, just below the built-in compactor's
  0.8), every folded node is archived verbatim **before** the fold, and a failed archive write
  aborts the fold instead of losing history. So the default now means "act only in the last
  quarter of a window, and never lose a byte" rather than "never act".

  Two consequences worth stating plainly:

  - **A fresh install profiles from the first turn and writes to
    `~/.dsh/logs/history-fold.jsonl`.** Nothing else is created until a window is 75% full.
  - `dryRun: true` is still supported and now means what it says — observe without writing.
    A config that omits these keys inherits the new defaults; a config that sets them
    explicitly is unaffected, so no existing installation changes behaviour on upgrade.

### Added

- **A second chance at 0.8 of the window: `emergencyTriggerRatio`.**

  A bounded fold above the trigger cannot normally fail to land: it takes the oldest run all
  the way to `lastFoldableIdx` in one step. Three narrow things can still leave the surface
  climbing — `keepRecentNodes` covering the entire foldable span, `minFold*` refusing a small
  fold, or an archive write aborting the fold by design. Where automatic compaction is turned
  off (a preset with `compaction-basic` at `auto: false`), that gap has no backstop at all.

  So when the next turn still finds the surface at or above `emergencyTriggerRatio` (0.8, i.e.
  800k of a 1M window), the fold is retried with `emergencyKeepRecentNodes` (12 instead of 60)
  and the floors lowered to `emergencyMinFoldNodes` / `emergencyMinFoldTokens` (4 / 2000). The
  mechanism is unchanged — verbatim archive first, no split of a tool-call/tool-result pair,
  still only at a turn's first step — it just holds less recent history back. Every line from
  that path carries `emergency: true`, and the resolved line is clamped to `max(emergency,
  trigger)` so the second chance can never fire alongside the first.

  Pinned by two tests: one where the recent window blocks the normal attempt and the retry
  folds, and its control where the same session sits below the emergency line and must be left
  alone.

## [0.2.2] - 2026-10-15

### Fixed

- **The npm tarball now ships `test/`.** The `files` field left it out, so the suites were
  missing from the published package while both READMEs tell a reader to run `npm test` to
  check the install — an instruction that could not have worked for anyone installing from
  npm. First release on npm, so 0.2.1 was never published; this ships as 0.2.2 instead of
  re-pointing an existing tag.

## [0.2.1] - 2026-10-15

### Fixed

- **Four DSH 0.2.0 API changes are handled** (found live on `0.2.0-rc.2`, sandbox #2 /
  port 3082, where a fold really does get applied):
  1. **The event accessor moved.** 0.1.x exposes `session.events`, an array whose entries carry
     their own `seq`. 0.2.0 has no such member (only a private `eventsSnapshot`); its log is
     POSITIONAL — `eventAt(seq)` is literally `log[seq]` — with `snapshotEvents()` for a frozen
     copy. `eventMap()` now tries all three. Before the fix the profile line read
     `byType:{"unknown":{"n":20,"bytes":0}}`: every node unresolvable, which makes
     `balancedCuts` refuse every cut, so the plugin logged `no-safe-cut` forever and **never
     folded once** — with no error anywhere.
  2. **The surface-replace range keys were renamed.** 0.1.x wants `{op:'replace', start, end}`;
     0.2.0's `isReplaceOp` wants exactly `{op, startSeq, endSeq}` and **throws** on anything
     else. Both validations run before the event reaches the log, so `appendFold()` picks the
     shape by host (`session.events` present ⇒ 0.1.x) and keeps the other as a fallback; the
     log line records which one worked as `surfaceOpKeys`.
  3. **0.2.0 protects node 0.** It puts the system prompt in the surface and refuses any
     replace that reaches it (`dsh-session`: "node 0 holds the system prompt and may be
     rewritten only by a system/message over exactly that node"). The fold now starts after
     that head, and the head's tokens stay in the reach-the-target arithmetic — folding below
     the system prompt's own size is legitimately `no-safe-cut`.

  Four new edge tests pin these (positional log, `startSeq`/`endSeq`, the old `start`/`end`
  shape, and the protected head). Suite: 81 passed (was 77).

  4. **v4 RETIRES the `{kind:'plugin', plugin:X}` message source — and refuses it at ROW
     ADMISSION, not at append.** `dsh-session-format-v3-to-v4` states it outright:
     `format v4 message requires a producer-owned source kind` (its `source()`, which rejects
     `kind === 'plugin'`), and its own migration rewrites that wrapper into the producer's kind,
     which for a third-party plugin is **`plugin:<name>`** (`producerKind()`, `:92`:
     `return \`plugin:${plugin}\``). The failure is the worst kind: `session.append` returns
     normally, the archive and tier file are written, the new surface is live — and then the
     turn never ends. `sessionStats.turns` stops incrementing, `projections.asOfSeq` runs ahead
     of the persisted log, `session.v4.jsonl.zstd` is never rewritten again, and **every later
     turn on that session hangs too**. Nothing is logged by the host, and the same fold with
     `source.kind === 'user'` completed every turn — that is how the field was isolated.
     `foldSource()` now emits `plugin:<name>` on v4 and keeps the old wrapper on 0.1.x, and
     `foldMessageOf()` recognises BOTH spellings (without that, a v4-spelled earlier fold is not
     recognised, so the nesting silently never happens — `subTiers` stays 0).

  Seven new edge tests pin these. Suite: 84 passed (was 77).

  Verified end to end on `0.2.0-rc.2` (sandbox #2, port 3082): three consecutive folds, every
  turn completing (`turn/end` for turns 1–19), the archive and tier files written, the folded
  message **persisted** to `session.v4.jsonl.zstd`, the session **reloaded after a restart and
  kept folding**, and the nested tier link present on disk (`fold-pointer` inside
  `## older tier files`).

## [0.2.0] - 2026-10-15

### Added

- **Nested tiered index: a path inside a path.** The in-context index is sampled once it
  overflows `digestMaxChars`, and the sampling step is capped at 64 — so the more often a
  session folds, the coarser the index of its oldest spans becomes, ending at "somewhere in
  seqs A..B". Every fold now also writes the **unsampled** index of its range to
  `<indexDir>/<session>/f<start>-<end>.md` and leaves only that path in context. Each folded
  message carries a machine-readable marker (`[fold-index] seqs=A..B messages=N file=<path>`),
  so when it is itself folded later it becomes a **pointer line** instead of a 160-character
  stub of an index — and that pointer line is **never sampled away**, because dropping it would
  orphan every older span. A tier file also lists the tier files of the older folds it covers
  (`## older tier files`), so the chain context → tier → older tier → raw archive is walkable.
  New keys `indexTree` (default `true`), `indexDir` (`history-fold/index`) and `indexFull`
  (default `true`). A failed index write is logged as `index-failed` and does **not** block the
  fold: the archive already holds every byte, and the message then points at the raw archive.
  Three new edge tests: the tier file is written and named, the second fold nests the first
  tier, and fold-pointer lines survive sampling (baseline 74 tests → 77; mutation suite still
  11/11).

- **Window-relative thresholds: `triggerRatio` and `targetRatio`.** The two thresholds were
  absolute token counts tuned for one window size: `250000` can never be reached on a
  128k-window model (the plugin silently did nothing at all), and on a 1M window it is only a
  quarter of capacity, so the shipped compactor gets there first. Both keys take a fraction of
  the model's context window, defaulting to `triggerRatio: 0.75` and `targetRatio: 0.18` —
  this project's own absolute settings (750k / 180k) expressed relative to a 1,000,000-token
  window. `0.75` sits just under `dsh-compaction-basic`'s line (`thresholdRatio ×
  contextWindow`, `DEFAULT_THRESHOLD_RATIO = .8`, so 800k), which is what keeps its lossy
  model-written summary from ever firing; `0.18` mirrors its `DEFAULT_RETAIN_RATIO` of `.16`.
  The window comes from `ctx.llm.resolveModelInfo(provider, model, signal).context.contextWindow`
  — the same lookup the compactor uses for its own threshold — reached by the same three-path
  fallback `resolveMeter()` already uses (direct property, `ctx.reflect.get`, `agent.ctx`), so
  a missing service can never throw.
- **A documented resolution order, per key.** (1) The key is present in the raw `config.json`,
  so an explicit `triggerSurfaceTokens` / `targetSurfaceTokens` wins. (2) Otherwise, if the
  window resolves, `floor(window × ratio)`. (3) Otherwise the shipped absolute default. Two
  consequences worth stating plainly: the shipped absolute defaults **no longer apply** to any
  turn where the window resolves and no absolute key was set, and a ratio outside `(0, 1)` —
  `0`, `1`, `1.5`, `"0.75"`, `null`, `NaN` — never throws and never becomes a broken threshold;
  it falls back to rule 3 and the log line says so.
- **Observability for the resolved thresholds.** Every profile and fold log line now carries
  `windowTokens` (the resolved window, or `null`), `triggerSource` / `targetSource`
  (`absolute` | `ratio` | `default`), the resolved `trigger` / `target` in tokens, and —
  only when a configured ratio was unusable — `triggerRatioInvalid` / `targetRatioInvalid`.
  Without these there is no way to tell from the log which of the three paths ran.
- **`test/ratio-tests.mjs`**, a fourth suite (31 cases) covering the ratio path, the absolute
  override, every way the window can fail to resolve, invalid ratios, all three `llm` lookup
  paths, and the unreachable-target path. It uses a fake `ctx`/`agent` and a three-line fake
  `llm`; no real DSH service is imported. Wired into `npm test` as `npm run test:ratio`.
- **Mutation coverage for the new logic**, and for the precedence bug it exists to prevent:
  an inverted absolute/ratio precedence, a merged-config key check (which would let `DEFAULTS`
  always win and the ratios never apply), an accepted invalid ratio, and an unvalidated context
  window. `test/mutations.cjs` now runs 11 mutations across 4 suites.
- **Verified on a real DSH instance**, not only against fakes (2026-10-12, `web` profile, a
  1M-window model, sandbox instance). With a config carrying no absolute key, a turn logged
  `windowTokens:1000000`, `trigger:750000`, `target:180000`, `triggerSource:"ratio"`,
  `targetSource:"ratio"` and `via:"ctx.reflect.get|llm:ctx.reflect.get/agent.options"` — i.e.
  `llm` resolved through `ctx.reflect.get` and the provider/model through `agent.options`. The
  two resolved thresholds equal the absolute pair this project itself has been running with
  (750000 / 180000), which is where the default ratios come from.

### Changed

- **Hardening: `apply()` can no longer take a profile down.** Both registrations are now
  guarded. A build that lacks `ctx.on` / `ctx.effect`, or that refuses the registration, gets
  ONE line in `logs/history-fold.jsonl` (`mark: "deactivated"`, `reason:
  "registration-failed"`, the failing `step`, and the error) and the plugin deactivates
  instead of throwing out of `apply()` into the loader. The trigger was a real third-party
  plugin (`cancanqiqi/dsh-human-subagent`) whose `apply()` threw
  `Cannot read properties of undefined (reading 'register')` and stopped a whole DSH profile
  from booting. A failure in the second registration also disposes the first, so
  "deactivated" never leaves a half-live listener behind. Nothing on the success path
  changed; `README.md` / `README.zh-CN.md` now carry a *Requirements / compatibility* section.
- **Two regression tests for it**: a new case in `test/edge-tests.mjs` ("apply() returns
  normally when the context is hostile, and records the deactivation", five hostile contexts
  including missing services), and an 11th mutation in `test/mutations.cjs` that removes the
  `ctx.on` guard. Verified by hand, not just by the green suite: with each guard removed
  separately the new case goes red (`19 passed, 1 failed`), and with them restored it is green
  again (`20 passed, 0 failed`). The mutation harness reports 11 caught / 0 skipped.
- **Two mutation anchors updated** in `test/mutations.cjs`, because the two expressions they
  anchor on were refactored to take a resolved threshold: `if (surfaceTokens <=
  cfg.triggerSurfaceTokens)` became `if (surfaceTokens <= triggerTokens)`, and the balanced-cut
  check's `cfg.targetSurfaceTokens` became `targetTokens`. The comparisons themselves are byte
  for byte unchanged and both mutations are still caught; only the anchor text moved. The
  alternative — keeping dead indirection in `lib/index.js` purely to hold an anchor in place —
  would have been worse.

### Notes

- **Not verified against a live DSH.** Whether `ctx.llm` is reachable from this plugin's
  context was confirmed only by reading the shipped sources, not by running it. If no path
  resolves in a given build, the log records `triggerSource: "default"` and behaviour is
  exactly what it was before this change.
- `enabled: false` / `dryRun: true` are unchanged: the safe-by-default contract is intact, and
  a fresh install with no `config.json` still does nothing at all.

## [0.1.0] - 2026-10-11

First release. It folds, it archives, and the archive is verified to be lossless
against a real 608-message fold.

### Added

- **Folding.** Before a turn's first step, when the visible surface exceeds
  `triggerSurfaceTokens`, the oldest balanced run of nodes is replaced by a single
  `user/message` that carries a compact extractive index. The replacement uses the same
  mechanism as the shipped `dsh-compaction-basic`
  (`surfaceOp: { op: 'replace', start, end }` + `sourceEventSeqs`), so it takes the old
  range's position and chronology is preserved. No `node_modules` file is touched.
- **Pre-fold archive.** Every folded node is appended, verbatim, to
  `$DSH_HOME/history-fold/archive/<session>.jsonl` *before* the fold is committed. If the
  archive write fails, the fold is abandoned rather than losing history.
- **Extractive index.** The index line for each sampled node is the real prefix of its own
  text, not a model-written summary. No model call is made and nothing is rewritten.
- **Size profiling.** `profile: true` writes one per-turn line with node counts, byte and
  token breakdown by event type, and what each candidate `keepRecent` value would save.
- **Optional memory feed.** `memoryFeed` posts the same digest to a memory service
  (`POST <memoryFeedUrl>/write`) after a fold, so a folded span stays searchable from the
  assistant's own long-term memory.

### Fixed

- **The archive dropped tool-result bodies.** `textOf()` handled a `tool-result` block by
  emitting only `[tool-result <callId>]` and never descending into the block's nested
  `content`, so the archive kept a 46-character reference where the real output could be
  thousands of characters — while the same file's own comment claimed the archive was "the
  only copy that survives leaving the visible history". The archive now writes the body;
  the in-context index still uses the short stub, so per-turn context did not grow.
  Measured on a real 608-message fold: bodies preserved went from `0/300` to `298/298`,
  all message bodies from `161/461` to `456/456`, the archive from 653 KB to 947 KB, and
  the marker that enters context from 30,232 to 29,937 characters.
- **The documented safe default was not the actual default.** The `SAFETY` block promised
  that a fresh install "changes nothing at all", but `DEFAULTS` shipped
  `enabled: true` / `dryRun: false`, so installing the plugin started rewriting the
  conversation history at 250k tokens with no configuration. The defaults are now
  `enabled: false` / `dryRun: true`, matching the documentation and the `cordis.patch.yml`
  comments. Existing configs that set these keys explicitly are unaffected.
- **`folded` log lines omitted `surfaceTokens`**, although `folding` and `would-fold` both
  reported it, so a reader could not compute the post-fold remainder from one line.

### Tests

- **The test suite never ran its async assertions.** `test()` called `fn()` without
  `await`, while every case was written `await test(..., async () => { ... })`; the script
  therefore reached `process.exit(0)` before a single assertion executed, and reported
  `13 passed, 0 failed` unconditionally. `test()` is now `async` and awaits. Fixing it
  revealed **7 real failures** that had been invisible; a comparison run with the
  pre-fix library produced the identical 7 failures, so they were pre-existing and not
  caused by the folding changes.
- **The fixture contradicted its own config.** `targetSurfaceTokens: 2000` was
  unreachable given `keepRecentNodes: 9` (at least 3 fixture steps, 3150 tokens, always
  remain), so `pickEndIndex` returned `-1` and every fold case logged `no-safe-cut`
  instead of `folded`. Raised to `4000`.
- **Added regression tests** for the archive body fix and for the fresh-install safety
  contract. Both were confirmed with negative controls: reintroducing each defect turns
  the suite red, restoring the fix turns it green.
- **Added `test/edge-tests.mjs`** (19 cases) for the boundaries that matter when a plugin
  rewrites conversation history: exact-threshold behaviour (`<=`, not `<`), unreachable
  targets, both worth-folding floors, `keepRecentNodes` of 0 and larger than the surface,
  an unclosed tool call that must never be cut across, empty and single-node surfaces, a
  surface node missing from the event log, a tiny digest budget, an unreachable feed URL,
  unknown and wrong-typed config keys, a corrupt config file, `enabled:false` with
  `dryRun:false`, and a second fold in the same session.
- **Added `test/mutations.cjs`** (`npm run test:mutate`): it reintroduces six real defects
  one at a time — the dropped tool-result body, live-by-default settings, a removed
  mid-turn guard, an ignored worth-folding floor, a strict trigger comparison, and a
  dropped tool-pairing balance requirement — and fails unless the suite catches every one.
  Current result: **6 / 6 caught**. A green suite on its own proves nothing; this is what
  makes the green meaningful.


