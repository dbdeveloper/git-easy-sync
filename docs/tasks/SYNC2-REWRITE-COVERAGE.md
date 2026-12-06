# SYNC2-REWRITE — облік покриття task-доків

Правило власника (2026-11-11): готовий довідник (`docs/SYNC2.md` + `docs/sync2/`) мусить містити всю важливу
інформацію й усі рішення з `docs/tasks/SYNC2-*.md`, щоб ці документи можна було видалити або перенести в
`docs/done/` без втрат. Тут записано, що з task-доків ще **не перенесено** і куди воно має потрапити. Пункт
видаляється зі списку, коли його внесено в розділ.

Звірено з кодом під час написання розділу 1 (агент-перевірка, 2026-11-11). Посилання `файл:рядок` — станом на `b42a4bf`.

## Розділ 3 — Commit

Перенесено в розділ 3 (2026-11-30): порядок «з чим порівнюється файл» (§3.3), drain не сканує Vault (§3.1),
непридатний запис скидається по шляху, порожній пакет виходить із черги (§3.8).

## Розділ 2 — що синхронізується

Написано (`docs/sync2/02-scope.md`, 2026-12-06). Звірено з рішеннями SYNC2-DOT-FILES-REFACTOR, GITKEEP і
GITIGNORE-EDITOR (121 рядок) і з кодом; холодне читання. Перевірка `.gitignore` перед `backgroundDrain` уже в
коді (§2.10). NEW-DRAIN §I.1 (базові версії покривають і opt-in набір dot-файлів) — §2.2 (правило «baseline без
файлу») і §2.3. Причини рішень, яких бракувало, дописано.

Ще не перенесено (дрібниці реалізації або місце в інших розділах):
- матчер, якому не сказали, де configDir, читає лише кореневий `.gitignore` (деталь побудови `GI`);
- мітка в імені конфліктної копії — будь-які символи, крім `/` (місце — розділ 5);
- список у маркері `.gitignore-migration-in-progress` закінчується лічильником; маркер `done` — JSON, читається
  лише під одним іменем;
- `.gitkeep` звичайної теки пропускається з відкритою областю й без неї (розділ 2 каже це лише загально);
- план `.gitkeep`: додавання в черзі вважається записом; видалення, що вже в черзі, нічого не породжує;
- заміри: перевірки правил git і матчера (DOT-FILES §10, без чисел у розділі); збіг 257/257 з `git add -A`
  (історичне — у довідник не йде); обхід збору 61 мс / 313 мс (10× тек → 5,2× часу) і весь аналіз 132 мс на 35
  тек — у розділ 8;
- «розширення набору дивиться вперед» (DOT-FILES §3.5, B-WS-2/3): описано, як працює код; рішення власника
  (A1а) не записане — у §2.13 стоїть серед відкритих.

## Розділ 4 — Drain

Написано (`docs/sync2/04-drain.md`). Звірено з 64 рішеннями з SYNC2-NEW-DRAIN §II–§III, SYNC2-FIX §2/§4/§10/§11 і
MASTER-PLAN §6–§7 (витяг і звірка з кодом — агент, 2026-11-15). Усе чинне перенесено; розбіжності код ↔ текст — у
§4.14.4 і в списку власнику.

## Розділ 5 — конфлікти

- Рішення власника 2026-11-18: файл у конфлікті видалили на GitHub → конфлікт закривається сам («Б відкликали —
  виграло моє А»), незалежно від того, чи людина правила копію; копії йдуть через звичайне видалення (кошик
  Deleted — лише до наступного успішного Sync, власник 2026-11-18: «так задумано»), файл людини не чіпається, наступний Commit надсилає його в `main` (`2bc3821`).
- Рішення власника 2026-11-18: «перепитати» охоплює і файл у конфлікті (заготовка з реєстру без віддаленої
  версії); «у `main` немає» для нього = видалення (`5f56aed`).
- Рішення власника 2026-11-19 (б'): перша копія конфлікту, що знаходить файл під своєю назвою (після Reset /
  зміни repo чи гілки / повного resend), БЕРЕ його як копію, а не перезаписує (лише з реальною датою коміту в назві;
  1970 — пише як раніше); лог WARN, якщо вміст інший.
- Рішення власника 2026-11-19: те саме для ДРУГОЇ копії, завжди (навіть 1970): назва зайнята (один пристрій, дві
  версії за секунду) → наявна копія лишається, нова версія в копію не пишеться, конфлікт відкритий, origin не рухається.
  Було: перезапис → «дубль» видалено → копії нема → конфлікт закрито як «моя перемагає».
- Рішення власника 2026-11-18: правка копії під час її оновлення drain-ом — прийняте обмеження, не дефект
  (diff-editor пише копію лише на виході ←; TODO 59); так само збій посеред заміни і однакові назви копій.

- SYNC2-FIX §12.5.D: чому `conflictBase` лишається в сховищі (його можна дістати лише поки гілка жива) і що
  зберігається `originSha` кожної копії (`conflict-store-v2.ts:306-322`).

## Розділ 6 — стійкість до збоїв

Написано (`docs/sync2/06-crash-safety.md`, 2026-11-25). Кожен пункт, що був тут, звірено з реченням, яке тепер
його несе: H1, порядок наприкінці пакета й «пара в одному місці», sweep сховища (список раніше за посилання, шпильки,
кошик раніше за чергу, замок на один файл), ремонт пакета, черга якоря, атомарний `meta.json` при об'єднанні,
Reset («цунамі», два способи, перерваний — при старті) → розділ 6 §6.3–§6.8; черга базових версій і H7 → розділ 1
§1.7.2 і розділ 6 §6.5; сигнал скасування → розділ 4 §4.12; зміна репозиторію, вікно, копія `data.json`,
«Plugin data damaged», прапорець редагування Settings → розділ 1 §1.5.1 і розділ 6 §6.8; NEW-DRAIN §IV.3
`processed_batch` → розділ 6 §6.11.4 («не збудовано: оптимізація»).

## Розділ 8 — платформи й швидкодія

- NEW-DRAIN §V: чому журнал щоразу переписується цілком (~150 КБ на сотні файлів).

## Відкинуті альтернативи (без окремого розділу)

За уточненням рішення 5 (власник, 2026-12-02) відкинуті альтернативи в довідник НЕ переносяться зовсім:
довідник описує лише те, що реалізовано й працює. Вони лишаються в git-історії й task-доках. Список нижче —
перелік того, що не переноситься (власник погоджує його перед видаленням task-доків).


- `atomicWriteFile` для якоря (обрано ping-pong: без rename, staging і кроку відновлення, без вікна «файлу
  немає»; прецедент `diff2/cursor-store.ts`).
- Годинник / HLC як розрізнювач слотів (обрано лічильник: однакові мілісекунди, NTP назад, затискання зводиться до
  лічильника). Поле часу в слотах (час слоту дає mtime самого файлу).
- Кешування цільового слоту в пам'яті. Видалення пошкодженого слоту.
- Підпис `(sha, size)` для читання зі сховища (обрано лише хеш). Назва «cache» для сховища. Назва поля
  `remoteSha` замість `baselineSha` (METAFILE §1.C).
- Копії файлів Vault усередині пакетів (`<batch>/vault/`).
- Відкат цілого пакета через один поганий запис (обрано скидання по шляху). Супутні файли метафайлу / SHA в
  назві метафайлу для скинутих записів.
- Журнал як append-log зі стисканням; відновлення конфліктів із журналу.
- Одноразова міграція монолітного метафайлу.
- Debounce записів кошиків (рішення власника — без debounce).
- Відновлення втрачених базових версій із дерева за `lastSyncTreeSha` (поля більше немає, `4e063bf`).
- Прийняття «тихого переможця» після force-push (закрито).
- `heldPluginUpdates` в окремому файлі (відкинуто: мусить змінюватися разом із базовими версіями,
  `hot-metadata.ts:63-68`; також розділ 7).
- «Тести пишуться проти інваріантів, а не проти кроків» (SYNC2-FIX §2) — також `.claude/rules/testing.md`.
- Видалені поля `lastCommitMtime` (`1f71185`) і `lastSyncTreeSha` (`4e063bf`): що робили й чому прибрані.

## Вирішено в task-доках, але немає в коді — назвати явно перед видаленням доків

- SYNC2-FIX §12.7 (з чим порівнює Commit, поки Drain відкладено) — закрито журналом прогресу.
- Хронометраж хешу «2 MB → 6.3 ms / 50 MB → 107 ms» виміряно не на пристрої — не переносити.

## Застаріле в task-доках (код інакший; у довідник не переносити)

- METAFILE §1 «Recovery» (втрачений якір → шквал хибних конфліктів; базові версії з дерева remote) — код
  робить один fallback на повний список дерева проти власних базових версій (`discovery.ts:7-19`).
- SYNC2-FIX §12.6 «метафайл ніколи не переписується» — ремонт переписує `meta.json` (`get-batch.ts:281-286`).
- SYNC2-FIX §12.6/§12.9 «перевіряти blob у сховищі за stat і розміром» — кожне перше читання хешує
  (`sync-store.ts:87-93`, `:134-141`).
- SYNC2-FIX §12.4 «метадані раніше за blob» — тепер це забезпечують шпильки, а не порядок.
- SYNC2-FIX §2: старе формулювання I5 («батько кожного пакета — справжній предок HEAD»).
- NEW-DRAIN §I.2: «додати без хешування» лише за розміром; поріг `lastCommitMtime` (§I.2.1).
- METAFILE: `invariantState`, `gitignore-invariants.json`, монолітний метафайл, мертві посилання
  `sync2-manager.ts:NNNN`.
- NEW-DRAIN §III / MASTER-PLAN: `lastSyncTreeSha` в епілозі drain (поле прибрано, `4e063bf`).
- SYNC2-FIX §4: `REF_STALE_MAX_RETRIES = 3` з паузою 400·(n+1) — замінено перезапуском пакета і межею 5 (§4.8).
- SYNC2-FIX §11 П1–П11 (транзакція = один пакет, base = `parentCommitSha`, запис у Vault після кожного пакета) —
  лише як аргумент «чому природний шлях не працює» (§4.4, §4.14.3).

## Прогалини, знайдені під час заповнення розділу 10 (2026-12-02)

- §4.7 / §4.14.3: формат повідомлення коміту фіксований, бо мітку пристрою зчитують із нього назад
  (`parseDeviceSuffix`, `client.ts:742`); жоден розділ цього не каже (старе `SYNC2 §4.4`).
- §4.3: тримісне злиття дає конфлікт і тоді, коли дві сторони правили сусідні рядки без незмінного рядка
  між ними; розділ каже лише «якщо правки перекриваються» (старе `SYNC2-FIX §11 П9`).
- Розділ 8: власний base64-кодувальник, модель потоків (workers), мобільна передача байтів сховища
  (`sync-store.ts:314`, старе `MASTER-PLAN Phase 2 §2.2 п.5`), час обходу на Android (старе `METAFILE §1`,
  насправді `DOT-FILES §14`).
- Розділ 9: лічильники прогресу, підсумок «Sync done — N sent, M received», статус-бар, «Sync canceled».
- Код цитує розділи, яким §10.4 дає «not carried»: `NEW-DRAIN §VIII` (≈55 рядків; джерело для §10.3
  «правило → тест»), `SYNC2-FIX §7` (10), `NEW-DRAIN §IX`/`§IX.3` (5), `METAFILE §4` (2), `MASTER-PLAN §8.1`,
  `SYNC2 §7`. `docs/tasks/SYNC2-WORKER-REORG.md` у репозиторії немає, а `settings.ts:41,105` його цитує.

## Не переноситься: розділи task-доків, які розділ 10 позначає «not carried»

Підрозділи, яким карта розділу 10 (§10.4) не дає нового місця. Причина — нотатка агента, що звіряв карту
(план, журнал тестів, історія, відкинутий чи застарілий варіант). Власник погоджує цей список перед тим, як
task-доки видаляються чи переносяться в `docs/done/`. DOT-FILES, GITKEEP, GITIGNORE-EDITOR — разом із розділом 2.

### SYNC2-v1.md (6)

- `SYNC2 §4.2` — store removed. A forbidden remote name stays in the baseline so the next Commit sends the rename: 03-commit-pass.md:485 "forbidden name in the baseline"
- `SYNC2 §7` — incident narratives; the rows below name each surviving rule. The E4 test's `SYNC2 §7` cite means §7.8
- `SYNC2 §7.9` — the `.push-inflight.json` marker is gone; the need is met by the drain's records: 06-crash-safety.md:581 "Branch moved, answer lost"
- `SYNC2 §7.14` — old drain code. Today chaining between batches: 04-drain.md:132 "Between batches the drain does not ask GitHub for the head again"
- `SYNC2 §12.1` — superseded: 06-crash-safety.md:224 "their marker holds the fingerprint"
- `SYNC2 §12.3` — the drain now only stages; the start installs: 06-crash-safety.md:403 "The plugin's own update is installed"

### SYNC2-COMMIT-PASS-PERF.md (7)

- `COMMIT-PASS-PERF §0` — history
- `COMMIT-PASS-PERF §1.3` — old code; replaced by Step 2: 03-commit-pass.md:425 "stored in the sync store right then"
- `COMMIT-PASS-PERF §3` — plan; each step's live content is in the rows below
- `COMMIT-PASS-PERF §4.0` — history
- `COMMIT-PASS-PERF §5` — plan
- `COMMIT-PASS-PERF §5.1` — test log
- `COMMIT-PASS-PERF §5.2` — test log; its conclusion is stated at 03-commit-pass.md:1268 "Fingerprints in a background thread, one file at a time"

### SYNC2-RESET-PLUGIN.md (2)

- `RESET-PLUGIN §2` — old code
- `RESET-PLUGIN §2.1` — defect report; the vault is now untouched: 06-crash-safety.md:633 "The vault is never touched"

### SPIKE-COMPARE-300.md (3)

- `SPIKE-COMPARE-300 §2` — test log (regression tests: compare-api-300-limit.test.ts)
- `SPIKE-COMPARE-300 §5` — analysis and an unbuilt optimisation; the 7 MB limit is at 04-drain.md:372 "GitHub cuts it off at about 7 MB"
- `SPIKE-COMPARE-300 §7` — plan; no detector in `src/` (the version is pinned at client.ts:200). Cited in api-version-limit.test.ts

### SPIKE-TREES-LIMIT.md (3)

- `SPIKE-TREES-LIMIT §1` — the one-batch first sync is gone: 03-commit-pass.md:608 "At most 100 files"
- `SPIKE-TREES-LIMIT §2` — test method
- `SPIKE-TREES-LIMIT §4.3` — item 3 of §4; test detail

### SYNC2-PLUGIN-UPDATE-COMPAT.md (18)

- `PLUGIN-UPDATE-COMPAT §1` — history
- `PLUGIN-UPDATE-COMPAT §5.9` — no separate first-sync path: 04-drain.md:353 "This is how a new device joins"
- `PLUGIN-UPDATE-COMPAT §6` — test plan
- `PLUGIN-UPDATE-COMPAT §6.1` — test plan
- `PLUGIN-UPDATE-COMPAT §6.2` — test plan
- `PLUGIN-UPDATE-COMPAT §6.3` — test plan
- `PLUGIN-UPDATE-COMPAT §6.4` — test plan
- `PLUGIN-UPDATE-COMPAT §6.5` — test plan
- `PLUGIN-UPDATE-COMPAT §6.6` — test plan for a removed path
- `PLUGIN-UPDATE-COMPAT §6.7` — test plan
- `PLUGIN-UPDATE-COMPAT §6.8` — manual checklist material (reload-probe fixture)
- `PLUGIN-UPDATE-COMPAT §8` — —
- `PLUGIN-UPDATE-COMPAT §8.1` — rejected alternative
- `PLUGIN-UPDATE-COMPAT §8.2` — rejected alternative
- `PLUGIN-UPDATE-COMPAT §8.3` — rejected alternative
- `PLUGIN-UPDATE-COMPAT §8.4` — rejected alternative
- `PLUGIN-UPDATE-COMPAT §8.5` — rejected alternative
- `PLUGIN-UPDATE-COMPAT §9` — plan

### SYNC2-NEW-DRAIN.md (41)

- `NEW-DRAIN "9."` — Title line only, no content of its own; the document as a whole is absorbed mainly by chapter 4 (rows below).
- `NEW-DRAIN §II.17` — Superseded by the progress log (§II.19 → §1.5.5): 01-data-model.md:608 "**Holds** one line per file the current drain has settled with the Repo, written".
- `NEW-DRAIN §IV.3` — Never built: no `processed_batch` in `src/`.
- `NEW-DRAIN §IV.4` — Audit log.
- `NEW-DRAIN §IV.4` — Defect log. Live rule: 04-drain.md:801 "**The plugin's own code** is never written live".
- `NEW-DRAIN §IV.4` — Audit log.
- `NEW-DRAIN §IV.4` — Audit log.
- `NEW-DRAIN §IV.4` — Method note.
- `NEW-DRAIN §VII` — List header; each item mapped below.
- `NEW-DRAIN §IX` — Audit log.
- `NEW-DRAIN §IX.1` — Audit log.
- `NEW-DRAIN §IX.2` — Audit log. Its three items: the dot-path opt-in scope → chapter 2 (see the `§I п.1` row); the scope fixed per operation → 04-drain.md:380 "Discovery works …
- `NEW-DRAIN §IX.3` — Test log.
- `NEW-DRAIN §IX.3` — Test log. Live rule: 06-crash-safety.md:540 "The ledger comes first because of one combination.".
- `NEW-DRAIN §IX.3.1` — Test log.
- `NEW-DRAIN §IX.3.1` — Test log.
- `NEW-DRAIN §IX.3.1` — Test log.
- `NEW-DRAIN §IX.3.2` — Test log.
- `NEW-DRAIN §IX.4` — Audit plan.
- `NEW-DRAIN §VIII` — Test plan; categories below. Candidate input for chapter 10's rule → test map.
- `NEW-DRAIN §VIII A` — Test plan.
- `NEW-DRAIN §VIII A.1` — Test plan.
- `NEW-DRAIN §VIII B` — Test plan.
- `NEW-DRAIN §VIII C` — Test plan.
- `NEW-DRAIN §VIII D` — Test plan; the zero-time scenarios 13–16 match 04-drain.md:850 "A baseline written here records the file's size but writes its modification time".
- `NEW-DRAIN §VIII D.21–D.22` — Defect log.
- `NEW-DRAIN §VIII D.21–D.22` — Defect log; live rule 06-crash-safety.md:1050 "**Every skip in the vault phase un-tracks the file and puts it on the recheck list.**".
- `NEW-DRAIN §VIII D.21–D.22` — Superseded decision: a start-up sweep exists, 06-crash-safety.md:275 "once after the plugin's start".
- `NEW-DRAIN §VIII E` — Test plan.
- `NEW-DRAIN §VIII F` — Test plan (F.7's "three points" — see D.22 row).
- `NEW-DRAIN §VIII G` — Test plan.
- `NEW-DRAIN §VIII H` — Test plan.
- `NEW-DRAIN §VIII I` — Test plan.
- `NEW-DRAIN §VIII J` — Test plan.
- `NEW-DRAIN §VIII K` — Test plan.
- `NEW-DRAIN §VIII L` — Test plan.
- `NEW-DRAIN §VIII M` — Test log; the defect → test table is input for chapter 10's rule → test map.
- `NEW-DRAIN §VIII O` — Test plan.
- `NEW-DRAIN §VIII P` — Test plan.
- `NEW-DRAIN §VIII Q` — Test plan.
- `NEW-DRAIN §VIII N` — Test plan.

### SYNC2-FIX.md (37)

- `SYNC2-FIX §0` — Reading guide of the journal.
- `SYNC2-FIX §1` — Bug history that motivated the redesign. Fixes: §4.6/§4.8 (defect A), §3.9/§3.10 (gap B).
- `SYNC2-FIX §1.1` — Repro of deleted code. The rule that prevents it: 04-drain.md:632 "**Why the whole range, and not only the refused batch's files.**"
- `SYNC2-FIX §1.2` — Analysis of deleted code. Current answer: 03-commit-pass.md:743 "This is the complete list of what a Commit and a drain share"
- `SYNC2-FIX §3` — Deleted code (`f90240e`).
- `SYNC2-FIX §3.1` — Deleted function.
- `SYNC2-FIX §3.2` — Deleted code.
- `SYNC2-FIX §4` — Deleted code (`3a98c96`); see §4.1 row for what survived.
- `SYNC2-FIX §4.2` — Deleted code.
- `SYNC2-FIX §4.3` — Root-cause analysis of deleted code. Its lesson is the live rule at 04-drain.md:632 "**Why the whole range, and not only the refused batch's files.**"
- `SYNC2-FIX §5.1` — Old steps (`reconcileRemoteIdentity`, `recoverPushInflight`, `enqueueOrMerge`) are deleted code. Current steps: 03-commit-pass.md:133 "### One full Commit, …
- `SYNC2-FIX §5.4` — Implementation plan of the unadopted cut-off.
- `SYNC2-FIX §5.4` — Desktop Node hash timings (2 MB → 6.3 ms …), not Obsidian device numbers.
- `SYNC2-FIX §6` — Plan note.
- `SYNC2-FIX §7` — Test plan. Tests keep the ids (T2.1 … T6.1); a candidate for ch10's rule→test map, not for this map.
- `SYNC2-FIX §7` — Test plan.
- `SYNC2-FIX §7` — Test plan.
- `SYNC2-FIX §7` — Test plan and triage log.
- `SYNC2-FIX §7` — Test plan.
- `SYNC2-FIX §7` — Test plan.
- `SYNC2-FIX §7` — Test plan and triage log.
- `SYNC2-FIX §8.0` — Motivation.
- `SYNC2-FIX §8.6` — Status list of deleted code. Successors: 03-commit-pass.md:258 "**Why the conflict branch.**"; 04-drain.md:209 "**Row 10** reads the setting"; …
- `SYNC2-FIX §8.7` — Question list. Answers now live: (2) 03-commit-pass.md:1205 "The drain adds no batches of its own"; (3) 04-drain.md:209 "**Row 10** reads the setting"; (4) …
- `SYNC2-FIX §9` — Plan.
- `SYNC2-FIX §10.1` — Deleted `cascadeRebase`.
- `SYNC2-FIX §10.3` — Experiment log.
- `SYNC2-FIX §10.5` — Plan discipline.
- `SYNC2-FIX §10.6` — Refuted (§11 П3 block, same-line self-conflict); replaced by the rolling base 04-drain.md:294. Its write-back precondition is live: 04-drain.md:767 "Then …
- `SYNC2-FIX §10.7` — Superseded: the journal keeps the rolling base across a crash, 01-data-model.md:550 "the base becomes this batch's local version"; one recovery path, …
- `SYNC2-FIX §11` — Marked obsolete in the document itself; per-principle rows follow.
- `SYNC2-FIX §11 П1` — Superseded: 04-drain.md:1001 "**Why the whole drain, not each batch, is the unit of work.**"
- `SYNC2-FIX §11 П3` — Refuted in place; why the rolling base instead: 04-drain.md:1009 "**Why the rolling base and not the baseline.**"
- `SYNC2-FIX §11 П4` — Refuted with П3. The surviving idea, one recovery path: 04-drain.md:1024 "**Why a 422 restarts the batch instead of retrying the push.**"
- `SYNC2-FIX §11 П5` — Superseded list (anchor per batch, push-inflight marker). Current order: 04-drain.md:558 "saves its records — the conflict ledger first"; anchor only at the …
- `SYNC2-FIX §11 П7` — Superseded: no head re-read between batches, 04-drain.md:132 "Between batches the drain does not ask GitHub for the head again"; the risk is covered by …
- `SYNC2-FIX §12.8` — Reconciliation note about the superseded §11.

### SYNC2-MASTER-PLAN.md (63)

- `MASTER-PLAN §0` — Status table; each gap's decision has its own row (§6.x).
- `MASTER-PLAN §1` — Plan.
- `MASTER-PLAN §2` — Plan.
- `MASTER-PLAN §2` — No migrations, a new plugin id; history.
- `MASTER-PLAN Phase 0` — Plan.
- `MASTER-PLAN Phase 0 §0.1` — Plan.
- `MASTER-PLAN Phase 0 §0.2` — Plan.
- `MASTER-PLAN Phase 0 §0.3` — Plan.
- `MASTER-PLAN Phase 1` — Plan; the layout itself → METAFILE rows (§1.7.1, §1.7.2).
- `MASTER-PLAN Phase 1.6` — Plan; Reset is stated in §1.5.1.
- `MASTER-PLAN Phase 2` — Plan.
- `MASTER-PLAN Phase 3` — Plan and gate. Content: 04-drain.md:372 "The full file list has a limit of its own"; 04-drain.md:470 "**One small request per file**"; 04-drain.md:475 "an …
- `MASTER-PLAN Phase 4` — Plan.
- `MASTER-PLAN Phase 4 §4.0` — Plan; content at 04-drain.md:353 "This is how a new device joins"
- `MASTER-PLAN Phase 4 §4.2` — Plan.
- `MASTER-PLAN Phase 4` — Log. Finding that survives: vault-phase stat shortcut, 04-drain.md:761 "file's size and modification time with those in its baseline"
- `MASTER-PLAN Phase 5` — Plan.
- `MASTER-PLAN Phase 5 §5.0` — Plan. Decision 2 (churn accepted) → see `§6.3` row.
- `MASTER-PLAN Phase 5` — Log.
- `MASTER-PLAN Phase 5.5` — Plan.
- `MASTER-PLAN Phase 5.5 §5.5.0` — Step log (epilogue, production wiring, diff2 port). Epilogue content: 04-drain.md:834 "**Baselines.** Each tracked file's remote version becomes its baseline"
- `MASTER-PLAN Phase 5.5 §5.5.0 п.6` — Gate and device pass. The property behind it: 04-drain.md:198 "In practice the"
- `MASTER-PLAN Phase 5.5` — Log.
- `MASTER-PLAN` — Work list, done or rejected.
- `MASTER-PLAN` — Plan.
- `MASTER-PLAN` — Log. The `.gitignore` seed fix → chapter 2; layer 2 from the tree snapshot: 04-drain.md:465 "**The full file list of the head**, if the drain has it"
- `MASTER-PLAN Phase 6` — Test log.
- `MASTER-PLAN Phase 6` — Test log; scope → chapter 2.
- `MASTER-PLAN Phase 6` — Test log.
- `MASTER-PLAN Phase 7` — Plan.
- `MASTER-PLAN §3` — Plan.
- `MASTER-PLAN §4` — Process rules.
- `MASTER-PLAN §5` — Plan.
- `MASTER-PLAN §6` — Header.
- `MASTER-PLAN §6.1` — History.
- `MASTER-PLAN §6.2` — The diff2 port.
- `MASTER-PLAN §6.7` — The §8.8 fold → 05-conflicts.md:240 "**A newer version from GitHub.**"
- `MASTER-PLAN §7` — Header.
- `MASTER-PLAN §7.7 (first)` — Analysis and refactor log.
- `MASTER-PLAN §7.7 (first)` — Refactor log.
- `MASTER-PLAN §7.7 (first)` — Refactor log. The rule behind it (merge off the main thread): 04-drain.md:217 "The merge itself runs in a" → chapter 8.
- `MASTER-PLAN §7.7 (first)` — Refactor log.
- `MASTER-PLAN §7.7 (first)` — Refactor log.
- `MASTER-PLAN §7.7 (first)` — Method note.
- `MASTER-PLAN §7.7 (first)` — Plan.
- `MASTER-PLAN §7.8` — Header.
- `MASTER-PLAN §7.8.1` — diff2 port.
- `MASTER-PLAN §7.8.3` — Plan.
- `MASTER-PLAN §7.8.4` — The drain-only command exists: 03-commit-pass.md:103 "*Pull from repo and push stored commits* runs a drain only"; no full-disk design: …
- `MASTER-PLAN §7.8.6` — Never built (no full-disk handling in `src/`). Live statement: 03-commit-pass.md:979 "**A full disk has no design of its own.**"; 06-crash-safety.md:510 …
- `MASTER-PLAN §8` — Log.
- `MASTER-PLAN §8.1` — Test registry; `G9-concurrent-push-mid-drain.test.ts:43` cites it.
- `MASTER-PLAN §8.1.1` — Test registry.
- `MASTER-PLAN §8.1.2` — Test registry.
- `MASTER-PLAN §8.1.3` — Test registry.
- `MASTER-PLAN §8.1.4` — Test registry.
- `MASTER-PLAN §8.1.5` — Test map; a candidate for ch10's rule→test map.
- `MASTER-PLAN §8.2` — Log.
- `MASTER-PLAN §8.2` — Log.
- `MASTER-PLAN §8.2` — Log.
- `MASTER-PLAN §8.2` — Log.
- `MASTER-PLAN §8.2` — Log.
- `MASTER-PLAN §8.2` — Log.

### SYNC2-METAFILE-REFACTOR.md (2)

- `METAFILE §1.B` — Its store (`invariant-state.ts`) was deleted (`gitignore-invariants.ts:432`). The successor seeds file: 01-data-model.md:707 "This file holds the …
- `METAFILE §4` — Work order. Code cites it for the write-amplification measurement (`file-baselines.ts:115`, `p7-metafile-write-amplification.test.ts:12`), a perf baseline → …
