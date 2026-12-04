# PLUGIN-UPDATE-COMPAT — оновлення плагінів між пристроями з різними версіями Obsidian

> **Статус:** дизайн-документ, НЕ реалізовано. Дві незалежні фази + §5.11.
>
> ⚙️ **РЕВІЗОВАНО 2026-09-30 під новий двигун.** Фазу 2 писано влітку під `pullIfNeeded` /
> `bootstrapFromRemote`; після SWITCH цього коду немає. **§5.12 — обов'язкове до читання
> перед §5.2, §5.6 і §5.9; де вони розходяться, права §5.12.**
> Тим самим проходом: закрито ⚠️ про `gitAuthor` (шапка нижче), ухвалено рішення по
> §5.11 (версійна позначка в рядку-маркері), підтверджено §5.8 (без UI).
>
> **Проблема.** Пристрої, що синхронізують один vault, майже завжди мають РІЗНІ версії
> Obsidian, і це нормальний стан, а не збій: оновлення застосунку опційне, користувач має
> право вимкнути автооновлення і залишитись на старій версії назавжди. Коли з іншого
> пристрою прилітає оновлення плагіна, розраховане на новіший Obsidian, у нас ламаються
> дві різні речі — і лише одна з них справді наша провина.
>
> **Область:**
> - **Фаза 1 (§4)** — чесний авто-релоад. Не вивантажувати працюючий плагін, якщо не можемо
>   гарантовано повернути його назад; не рапортувати успіх, якщо його не було. Мала,
>   самодостатня, ні від чого не залежить.
> - **Фаза 2 (§5)** — `heldPluginUpdates`: утримання несумісного оновлення, поки Obsidian не
>   доросте. Стан живе В МЕТАФАЙЛІ поруч із per-file baseline — див.
>   [`SYNC2-METAFILE-REFACTOR.md`](./SYNC2-METAFILE-REFACTOR.md); цей документ описує
>   ПОВЕДІНКУ, той — сховище.
>
> **Поза областю:** загальний механізм відкладеного застосування для будь-яких файлів
> (§8.1 — розглянуто й відхилено), поведінка diff2, конфлікти.

---


## ⚠️ FIELD BUG 2026-09-28 — the 3.a seam ignored the base (FIXED, and it narrows this doc's scope)

One device, one user, nothing incoming from the server — and a freshly built
`main.js` was overwritten by a stale one. Worth recording here because the seam
this document is about is what caused it.

**What happened.** An expired token left one commit's batch unpushed. Once the
token was fixed, the drain pushed TWO batches in a row. Batch 1 carried the OLD
`main.js` and moved the head. Batch 2 then read `main.js` at the NEW head — our
own bytes from seconds earlier — and `isPluginCoreCollision` called it a
collision, because it asked only whether **both sides exist**, never whether the
remote had **moved**:

```js
PLUGIN_CORE_FILE.test(path) && local.sha !== null && remote.sha !== null
```

The mtime tiebreak then handed the vault the stale build.

**The chaining and the rolling base were NOT at fault.** The log shows batch 2
reading the correct new head, and `tracked.remote` carrying our own push — all
the machinery that makes "our own push is never a foreign change" work. It lives
in rule 3.b, and this seam was jumping in front of it. The comment above the seam
has claimed "a genuine two-sided collision" since THE SWITCH; the code only
checked EXISTENCE, and "differ" is not "both changed".

**Fix:** the seam now also requires `local.sha !== base.sha && remote.sha !==
base.sha` — the same base-awareness 3.b already had. Reproduced as a RED test
first (`diff3.test.ts`, both one-sided directions), with the mtimes set so that
reaching the tiebreak GIVES REMOTE THE WIN, so a regression fails loudly instead
of passing by luck.

**Scope note, measured rather than assumed:** the general `.obsidian/`
conflict-free path (3.b) is NOT in the same state. `remoteUnmovedLocalLive` and
`localUnmovedRemoteLive` both take `base` and compare against it, so one-sided
changes there are answered correctly and the mtime fallback fires only when both
sides genuinely moved. Only 3.a — the interim plugin-core seam this document
replaces — was base-blind.

## ⚠️ REGRESSION 2026-10-05 — a staged self-update waited for a manual restart (FIXED)

The owner's `~/Obsidian-test`: the drain logged `self-update staged for the next
start`, and nothing happened until Obsidian was restarted by hand. The design has
always been that our own plugin updates DYNAMICALLY, BRAT-style, like any other
(`bcc2cbe`: "We treat self the same as any other plugin"). The tab-layout restore
across a fast reload exists for exactly that moment.

**Cause.** `86c808e` (2026-10-01) made the bootloader the only writer of our live
`main.js`: the drain stages the bytes and reports the path in `selfUpdateStaged`,
not in `vaultStepWrites`. The manager derived the plugin ids for
`onPluginsAffected` from the written paths only, so our id never reached the
reload, and the onload that applies the stage never ran.

**Fix.** The ids are derived from `vaultStepWrites + vaultStepRemoves +
selfUpdateStaged`. The chain is the designed one again: staged → our reload (last,
after the layout capture) → the bootloader applies the stage at the top of onload
→ it reloads us with the new code. The 2026-10-01 rule still holds: the live file
is replaced only by healthy running code at the top of onload. RED first in
`sync2-manager.test.ts`.

**Found on the same run — an uncaught TypeError on a click-enable.** When the
bootloader applies a stage, onload returns BEFORE loadSettings (the scheduled
reload replaces the instance). Obsidian still calls `onUserEnable()` on that
half-loaded instance after a click-enable, and it read `this.settings` →
`Cannot read properties of undefined (reading 'githubToken')`. Harmless (the
reload went fine) but it looks like a failure. `onUserEnable` now returns when
settings were never loaded (`tests/main-user-enable.test.ts`).

## ⚠️ FIELD FINDING 2026-10-05 — an applied self-update read as a local edit (FIXED)

The owner's ping-pong between two test vaults: after the bootloader applied a
staged build of our plugin, the NEXT commit queued "modified main.js" — the build
just RECEIVED. The drain leaves the baseline old while the bytes are only staged
(`86c808e`'s downgrade trap), and the bootloader runs before any store is open, so
nothing ever told the baseline the stage had landed. With the server unchanged it
was a harmless no-op; with a newer build already there it became a false
plugin-core collision decided by the clock.

**Fix.** The bootloader records what it applied (`.runtime/.self-update-applied`:
`<path> <sha>` per file, only when it can hash). The next onload, stores open,
writes the baseline (sha, size, mtime) for each recorded file whose LIVE bytes
still hash to that sha, then removes the record. **It also drops that path's
`.recheck-paths` note** (owner, 2026-10-06): the drain leaves one when it stages,
and once the stage is applied and settled the question is answered — the field run
showed it costing one redundant `re-asking …main.js` request per self-update. Only
SETTLED paths: an unsettled one keeps its open question. Applies to exactly the three files
the bootloader stages (`SELF_UPDATE_FILES`: main.js, manifest.json, styles.css) —
every other file, ours or not, is written by the drain itself and gets its baseline
in the same sync.

**Failure modes (owner's question).** Record missing → the old behaviour (commit
sees a change, the drain re-checks it). Torn or stale record → the sha does not
match the live file, the line is skipped. Crash between the baseline write and the
removal → the same lines re-apply identically. Baseline write fails → logged, the
record stays, the next start retries. RESET wipes `.runtime/`. The record is
removed after every settle, so nothing lingers. The live-sha check is the guard:
a baseline can only be set to bytes that are actually on disk AND were actually
applied. Tests: `tests/sync2/self-update-applied.test.ts` (a mutation that drops
the sha check fails two of them).

## ⚠️ FIELD BUG 2026-10-05 — the 3.a seam read "never had it" as "deleted it" (FIXED)

The owner's fresh test vault (only `Welcome.md`, the top level of `.obsidian/` and
our own plugin), reproduced on two clean runs: every core file of each plugin
that existed **only on the server** was logged as `plugin-core collision resolved
by mtime (local=?)`. Each one paid an extra commits-for-path request, ~11 s for
26 files, for a collision that never happened. The result happened to be right:
the absent local side carried mtime 0, so the clock handed the win to the server.

**Why.** The Vault-step hands `_diff3` a file missing from the disk as `DELETED`
(B.9 — so a file deleted DURING the drain is not resurrected). `_diff3` replaces
a DELETED side's sha with the non-null sentinel, and the seam then saw two
non-null shas, both different from a null base: "deleted here, present there".

**The owner's rule.** With **no base** for the path, nobody can have deleted
anything — the side that EXISTS wins, through 3.b, with no collision. A new
plugin from the server is simply installed, and enabled plugins are then reloaded
BRAT-style. With **a base** (including after a force push, where discovery
supplies the real one), a deletion on either side IS a genuine collision and
stays with the version resolver: "Видалення можливе! І локально і віддалено". No
base with both sides present and different is still a collision.

**Fix:** the seam also requires
`!(base.sha === null && (local.mode === DELETED || remote.mode === DELETED))`.
RED first in `diff3.test.ts` (both directions) and in `drain.test.ts` (a
server-only plugin is written with zero mtime requests and no collision line).
The two "with a base, a deletion IS a collision" pins catch a fix that excludes
DELETED everywhere: a mutation that drops the no-base condition fails exactly
those two.

✅ **CLOSED 2026-09-30 — was: the mtime fallback's INPUT can be wrong.** The concern was
that `remote.mtime` comes from the commit's `committer.date`, which is only the edit
moment because the engine injects `date = batch.createdAt` — and that injection was
skipped whenever `gitAuthor()` returned null, i.e. whenever the optional
`gitAuthorEmail` setting was empty, leaving GitHub to stamp PUSH time. Measured
against the live API: a date-only author is REJECTED ("email", "name" weren't
supplied), and name+email+date IS honoured.

Closed by `ba7a0b5` / `914a4a4`: `resolveGitIdentity` (`src/sync2/git-identity.ts:54`)
is now **pure and total** — it falls back to the authenticated account, then to the repo
owner, then to a derived no-reply address, and never returns null. `main.ts:1321` wires
it as `gitAuthor: () => resolveGitIdentity(this.settings)`, so every main-branch push
carries name+email+date and the date sticks. The data-integrity invariant no longer
hangs on an optional cosmetic field. No owner decision needed.


## 1. Інцидент 2026-08-02, з якого все почалося

З телефона (`VladPixel 6 Pro`, коміт `bd9d02d9`) приїхало оновлення Templater
`2.20.6` → `2.24.3`. На MacBook у той момент був запущений Obsidian 1.12.x.

Синхронізація відпрацювала **бездоганно**: усі чотири файли плагіна лягли на диск
побайтово тотожні віддаленим (звірено `git hash-object` проти GitHub tree). Далі наш
BRAT-style авто-релоад вивантажив працюючий Templater і не зміг завантажити новий.
У лозі при цьому:

```
BRAT-style reload scheduled  ids=["git-easy-sync","templater-obsidian"]
BRAT-style reload done       id="templater-obsidian"      ← НЕПРАВДА
```

Полагодилося перезапуском Obsidian (застосувалася вже завантажена 1.13.4) і ручним
вмиканням плагіна.

**Ключове спостереження, з якого росте вся Фаза 2:** якби ми плагін НЕ чіпали, старий
Templater 2.20.6 продовжив би працювати з пам'яті до наступного перезапуску Obsidian — а
на той момент застосунок уже 1.13.4 і нова версія піднімається сама. Користувач не
помітив би нічого. **Релоад перетворив нешкідливий розбіг версій на зламаний плагін.**

---

## 2. Перевірені факти про Obsidian (первинне джерело)

Ця секція — фундамент решти документа. Дві поширені й правдоподібні тези виявилися
хибними; обидві були перевірені не за пам'яттю, а грепом по бандлу застосунку.

Бандл — це **версійований asar у `~/Library/Application Support/obsidian/`**
(`obsidian-<version>.asar`), а НЕ `/Applications/Obsidian.app/Contents/Resources/app.asar`
(той лише завантажувач). Старі версії доступні як релізні асети
`obsidianmd/obsidian-releases` (`obsidian-1.12.7.asar.gz`, ~8 МБ). Файл — один довжелезний
рядок, тому `grep -c` рахує рядки, а не входження; тіла методів дістаються так:

```bash
grep -a -o -E "prototype\.enablePlugin=function.{400}" obsidian-1.13.4.asar
```

### 2.1 `minAppVersion` НЕ перевіряється при завантаженні плагіна

Рядок `minAppVersion` трапляється в усьому бандлі **рівно двічі**: (a) у version-picker
завантажувача community-плагінів, який при несумісності тягне `versions.json` плагіна і
відкочується до найсвіжішого сумісного релізу; (b) як захардкоджений літерал при створенні
манифесту **теми**. Оскільки входжень лише два, жоден інший шлях (включно з `isDeprecated`)
до цього поля дотягнутися не може.

Реальні гейти `enablePlugin`, по порядку: `isDeprecated(manifest)`; іменний чорний список
(`cmdr` ≤0.5.4, `obsidian-image-toolkit` ≤1.4.3, `settings-search`, `better-pdf-plugin`
1.4.0); `!isDesktopApp && manifest.isDesktopOnly`. Порівняння версій немає.

Наслідок: **підняття `minAppVersion` у `manifest.json` невідтворюване як відмова
завантаження** — ні на 1.12.7, ні на 1.13.4. Спроба відтворити інцидент цим шляхом
приречена.

Наслідок для дизайну: наша перевірка `minAppVersion` — **евристика, а не дзеркало правила
Obsidian** (§5.1).

### 2.2 Справжня причина падіння Templater

Templater 2.24.3 містить оголошення класів на верхньому рівні модуля:

```js
var an = class extends ft.SettingPage      { … }
var Ji = class extends Zr.ConfirmationModal { … }
```

`SettingPage` у бандлі Obsidian 1.12.7 — **нуль входжень**; у 1.13.4 присутній.
Звірка по типах з npm (опубліковані версії розріджені; 1.12.3 — остання перед 1.13.0):

| символ | 1.12.3 | 1.13.0 |
|---|---|---|
| `AbstractInputSuggest` | є | є |
| `SettingGroup` | є | є |
| `SettingPage` | **немає** | є |
| `ConfirmationModal` | **немає** | є |

`class extends undefined` кидає `TypeError` **при обчисленні модуля, до `onload()`**. Жоден
обробник помилок усередині плагіна цього спіймати не може.

### 2.3 `enablePlugin` повертає `false`, а не кидає

```js
try { this.loadingPluginId = e; await this.loadPlugin(e, t) }
catch (i) {
  this.loadingPluginId = null;
  new Notice(msgFailedToLoadPlugin({plugin: e}));
  console.error("Plugin failure: " + e, i);
  return false;                       // ← НЕ throw
}
```

Тому `reloadPluginById(...).then(() => log("done"))` дає **гарантований хибний зелений**.
Ідентично в 1.12.7 і 1.13.4.

### 2.4 `reloadPlugin` не існує

Нуль входжень і в 1.12.7, і в 1.13.4. Наш feature-detect у `reloadPluginById`
(`src/main.ts:152-168`) завжди провалюється в гілку `disablePlugin` + `enablePlugin` —
на десктопі теж. Окремої «десктопної» поведінки немає. Не використовувати й не перевіряти
існування `reloadPlugin`, одразу завжди використовувати `disablePlugin` + `enablePlugin`.

### 2.5 Стан увімкненості губимо НЕ ми

Персистять лише варіанти `...AndSave`:

```js
disablePluginAndSave(id) { enabledPlugins.delete(id); requestSaveConfig(); await disablePlugin(id,true) }
enablePluginAndSave(id)  { if (await enablePlugin(id,true)) { enabledPlugins.add(id); requestSaveConfig() } }
```

Ми викликаємо голі `disablePlugin`/`enablePlugin` — вони не чіпають ні `enabledPlugins`, ні
файл конфігу (`didChange()` — це дебаунснутий `trigger("changed")`, не запис).

**Хто саме переписав `community-plugins.json` в інциденті — не встановлено.** Записати міг
лише один із варіантів `...AndSave`, а їх викликає UI налаштувань, не ми. Точна послідовність
кліків нез'ясована й тут не домислюється.

**Тому «відновлення втраченого стану увімкненості» в цьому документі НЕМАЄ.** Нема чого
відновлювати: наш код цього стану не торкається.

### 2.6 На холодному старті невдале завантаження стан НЕ руйнує

Стартовий шлях менеджера плагінів:

```js
this.enabledPlugins = new Set(await readConfigJson("community-plugins"));
await this.loadManifests();
… цикл по плагінах …
catch (h) { console.error(h); }     // залогував і пішов далі
… this.didChange();                 // подія, НЕ запис
```

Ніде в цьому шляху немає ні `enabledPlugins.delete`, ні `requestSaveConfig` — персистять
лише варіанти `...AndSave` (§2.5). Отже якщо на диску лежить несумісна версія, Obsidian на
кожному старті намагатиметься її завантажити, показуватиме «Failed to load plugin» і йтиме
далі, **не втрачаючи запису про увімкненість**. Коли застосунок дожене потрібну версію,
плагін підніметься сам.

**Це те, що робить несумісні файли на диску інертними, а не «міною»** (§3): найгірший
наслідок — повторюване повідомлення про помилку, і стан самолікується. Саме тому Фаза 1
може дозволити собі просто НЕ чіпати плагін: вона нічого не «сподівається» від
завантажувача, вона лише не руйнує те, що вже працює в пам'яті.

### 2.7 Уся ця поверхня — недокументована

`unloadPlugin` = 0 входжень у публічних типах; `app.plugins` = 0 входжень. Наш власний
коментар (`src/main.ts:118-120`) це визнає. Все з §2.3–§2.6 — **спостережена поведінка двох
версій, а не контракт**. Звідси вимога §4.2: не спиратися на жоден одиничний сигнал.

---

## 3. Розмежування провини

| що | чия проблема | лікування |
|---|---|---|
| файли несумісної версії лежать на диску | інгерентно для будь-якої синхронізації (те саме робить Obsidian Sync) | Фаза 2 — необов'язкова, але корисна |
| **працюючий плагін вивантажено серед сесії** | **наша, однозначно** | **Фаза 1** |
| у лог і в Notice відрапортовано успіх | наша, однозначно | Фаза 1 |
| запис зник із `community-plugins.json` | не наша (§2.5) | — |

---

## 4. Фаза 1 — чесний авто-релоад

Мала, самодостатня, робиться незалежно від рішення щодо Фази 2. Закриває клас «тиха втрата
із зеленим рапортом» **для будь-якої причини відмови**, включно з тими, які евристика
Фази 2 не спіймає ніколи.

### 4.1 Пропуск релоаду за евристикою

**Спершу — як файли плагіна взагалі потрапляють на диск** (без цього наступна вимога
читається неправильно). Усередині `pullIfNeeded`, для кожного файла з `compare(base…head)`,
що пройшов `checkSyncable`:

1. **Локальний файл не змінений** відносно baseline → віддалена версія застосовується прямо.
2. **Локальний файл теж змінений** → Case 3 (`src/sync2/sync2-manager.ts:2066`):
   `attemptAutoMerge`, а для файлів у папці плагіна попередньо збирається `pluginResolve`
   (`readPluginResolveContext`, `:2368`) — версії з манифестів обох сторін плюс mtime бандла.
   Сторона «ours» береться з `pullBundleSnapshots`, знятого **до** циклу (`:1277`), щоб уже
   застосований сусідній файл не спотворив картину. `.js` і `manifest.json` ніколи не
   мержаться текстово (`src/sync2/plugin-js.ts` — 3-way по мініфікованому бандлу дає
   нежиттєздатний гібрид), і **конфлікт для файлів папки плагіна не реєструється ніколи**
   (§28): резолвер завжди обирає сторону.
   - `atomic / ours` → **нічого не пишеться**; snapshot лишається на старому SHA, і
     наступний push відправить локальну версію в репо;
   - `atomic / theirs` → `writeBinaryRemote` → перезапис.
3. **Запис** (`writeBinaryRemote`, `:2234`): наш власний плагін іде marker-протоколом
   self-update, решта — через `atomicWriteFile` (sync-tmp → swap → backup). І лише **після**
   успішного запису викликається `maybeMarkPluginAffected(path)` (`:2260`).
4. Накопичений `affectedPluginIds` наприкінці drain іде в `handlePluginsAffectedReload`.

**Тобто до вирішення «хто виграв» поверх локального `manifest.json` нічого не лягає**, і
присутність плагіна в списку релоаду вже означає «щось на диску змінилося» — окремо це
перевіряти не треба.

Сама перевірка. У `handlePluginsAffectedReload` (`src/main.ts:1951`), поруч із наявною
перевіркою «плагін увімкнений», додати другу: прочитати `manifest.json` плагіна **з диска на
момент релоаду** і

```ts
if (!requireApiVersion(manifest.minAppVersion)) → релоад ПРОПУСТИТИ
```

- ⚠️ Читати саме **з диска, а не з `app.plugins.manifests[id]`** — той кеш заповнюється при
  старті Obsidian, і `enablePlugin` бере саме його (§2.1). Це логічний висновок, не вимір —
  перевірити на живому запуску.
- **Не «щойно записаний», а «той, що зараз на диску».** Манифест міг цього drain'у взагалі
  не писатися (змінився лише `main.js`; або для манифесту переміг «ours»), і це не має
  значення: диск завжди тримає переможця, тобто рівно ту версію, яку Obsidian прочитає при
  завантаженні. Саме її і треба перевіряти.
- `requireApiVersion` (`obsidian.d.ts:3526`) і `apiVersion` (`:378`) — публічний API. Своє
  порівняння версій НЕ писати: обрізання до `major.minor` дає хибний пропуск (плагін просить
  `1.13.4`, у нас `1.13.0` → обидва згортаються в «1.13» → не спрацює).
- `manifest.json` відсутній, битий або без `minAppVersion` → **не релоадити** і залишити
  запис у лозі. Ціна помилкового пропуску — користувач перезапустить Obsidian; ціна
  помилкового релоаду — інцидент §1.
- **`isDesktopOnly` перевіряється нарівні з `minAppVersion`** — на мобільному
  `!isDesktopApp && manifest.isDesktopOnly` теж означає «релоад пропустити». Це не
  перестраховка: конкретний випадок — плагін БУВ увімкнений і працює, а нова версія
  **додала** прапорець. Він у `enabledPlugins`, тож фільтр «пропускати вимкнені» не спрацює,
  і релоад уб'є працюючий плагін. Розбір — §5.1.

> **Не плутати з Фазою 2 — це різні механізми в різні моменти.**
>
> | | Фаза 1 (§4.1) | Фаза 2 (§5) |
> |---|---|---|
> | коли | наприкінці drain | під час drain |
> | стан диска | файли **вже записані** | ще **нічого не записано** |
> | джерело манифесту | **диск** (переможець §28) | **репо** (`safeFetchContents`) |
> | дія | пропустити релоад | не писати файли взагалі |
> | результат для користувача | стара версія працює до рестарту | стара версія працює **і далі** |
>
> **Якщо Фазу 2 буде побудовано, гейт §4.1 майже перестане спрацьовувати:** несумісне
> оновлення просто не дійде до диска, плагін не потрапить у список зачеплених, і релоаду не
> буде. Це нормально — §4.1 лишається другою лінією для випадків, які Фаза 2 не морозить
> (у зміні немає `manifest.json`, тобто версія не мінялася). А от **§4.2 і §4.3 потрібні
> завжди** й від Фази 2 не залежать: вони ловлять відмову з БУДЬ-ЯКОЇ причини, а не лише
> через версію.

### 4.2 Перевірка постумови — подвійна

`reloadPluginById` (`src/main.ts:152-168`) відкидає значення, які повертають `reloadPlugin`
і `enablePlugin`. Перестати їх відкидати. Але жоден одиничний сигнал не надійний (§2.7):

```
відмова  =  (результат === false)  АБО  (pm.plugins?.[id] відсутній)
```

- **boolean** — правильний сигнал сьогодні (§2.3), але це внутрішня деталь, завтра може
  стати `void`;
- **`pm.plugins[id]`** — має власну дірку: `loadPlugin` робить `this.plugins[e] = n`
  **до** `await n.load()`, тож при падінні саме в `onload()` запис лишається заповненим.

Хибних тривог кон'юнкція не дає: якщо плагін справді завантажився, обидві умови хибні.

⚠️ **НЕ перевіряти `enabledPlugins.has(id)`** — голі `disablePlugin`/`enablePlugin` цю
множину не чіпають (§2.5), перевірка завжди читатиме `true`.

### 4.3 Чесне повідомлення

При виявленій відмові: `logger.error`, а в Notice — те, що користувач може зробити
(«Templater не вдалося перезавантажити — перезапустіть Obsidian»). Поточний Notice
«N plugins updated» показується **до** результату релоаду — перенести або уточнити.

**Що бачить користувач — рішення власника 2026-10-05:**

- **Тост на КОЖЕН перезавантажений плагін**, 3 с, у стосі: `Plugin "cmdr" updated to
  0.5.5`. Версія — лише коли відома з обох боків і ЗМІНИЛАСЬ (стара — з живого
  екземпляра до релоаду, `plugins[id].manifest.version`; нова — з `manifest.json` на
  диску); інакше просто `Plugin "cmdr" updated` (перезбірка тієї ж версії). Зведений
  тост «N plugins updated» прибрано. Вимкнені плагіни тостів НЕ отримують.
- **Рядок у підсумку синхронізації:** `9 plugins updated` / `1 plugin removed` під
  «Sync done — …» — рахуються ВСІ плагіни, файли яких змінились, увімкнені й ні («9
  plugins updated» на першому прийомі — підказка зазирнути в Settings). Підсумок із
  таким рядком тримається **2,5 с**.
- **Наш власний плагін** перезавантажується не раніше ніж через 2,75 с
  (`SELF_RELOAD_DELAY_MS`): релоад знищує цей екземпляр разом із повідомленням, тож
  спершу підсумок має бути дочитаний. Тост завантажувача — за тим самим правилом
  версії (`fromVersion` = версія коду, що виконує завантажувач). ⚠️ Механізм релоаду
  для НАШОГО id тосту не показує: він продовжує виконуватись у вже вивантаженому
  старому екземплярі, і разом із тостом завантажувача власник побачив ДВА
  «updated» на одне оновлення (2026-10-05). Говорить лише завантажувач — він знає,
  що нову збірку застосовано; релоад без застосованої збірки коду не змінив.
- **Видалений плагін** (після синхронізації нема його `manifest.json`), якщо він
  увімкнений: одразу `disablePluginAndSave` + тост `Plugin "cmdr" removed`. Раніше
  `reloadSkipReason` бачив «manifest.json not readable» і пропускав його — плагін
  працював із пам'яті без файлів до перезапуску, а потім тихо зникав. `AndSave` —
  свідомо (власник): хто видалив плагін, той знав що робить; повторне ввімкнення —
  свідомий акт на кожному пристрої. Пошкоджений (але наявний) manifest — як і раніше
  пропуск; невдала перевірка існування — «не видалено» (ніколи не вивантажуємо
  навмання).

### 4.4 Наш власний плагін

**Чому bootloader не місце для гейта — «курка і яйце».** Bootloader виконується лише тоді,
коли наш код успішно завантажився, тобто працююча версія **за визначенням сумісна** з цим
Obsidian. Питати там «чи я сумісний?» безглуздо: відповідь завжди «так». А поки плагін НЕ
запущено, ми взагалі нічого не знаємо про стан файлів у папці — жодного нашого коду не
виконується.

Єдине, що bootloader МІГ БИ перевіряти, — сумісність **відкладених** файлів, які він
збирається застосувати. Але відкладена пара `sync-tmp` + marker виникає лише після краху
drain'у, а drain застейджив би несумісну версію тільки за відсутності гейта §4.1 / Фази 2.
Тобто це третя лінія оборони для крашового вікна всередині події, якої не має бути. **Не
будуємо.**

**Друге правдоподібне заперечення — що працюючий екземпляр не може вимкнути сам себе, тож
проблеми немає взагалі. Може, і робить це сьогодні.** `applySelfUpdateOwnFile`
(`src/sync2/sync2-manager.ts`, кроки 3-4) виконує підміну **прямо під час drain**, не при
наступному старті, і додає власний id у `affectedPluginIds`:

```js
await adapter.rename(path, bakPath);      // Steps 3-4: atomic swap
await adapter.rename(tmpPath, path);
…
this.affectedPluginIds.add(this.selfPluginId);
```

`handlePluginsAffectedReload` це підтверджує коментарем: *«Self is treated the same as any
other plugin: the new main.js is already on disk (the marker swap completed), so
disable+enable loads the new code»*, а `setTimeout(500)` існує саме щоб *«the drain stack
frame unwinds before a self-reload tears this instance down»*. Тобто ми штатно робимо
`disablePlugin(self)`, і якщо новий код несумісний — падаємо.

**Наслідок приємний: окремого механізму не потрібно.** Самооновлення йде ТИМ САМИМ шляхом
релоаду, тож §4.1 і §4.2 покривають його автоматично. Bootloader
(`src/sync2/plugin-update-bootloader.ts`, виклик із `src/main.ts:309`) — вужчий випадок:
він застосовує ВІДКЛАДЕНУ підміну після обірваного drain'у, тобто лише крашове вікно.

**Але наслідок відмови для нас важчий, ніж для чужого плагіна.** Пропуск релоаду (§4.1)
залишає нові файли на диску; при наступному старті Obsidian спробує їх завантажити і, якщо
ще зарано, покаже помилку й піде далі (§2.6). Для стороннього плагіна це прийнятно. Для нас
це означає, що **синхронізація тихо мертва** до оновлення застосунку.

Тому відповідь — **Фаза 2 морозить і нашу папку теж. ВИРІШЕНО (2026-08-02, §7).**
Несумісна версія взагалі не лягає на диск, підміни немає, пари sync-tmp+marker немає,
bootloader'у нема чого застосовувати. Стара версія працює далі, доки Obsidian не дожене.
Це стосується обох сценаріїв — і drain, і bootstrap (§5.9.1).

**Залишковий ризик у DRAIN-сценарії, ПОКИ Фази 2 немає, — ПРИЙНЯТИЙ (рішення власника,
2026-08-02).** Після Фази 2 він зникає разом із причиною: несумісне самооновлення просто не
лягає на диск. Нижче — про період до того, і про випадки, коли евристика промахнеться (§5.1). Якщо
несумісне самооновлення все ж ляже і ми впадемо, жоден наш механізм не спрацює: нічого нашого
не виконується — ні гейт, ні заморозка, ні лог. Але **ми не єдиний механізм в Obsidian, і це
не катастрофа.** Наш плагін ставиться через BRAT / Community Plugins, а обидва звіряються з
`versions.json` і беруть найсвіжішу СУМІСНУ версію (§2.1 — той самий version-picker). Файл у
нас є, `version-bump.mjs` дописує в нього рядок на кожному релізі. Тож користувач, помітивши,
що синхронізація стоїть, перевстановлює плагін звичайним шляхом і отримує робочу версію.

Сьогодні все одно латентно — наш `minAppVersion` = 1.7.7 і під нашим контролем. Правило
лишається пунктом чеклиста, а не блокером: **перед підняттям нашого `minAppVersion`
перевірити, що або Фаза 2 покриває нашу папку, або гейт §4.1 на місці** — щоб не змушувати
користувачів до зайвого клацання.

#### Видалення НАШОГО плагіна з пристрою — завжди тільки локальне

Наслідок, який варто знати, бо він структурний, а не випадковий. `uninstallPlugin`
починається з `disablePluginAndSave` і лише потім робить `rmdir` теки (§5.7). Отже **немає
моменту, коли ми виконуємось, а наших файлів уже немає**: до видалення теки нас уже
вивантажено. Спостерегти власне видалення й запушити його ми не можемо в принципі — у репо
та на інших пристроях плагін лишається.

Що з цього випливає при перевстановленні:

- **`.runtime/` гине разом із текою** — черга push'ів, записи конфліктів, кошик,
  pending-deletions. Усе це живе за шляхом `<configDir>/plugins/<self>/.runtime/`.
- **Доля метафайлу — і з нею весь висновок — залежить від того, чи вже приїхав
  METAFILE-REFACTOR:**

  | | де лежить метафайл | переживає видалення? | що робить перший sync після перевстановлення |
  |---|---|---|---|
  | **сьогодні** | `<configDir>/git-easy-sync-metadata.json` (`snapshot-store.ts:182`) — ПОЗА текою плагіна | **так**, `rmdir` його не чіпає | `lastSyncCommitSha` не `null` → bootstrap НЕ запускається → працює гейт **§5.2** |
  | **після рефакторингу** | `.runtime/metadata.json` + `.runtime/file-baselines/` ([`SYNC2-METAFILE-REFACTOR.md`](./SYNC2-METAFILE-REFACTOR.md) §2) — УСЕРЕДИНІ теки | **ні**, гине разом із `.runtime/` | `lastSyncCommitSha === null` → **bootstrap запускається** → працює гейт **§5.9** |

  ⚠️ Тобто той самий сценарій маршрутизується у РІЗНІ гейти залежно від того, коли його
  запустити. Обидва мають бути реалізовані ще й тому.
- **Втрата `heldPluginUpdates` разом із метафайлом — не проблема.** Запис зберігається в
  метафайлі (§5.5), тож після рефакторингу він теж гине при видаленні. Але умова заморозки
  **перераховується** з вхідного манифесту, тож bootstrap просто заморозить те саме наново.
  Це та сама властивість, заради якої §8.1 обрав запис замість збереженого вмісту.
- І перший же sync поверне з репо нашу папку. **Тобто «видалити й поставити наново» не є
  виходом із ситуації §5.9.1**: якщо в репо лежить несумісна версія, вона приїде знову.

⚠️ **Але в BOOTSTRAP-сценарії ця оцінка не діє: там «один клік» не тримається.** Розбір —
§5.9.1. Прийняття ризику вище стосується випадку, коли несумісна версія прилітає в звичайному
drain на працюючому пристрої; сценарій першого налаштування влаштований інакше.

---

## 5. Фаза 2 — `heldPluginUpdates`

**Мета:** поки Obsidian на цьому пристрої не доріс до вимог нової версії плагіна —
несумісні файли на диск **не потрапляють узагалі**, і стара робоча версія продовжує
працювати, зокрема **через перезапуски**. Коли застосунок доріс — оновлення застосовується
автоматично.

Це та частина, яка потрібна користувачам із назавжди замороженим Obsidian: без неї плагін
працює лише до першого перезапуску, а далі зламаний назавжди.

### 5.1 Умова заморозки — евристика, і це треба знати

`minAppVersion` — не вимога Obsidian (§2.1), а **заява автора плагіна**: «моєму коду
потрібен щонайменше такий застосунок». Корелює добре — Templater підняв поле до `1.13.0`
рівно тому, що взяв `SettingPage`, який з'явився в 1.13.0.

Режими промаху:
- **автор забув підняти поле** → морозити не станемо, плагін впаде. Ловиться Фазою 1
  (чесний звіт замість «done»);
- **автор перестрахувався** → заморозимо без потреби. Шкоди нема: стара версія працює,
  оновлення приїде, коли застосунок дожене.

Якщо Obsidian колись почне виконувати `minAppVersion` сам — евристика стане точним
дзеркалом його правила, тобто **надійнішою**. Цей сценарій для дизайну нейтральний.

#### `isDesktopOnly` — умовою заморозки НЕ є (рішення 2026-08-02)

Desktop-only плагіни неминуче потрапляють у репо з десктопа. Спокуса морозити їх на
мобільному є — телефон би не тягнув бандли, які там не запрацюють. **Не морозимо.**

Що тут інакше, ніж із `minAppVersion`. Це **справжнє правило Obsidian, а не наша евристика**:
`!isDesktopApp && manifest.isDesktopOnly → return false` в `enablePlugin` (§2.1, перевірено
в бандлі). На мобільному такий плагін просто ніколи не вмикається — мовчки, без падіння.
Тобто його файли на телефоні **інертні**: займають місце й нічого не роблять.

Чому заморозка тут — погана угода:

| | `minAppVersion` | `isDesktopOnly` |
|---|---|---|
| тривалість | тимчасова | фактично постійна |
| що знімає | **локальна** подія: Obsidian оновився | **віддалена**: автор прибрав прапорець |
| як дізнаємось | `requireApiVersion()` офлайн на початку кожного drain | ніяк: заморожений шлях відфільтрований з кожного `compare` |

Друге — замкнене коло: щоб дізнатися, що плагін став мобільним, треба прочитати новий
манифест; щоб прочитати — треба розморозитися. Розірвати його можна лише періодичним
опитуванням репозиторію по заморожених шляхах — цілим новим механізмом, який для
`minAppVersion` не потрібен узагалі.

**Ціна відмови від заморозки — тільки місце на диску й трафік.** Взамін: жодного нового
механізму, жодного одностороннього капкана, і плагін лишається **актуальним**. Коли автор
колись прибере прапорець, файли вже на місці й свіжі — користувач просто вмикає плагін
руками. За заморозки він на телефоні не з'явився б ніколи.

**Але одна перевірка в §4.1 таки потрібна**, і не «про всяк випадок». Випадок конкретний:
плагін БУВ увімкнений на мобільному й працює, а в новій версії автор **додав**
`isDesktopOnly`. Тоді він у `enabledPlugins`, тож наявний фільтр «пропускати вимкнені» його
не врятує: релоад зробить `disablePlugin` успішно, а `enablePlugin` відмовить за прапорцем —
і працюючий плагін помре посеред сесії. Рівно шкода Фази 1. Тому §4.1 перевіряє
`isDesktopOnly` вхідного манифесту нарівні з `minAppVersion` і пропускає релоад.

Для протилежного випадку — плагін desktop-only від початку — робити нічого не треба: Obsidian
його на мобільному ніколи не вмикав, у `enabledPlugins` його немає, і
`handlePluginsAffectedReload` його й так пропускає.

### 5.2 Момент рішення й одиниця заморозки

Одиниця — **папка плагіна цілком**, не окремий файл.

- Рішення ухвалюється на **згрупованій по плагіну** порції вхідних змін, ДО запису
  будь-якого файла: `main.js` і `manifest.json` можуть приїхати різними батчами, а
  вирішувати треба до запису `main.js`.
- `minAppVersion` береться з **вхідного** `manifest.json`. Якщо `manifest.json` у зміні
  немає — версія не мінялася, морозити не треба.
- **`data.json` теж морозиться.** Він в алловлисті й синхронізується (є у віддаленому
  дереві). Новий конфіг нової схеми під старим `main.js` — другий спосіб зламати робочий
  плагін. Відрізняється від bootloader'а, який `data.json` виключає свідомо: свій ми з
  remote не тягнемо взагалі.

**Взаємодія з §28.** Заморозка спрацьовує на рівні `checkSyncable`, тобто **раніше**, ніж
атомарний резолвер §28 узагалі побачить файл (§4.1, крок 2). Конфлікту між двома механізмами
немає — вони на різних поверхах, — але саме тому заморозка мусить бути на рівні папки: якщо
відфільтрувати частину файлів бандла, решта дійде до §28, і той обиратиме переможця,
не знаючи про утримані файли.

Готовий будівельний блок: вхідний манифест дістається `safeFetchContents(manifestPath,
headRef)` — той самий виклик, яким §28 уже читає віддалену версію в
`readPluginResolveContext` (`src/sync2/sync2-manager.ts:2368`). Нового мережевого шляху
винаходити не треба.

⚠️ **Другий шлях запису — `bootstrapFromRemote`.** Перше в житті завантаження і відновлення з
remote йдуть **не через `pullIfNeeded`** і обходять як §28, так і гейт Фази 2. Механіка там
відрізняється в трьох місцях — окремий розділ **§5.9**.

### 5.3 Заморожений шлях невидимий В ОБИДВА БОКИ

`isSyncable` (`src/sync2/change-detector.ts:22`) — **єдиний симетричний предикат**: push
питає його через `findChanges` внутрішньо, pull — через `checkSyncable`
(`src/sync2/change-detector.ts:467`) у `pullIfNeeded`. Тому заморожений шлях достатньо
зробити несинхронізовним — існуючим і протестованим кодом.

Симетрія тут не побічний ефект, а **вимога**: якщо користувач вручну поставить сумісну
стару версію плагіна, вона не поїде в репо і не відкотить оновлення на здорових пристроях.

### 5.4 ⚠️ Baseline МУСИТЬ зберігатися в записі — інакше даунгрейд

Не самоочевидний дефект, знайдений при розборі. Pass 2 детектора
(`src/sync2/change-detector.ts:353-363`):

```ts
//   - seenIgnored: file exists on disk but is now ignored → silent
//     cleanup (gitignore is a two-way mute).
if (seenIgnored.has(path)) {
  this.store.remove(path);        // ← baseline ВИДАЛЯЄТЬСЯ
  continue;
}
```

Послідовність без збереження baseline:

1. морозимо → перший же drain **стирає baseline** усіх файлів папки;
2. минають місяці, Obsidian оновлюється, знімаємо заморозку;
3. шляхи знову синхронізовні, але baseline немає → Pass 1 бачить `store.get(path) === undefined`
   → файли виглядають як нові/змінені;
4. → **push старої локальної версії в репо** і даунгрейд на всіх пристроях.

Тому в записі зберігається baseline кожного файла папки — за формою снапшота
`{path, baselineSha, mtime, size}` (`src/sync2/snapshot-store.ts:149`), — і **першою** дією
розморозки повертається на місце.

### 5.5 Форма запису

Живе в метафайлі поруч із per-file baseline, ключ `heldPluginUpdates`. Розташування самого
метафайлу зараз змінюється — див. [`SYNC2-METAFILE-REFACTOR.md`](./SYNC2-METAFILE-REFACTOR.md)
§2: сьогодні `<configDir>/git-easy-sync-metadata.json`, у цілі — `.runtime/metadata.json`
(hot) + `.runtime/file-baselines/` (cold). Для нас це означає, що після рефакторингу запис
**не переживе видалення плагіна** — прийнятно, бо умова перераховується (§4.4). **Не окремим
файлом:** запис і baseline мусять змінюватися узгоджено (стерли baseline → мусимо мати
копію; відновили → мусимо зняти запис). Два файли дали б вікно неузгодженості при збої;
один — один атомарний запис і один шлях відновлення.

```
heldPluginUpdates: {
  "<plugin-id>": {
    minAppVersion: string,        // умова зняття
    heldVersion:   string,        // тільки для лог-рядка; може застаріти — див. §7
    frozenBeforeCommit: string,   // 🔴 ВИДАЛЕНО — див. §5.12.3
    baselines: Array<{ path, baselineSha, mtime, size }>   // §5.4
  }
}
```

🔴 **`frozenBeforeCommit` у новому двигуні НЕ ІСНУЄ (§5.12.3).** Розморозка порівнює стан
зі станом (піддерево на `head` проти відновлених baseline) і бази комітів не потребує.
Абзац нижче лишається як історія рішення — він пояснює, ЧОМУ поле мусило б бути саме
`expectedHead`, і та сама пастка «базу видно не з того боку» живе в будь-якій дельта-схемі.

⚠️ **`frozenBeforeCommit` — це `expectedHead`, а НЕ `currentHead`.** Рішення про заморозку
ухвалюється всередині `pullIfNeeded` під час обходу `cmp.files`, тобто коміт з оновленням
плагіна лежить УСЕРЕДИНІ діапазону `compare(expectedHead … currentHead)`. Якщо записати
`currentHead` («коміт на момент заморозки» — саме так це прочитається інтуїтивно), то при
розморозці `compare(currentHead … newHead)` матиме потрібний коміт **позаду бази** й не
побачить його. Це рівно та відмова, від якої існує §5.6, лише поверхом нижче. Тому поле
названо `frozenBeforeCommit` і присвоюється явно:

```ts
entry.frozenBeforeCommit = expectedHead;   // база ДО pull-у, що спричинив заморозку
```

### 5.6 Розморозка — транзакція ВСЕРЕДИНІ drain, запис знімається ОСТАННІМ

> **⚙️ ДОДАНО 2026-10-24 (власник, польова знахідка): умова розморозки — не лише «Obsidian став
> достатньо новим», а й «ПОТОЧНИЙ маніфест плагіна в репо вже не вимагає новішого Obsidian».**
> Поле (три сховища): у репо помилково потрапив `manifest.json` нашого ж плагіна з `minAppVersion
> 9.9.9`, пристрій заморозив теку, маніфест у репо виправили — а пристрій лишився замороженим
> НАЗАВЖДИ: тека ігнорується, тож виправлений маніфест ніхто не перечитує, а Obsidian 9.9.9 не буде.
> Для нашого плагіна це означає, що на пристрій більше не прийде жодне оновлення синхронізації.
>
> Тепер на кожному drain, для кожного запису, де Obsidian ще НЕ задовольняє `minAppVersion`:
> один `getContentsMetadataAtRef(<теки>/manifest.json, head)` + blob маніфесту → `decideHold`:
> - не тримати (вимогу послаблено/знято, маніфест зіпсований — та сама логіка, що при заморозці)
>   → звичайна розморозка цього розділу (бази, стан проти стану, запис — останнім);
> - досі тримати → лишаємось; запис оновлюється на ПОТОЧНІ `minAppVersion`/`heldVersion`;
> - маніфесту на `head` немає → лишаємось, як і раніше (розморозка, що прибрала б теку, — не тут).
> Ціна — два запити на кожен заморожений плагін на drain (заморозки рідкісні).

**Розморозка живе в drain, а не в `onload`.** `onload` не робить нічого: drain на своєму
початку сам проходить `heldPluginUpdates` і переобчислює `requireApiVersion` — це
безкоштовно й офлайн. Причини саме такого розміщення:

- drain може взагалі не запускатися на старті (залежить від `syncStrategy`), і прив'язка
  розморозки до `onload` зробила б її залежною від налаштування, до якого вона не має
  стосунку;
- `onload` має бути швидким, а тут потрібна мережа; офлайн-користувач інакше застряг би в
  нескінченних повторах при кожному запуску;
- у drain мережа очікувана, транзакція природна, а релоад плагіна вбудовується в наявний
  конвеєр `maybeMarkPluginAffected` → `handlePluginsAffectedReload` — окремий шлях не
  потрібен.

Для кожного запису, де `requireApiVersion(entry.minAppVersion) === true`:

1. **відновити baseline** у снапшоті (§5.4);
2. **явно підтягнути зміни** з репо (нижче) і застосувати;
3. **лише тепер зняти запис** із `heldPluginUpdates`;
4. позначити плагін зачепленим → релоад наприкінці drain через шлях Фази 1 (з його
   перевіркою постумови).

#### Чому крок 2 не можна замінити на «наступний drain підхопить»

Правдоподібне спрощення: зняти запис і відновити baseline офлайн, а далі хай звичайний drain
усе зробить сам. **Не спрацює**, і причина конкретна — рушій **ніде не порівнює baseline із
віддаленим станом**. Він порівнює дві інші пари:

- **push:** диск проти baseline. Після відновлення baseline = дофрізова версія, на диску вона
  ж (ми нічого не писали) → збігаються → змін немає;
- **pull:** діапазон комітів `compare(lastSync…head)`. Коміт з оновленням лишився позаду
  `lastSync` ще тоді, коли ми його пропустили → у дельті його немає.

Жодна сторона нічого не побачить, і плагін залишиться на старій версії назавжди. Відновлений
baseline не «вмикає» оновлення — його єдина робота протилежна: **гарантувати, що нічого не
поїде на push**.

#### Чому крок 1 не зайвий, хоча крок 2 і так перезапише baseline

Здається, що після кроку 2 baseline і так свіжий, тож відновлювати нема сенсу. Але крок 2
покриває лише ті шляхи, які є в репо на `head`. Файл, що був на диску на момент заморозки й
за цей час **зник із репо**, кроком 2 не торкнеться — і без відновленого baseline виглядатиме
для Pass 1 як новий локальний файл, тобто поїде в репо й воскресне там. З відновленим
baseline той самий файл коректно обробиться як `removed` із результату `compare`.

#### Порядок робить збій безпечним за побудовою

Заморожений шлях несинхронізовний саме тому, що запис існує. Поки запис на місці, відновлені
baseline нікому не шкодять: push їх не побачить (шлях заморожений), а Pass 2 просто зітре їх
знову тим самим `store.remove` (§5.4) — і наступний drain повторить спробу з чистого аркуша.
Якщо ж зняти запис ДО того, як довантаження справді лягло на диск, і крок 2 впаде (мережа,
404, перерваний drain), ми залишимося з розмороженим шляхом, baseline від старої версії та
іншим вмістом на диску — і наступний drain відправить цей вміст у репо. Той самий даунгрейд,
лише в новій обгортці.

**Чому крок 2 не станеться сам собою:**

`pullIfNeeded` — **diff-орієнтований, не state-орієнтований** (`src/sync2/sync2-manager.ts:1172`):

```ts
cmp = await this.client.compare({ base: expectedHead, head: currentHead });
for (const f of cmp.files) { if (await this.detector.checkSyncable(f.filename)) … }
```

Кандидати — дельта між двома комітами; `checkSyncable` лише **відсіює** з неї. Наприкінці
успішного pull вказівник просувається (`sync2-manager.ts:1461`):

```ts
this.store.setLastSync(currentHead, headCommit.tree.sha);
```

Коміт, у якому плагін оновився, лишається **позаду нової бази**. Знімай фільтр чи ні — у
наступній дельті цього файлу немає. Аналогія з `git` тут ламається: `git status` порівнює
**стани** (робоча тека проти індексу), тому un-ignore спливає сам; наш pull застосовує
**різницю** між комітами.

> Збиває з пантелику `tree?recursive=1` у лозі drain'у: він викликається лише щоб
> просумувати розміри й вирішити, чи показувати прогрес-нотіс (`isHeavyPull`). Виявленням
> змін не займається. Повний обхід дерева живе в `bootstrapFromRemote` — шлях першої
> синхронізації та відновлення, не звичайного drain.

Тому: `compare(entry.frozenBeforeCommit … head)`, обмежене шляхами цього плагіна, і результат у
штатний шлях застосування. **Чому compare, а не «забрати файли з head»:** compare повідомляє
ще й ВИД зміни, тож випадки «плагін за час заморозки видалили з репо» і «оновився кілька
разів» обробляються коректно, а не як «поточний вміст».

**Фолбек.** За місяці заморозки база може стати недосяжною (force-push, GC) — `compare`
віддасть 404. Рушій уже вміє це ловити для глобальної бази (`sync2-manager.ts` ~1186); тут
фолбек — забрати шляхи з `head` як є.

Далі — штатний релоад плагіна через шлях Фази 1 (з його перевіркою постумови).

### 5.7 Локальні зміни файлів плагіна під час заморозки

Плагін можна оновити локально повз нас — через BRAT або Community Plugins. Окремої перевірки
диска для цього **не потрібно**: заморожений шлях несинхронізовний в обидва боки (§5.3), тож
будь-яка локальна зміна просто лишається локальною. Це не побічний ефект, а бажана
поведінка — інакше локально встановлена сумісна (тобто СТАРІША) версія поїхала б у репо й
відкотила оновлення на здорових пристроях.

Ручна установка з Community Plugins — **підтриманий вихід, а не обхідний маневр**: Obsidian
візьме `versions.json` плагіна і поставить найсвіжішу сумісну версію (той самий механізм, що
й наш `versions.json` + `version-bump.mjs`). Нашкодити вона не може.

Що з цього випливає:

- **Утримане оновлення від локальної зміни не застаріває.** Локально можна поставити лише
  сумісну (старішу) версію — та, що в репо, лишається найновішою і при розморозці
  правильною до застосування.
- **Розморозка перезапише локальну ручну установку** версією з репо. Це коректно (репо —
  джерело правди), але користувач може здивуватися. Фіксуємо як відому поведінку.
- **Локальне видалення плагіна під час заморозки не пошириться**, а при розморозці файли
  повернуться з репо — і це нікого не здивує. `uninstallPlugin` починається з
  `disablePluginAndSave` (перевірено в бандлі), тобто спершу прибирає запис із
  `community-plugins.json` і зберігає його, і лише потім видаляє теку. Тому повернуті файли
  лежать **вимкненими** й ні на що не впливають, доки користувач сам не увімкне плагін.
- ⚠️ **А от видалення НЕ замороженого (актуального) плагіна — зовсім інша річ:** шлях
  синхронізується штатно, детектор емітить `deleted`, і плагін зникає **на всіх пристроях**.
  Це нормальна семантика синхронізації, а не дефект, — але саме тут наслідок серйозний, на
  відміну від замороженого випадку вище.
- Плагіни, які НЕ заморожені, поводяться як завжди: локальне оновлення виявляється і
  пушиться. Нічого не змінюється.

### 5.8 Без UI — свідоме рішення власника

**Рішення (2026-08-02): жодних Notice і жодного списку в налаштуваннях.** Обґрунтування
власника: користувач комфортно працює з локальними плагінами, хай і старіших версій, і
вільно оновлює їх через BRAT/Community Plugins — просто наш механізм для цих плагінів
недоступний, і це нормальний стан, а не аварія.

Наслідок, який фіксуємо явно: **при відновленні порожнього vault-а на старому Obsidian
заморожений плагін не з'явиться взагалі** — базових файлів немає, папка не створюється, і
користувач не дізнається, що плагін мав бути. Лікується ручною установкою, коли він це
помітить.

✅ **ПІДТВЕРДЖЕНО 2026-09-30, і з сильнішим обґрунтуванням, ніж «прийнята ціна».**
Аргумент власника: при першому розгортанні з репо користувач **і так не бачить плагінів
працюючими** — вони приїжджають вимкненими, і кожен треба вмикати руками й свідомо
(запис у `community-plugins.json` не синхронізується). Саме в цей момент — проходячи
список і вмикаючи — користувач і помічає, що «чогось не вистачає», і ставить відсутній
плагін вручну. Або просто оновлює Obsidian, і плагін прилітає сам.

Тобто дірка «користувач не дізнається» вужча, ніж здавалося: вона існує лише для того,
хто НЕ переглядає список плагінів після розгортання vault-а — а такий користувач і
ввімкнених плагінів не отримав би. UI не додаємо.

Що все ж варто робити — **запис у лог** (це не UI): рядок при заморозці та при знятті, з
id плагіна, утримуваною версією і потрібним `minAppVersion`. Сьогоднішній розбір інциденту
цілком тримався на лозі; без сліду про заморозку майбутнє розслідування «чому на цьому
пристрої стара версія» починатиметься з нуля.

### 5.9 Заморозка на етапі bootstrap

`bootstrapFromRemote` (`src/sync2/sync2-manager.ts:1701`, виклик із `:1675` при
`lastSyncCommitSha === null`) — це і перше в житті завантаження в порожній vault, і
відновлення з remote. Він обходить повне дерево і пише напряму через `writeRemoteText` /
`adapter.writeBinary` (внутрішньо — `adoptionPullAndRecord`, `:1933`), тобто **повз
`pullIfNeeded` і повз гейт §5.2**.

Стосується лише випадку, коли синхронізація `<configDir>/` **увімкнена**: при вимкненому
`syncConfigDir` уся піддиректорія й так симетрично закрита (`isSyncable`), і плагінів у
bootstrap просто немає.

**Процедура.** Обхід дерева групується по папках плагінів. Для кожної папки **спершу**
читається `manifest.json` (він в алловлисті й буде завантажений однаково — питання лише в
порядку), і якщо `!requireApiVersion(minAppVersion)`:

- створюється запис у `heldPluginUpdates`;
- **уся папка плагіна не завантажується.** Порожню директорію теж не створювати: папка без
  `manifest.json` для Obsidian не існує, тож порожня тека нічого не дає, лише сміття.

Порядок тут значущий: рішення має передувати завантаженню `main.js` — саме він великий, і
саме заради нього все затіяно.

**Три відмінності від шляху drain'у** — їх легко проґавити, якщо реалізовувати «за аналогією»:

1. **`baselines: []` — зберігати нічого.** Уся проблема §5.4 (заморозка стирає baseline,
   тому їх треба врятувати) у bootstrap не виникає: baseline ще не існує. Порожній масив тут
   не недогляд, а правильне значення.
2. **`frozenBeforeCommit` немає.** База відсутня за визначенням — `lastSyncCommitSha === null`,
   тому й bootstrap. Записувати `null`; при розморозці `compare` неможливий, і працює
   **той самий фолбек, що вже описаний у §5.6** для недосяжної бази — забрати шляхи з `head`.
   Нового коду це не потребує.
3. **Манифест береться з дерева bootstrap'у**, а не через `safeFetchContents(path, headRef)`:
   повне дерево вже на руках, окремий запит зайвий.

**Чому не можна просто пропустити bootstrap**, хоча захищати в порожньому vault-і нічого:
bootstrap записав би несумісну версію **і її SHA в baseline**. Далі користувач, не побачивши
плагіна в списку, ставить сумісну старішу версію руками — диск розходиться з baseline,
детектор бачить локальну зміну і **пушить даунгрейд у репо**. Той самий механізм, що в §5.4,
лише зайшов з іншого боку.

**Що бачить користувач:** плагіна на цьому пристрої просто немає. Це рівно той наслідок, який
зафіксовано в §5.8 як прийнята ціна рішення «без UI».

#### 5.9.1 Наш ВЛАСНИЙ плагін у bootstrap — найгостріший випадок

> Нижче спершу розібрано, що станеться **БЕЗ** гейта — це обґрунтування, а не прогноз.
> Результат **З** гейтом — наприкінці підрозділу, і він тривіальний.

Порядок створення vault-а з репо «з нуля» жорстко фіксований, і з нього випливає неочевидне:

1. на пристрої створюється порожній vault;
2. ставиться BRAT, і з нього — наш плагін. **BRAT бере сумісну версію** через `versions.json`;
3. у налаштуваннях прописуються token / owner / repo / branch;
4. і **лише тепер** робиться перший sync.

Тобто на момент bootstrap наш плагін **уже встановлений, запущений і за визначенням
сумісний** — інакше кроку 3 просто не було б кому виконати. А в репо може лежати НОВІША,
несумісна з цим Obsidian версія.

⚠️ **`bootstrapFromRemote` спецобробки нашої папки НЕ має.** `isOwnPluginRecoverableFile`
викликається лише з `writeBinaryRemote` (`src/sync2/sync2-manager.ts:2248`) і `:2909`;
bootstrap пише напряму. Тож без гейта відбудеться таке:

1. BRAT поставив сумісну `v2` — працює;
2. перший sync → bootstrap перезаписує `<self>/main.js` версією `v3` з репо **простим
   записом** (повз marker-протокол, без релоаду) і кладе SHA `v3` у baseline;
3. одразу нічого не ламається — `v2` уже в пам'яті;
4. наступний старт Obsidian → `v3` не вантажиться → **синхронізація мертва**;
5. користувач перевстановлює з BRAT → на диску знову `v2`, але baseline каже `v3` →
   детектор бачить локальну зміну → наступний sync **пушить `v2` у репо**;
6. інші пристрої тягнуть це як звичайну віддалену зміну (локально в них нічого не
   правлено) → **відкат `v3` → `v2` на ВСІХ пристроях**.

⚠️ **Чому правило «більша версія виграє» тут НЕ рятує.** Резолвер §28 справді обирає
старшу версію (`semverSide`, `src/sync2/conflict-detection.ts:206-216`), і на це легко
покластися. Межа його застосування тепер записана в самому рушійному спеці —
[`SYNC2.md`](../SYNC2.md) §7.11, абзац *Precondition*. Але він вмикається **лише коли віддалена копія ЗМІНИЛАСЬ відносно нашої бази**:

- на боці pull — гілка «both modified» вимагає, щоб шлях був у `cmp.files`, тобто щоб репо
  його чіпало після `lastSync`;
- на боці reconcile — Branch 1 короткозамикає саме цей випадок: `baseMeta.sha ===
  theirsMeta.sha` → *«no remote change → batch pushes through unchanged»*
  (`src/sync2/sync2-manager.ts`, гілка SHA-first reconcile).

А тут репо `<self>/main.js` після bootstrap **не чіпало**: `lastSync` записаний саме на
тому коміті, що вже містить `v3`. Отже жоден із двох тригерів не спрацьовує, порівняння
версій не відбувається взагалі, і локальна `v2` проходить нагору без опору.

**Тобто це не «або-або», а детермінований відкат репозиторію.** Перевстановлення не просто
«не тримається» — воно активно шкодить, і тим сильніше, чим більше в користувача пристроїв.

🚫 **І лікувати це в рушії НЕ МОЖНА.** Спокуса очевидна: «нехай push не пускає зниження
версії плагіна». Так робити не можна, бо **свідомий downgrade — легітимна й потрібна дія**:
BRAT дозволяє поставити конкретну версію, і користувач, який відкотив плагін і хоче, щоб
відкат поїхав на решту пристроїв, має отримати саме це. Одностороння зміна — це намір
користувача за визначенням; рушій, який порівнює SHA й поширює її, поводиться **правильно**.

Провина цілком наша: ми ставимо користувача в становище, де він **змушений** перевстановити
плагін, а рушій — цілком слушно — читає це як намір. **Тому виправлення живе тут, у гейті
§5.9, і ніде більше: ситуація просто не має виникати.** Будь-яка спроба навчити рушій
відрізняти «поганий» відкат від «хорошого» зламає робочий сценарій BRAT.
Прийняття залишкового ризику з §4.4 стосувалося drain-сценарію на працюючому пристрої й на
цей випадок НЕ поширюється.

**А з гейтом усе стає тривіальним** — власне, заради цього абзацу й написано попередній:

1. BRAT поставив сумісну `v2` — працює;
2. перший sync → bootstrap читає манифест `<self>/` з дерева, бачить
   `!requireApiVersion(v3.minAppVersion)` → **папку не чіпає взагалі**, створює запис у
   `heldPluginUpdates`;
3. на диску лишається `v2`, baseline на неї не вказує (при bootstrap baseline узагалі
   порожній, §5.9) → пушити нема чого, перетирати нема чим;
4. запис висить, доки користувач не оновить Obsidian; тоді **найближчий drain** розморожує
   (§5.6), підтягує `v3` і перезавантажує плагін.

Ручне оновлення через BRAT / Community Plugins лишається доступним увесь цей час: заморозка
не заважає ставити, вона лише не пускає локальну версію в репо (§5.7).

⚠️ **Одна деталь реалізації, специфічна саме для `<self>/`:** на кроці 4 розморозки запис
файлів має йти **marker-протоколом** (`applySelfUpdateOwnFile` через `writeBinaryRemote`), а
не простим записом. Ми перезаписуємо код, що виконується; крах посеред запису без marker'а
лишить побитий `main.js`, який bootloader не зможе відновити — а це рівно той стан, з якого
нема автоматичного виходу.

**Саме на цій підставі й ухвалено рішення §7: Фаза 2 включає
`<configDir>/plugins/<self>/`**, і починати треба з bootstrap, а не з drain. Гейт — єдине
місце, де цю дірку можна закрити: рушій поводиться правильно, а «полагодити» його заборонено
(вище).

### 5.10 Межі — як несумісна версія все ж може опинитися на диску

Навіть коли обидві фази реалізовано, лишаються перелічувані шляхи. Список вичерпний
настільки, наскільки нам відомі шляхи запису — і саме тому він тут, а не в голові.

**Гейт не спрацював, бо не було на чому:**

1. **У зміні немає `manifest.json`** — читати `minAppVersion` нема звідки, морозити не
   станемо (§5.2). Спирається на припущення «нема манифесту → версія не мінялася». Це
   припущення, не гарантія: пряме редагування `main.js` у репо його порушує.
2. **Автор не підняв `minAppVersion`** (§5.1) — головний режим промаху. Ми читаємо ЗАЯВУ
   автора, а не факт.
2a. **Манифест у репо зіпсутий** — читати нема чого, тож морозити не станемо (§7.1.1). Це
   свідоме рішення, а не дірка: несумісні файли при цьому теж не запишуться, бо локальне
   перемагає, отже на диск вони не потраплять.

**Інші шляхи запису:**

3. **`bootstrapFromRemote`** — окремий шлях; закривається §5.9. Якщо його там НЕ
   реалізувати, це найширша з дірок: перше завантаження в порожній vault принесе всі
   несумісні плагіни разом із їхніми baseline.
4. **Наш власний плагін** (§4.4). Самооновлення підмінює файли ПРЯМО в drain і йде звичайним
   шляхом релоаду, тож §4.1/§4.2 його покривають — але лише пропуском релоаду: файли все одно
   на диску й спробують завантажитись при наступному старті. Сьогодні латентно (наш
   `minAppVersion` = 1.7.7).

**Поза нашим контролем:**

5. **Користувач або BRAT** ставить несумісну версію руками. Ми до цього не причетні; при
   активній заморозці вона принаймні не поїде в репо (§5.7).
6. **Файли, що вже лежать на диску до впровадження Фази 2** — ретроспективно не морозяться.
   Питання міграції: чи робити разовий прохід при першому запуску з новою версією плагіна.

**Інше, що Фаза 2 не робить:**

- падіння `onload()` з причин, не пов'язаних із версією (битий `data.json`, баг автора) —
  евристика мовчить, ловить тільки Фаза 1;
- нову версію офлайн не застосувати: вона лишається в репо, а не на диску — при розморозці
  потрібна мережа. Свідомий компроміс (§8.1).

### 5.11 ✅ ВИРІШЕНО 2026-09-30: пінг-понг керованих секцій між версіями НАШОГО плагіна

> **⚙️ ФОРМАТ ЗМІНЕНО 2026-10-24 (власник, польова знахідка): версія переїхала з рядка-маркера
> початку в ОКРЕМИЙ рядок під ним.**
>
> ```
> # ===== git-easy-sync invariants - DO NOT EDIT =====
> # ===== plugin version: 2.0.9-beta             =====
> ...
> # ===== git-easy-sync final - DO NOT EDIT =====
> # ===== plugin version: 2.0.9-beta        =====
> ```
>
> **Чому.** Три сховища на одному репо (A — новіша збірка, C — телефон зі старою): на C у зоні
> користувача дописано правило над маркером `final`, у репо тим часом A змінив версію в маркерах.
> Порядкове злиття (node-diff3) побачило дві зміни в СУСІДНІХ рядках — рядок користувача і
> рядок-маркер з версією — і створило `.gitignore.conflict-from-*`. Кожне підняття версії
> змінювало б маркери у всіх керованих `.gitignore`, тож будь-яка неспушена правка користувача
> поряд із маркером давала б конфліктну копію після кожного релізу. Порожні рядки не рятують
> (вони однакові, злиття вільно приписує «старий» порожній рядок будь-якому з них).
>
> **Як працює новий формат.** Рядок-маркер початку більше НЕ змінюється ніколи, тому він сам є
> незмінним розділювачем між зоною користувача і рядком з версією; рядок кінця версії не мав і не
> має. Перевірено на реальних файлах з телефона: усі випадки (правило впритул над маркером,
> з порожнім рядком і без, вгорі файлу, під кінцем `invariants`) зливаються чисто.
>
> **Правила:**
> - рядок версії вирівняний так, щоб його `=====` стояли під `=====` маркера початку; якщо версія
>   задовга — щонайменше один пробіл;
> - розпізнається ШАБЛОНОМ (будь-яка версія), тож рядок іншої версії ЗАМІНЮЄТЬСЯ, а не дублюється;
>   обидві секції мають по рядку версії, і рахуються вони разом (як спільний рядок-коментар);
> - **маркери початку й кінця — ТОТАЛЬНО КОНСТАНТНІ і розпізнаються лише за точним текстом**
>   (власник): версію в маркері початку не розпізнаємо взагалі; «чи є новіша версія» читає лише
>   рядок версії (і заголовок власного файлу теки плагіна);
> - старий dev-формат (версія в маркері початку, 2026-09-30…10-24; жодного публічного релізу)
>   нова збірка НЕ впізнає: такі рядки лишаються в зоні користувача як звичайний текст, а наші
>   правила під ними переїжджають у нові блоки (власник: допустимо; на тестових сховищах їх
>   можна стерти вручну);
> - заголовок власного файлу теки плагіна і рядок-глушник у чужих `.gitignore` — БЕЗ змін:
>   користувач їх не редагує, конфліктів злиття там немає.
>
> **Ціна.** Збірки зі старим форматом (лише dev-збірки; жоден публічний реліз маркерів з версією
> не мав — останній реліз `2.0.2-beta`, 2026-05-30) нового формату не розуміють. Тому всі тестові
> сховища переходять на збірки нового формату разом (власник, 2026-10-24), і вже потім — тестове
> підняття версії.

Усе вище — про чужі плагіни. Цей сценарій про нас самих, і тому опиняється тут: він теж
є наслідком розбіжності версій між пристроями, тільки ламає не завантаження плагіна, а
синхронізацію `.gitignore`.

**Статус: виведено з коду, НЕ спостережено.** Розмежування важливе — див. «Що вже
спостерігалось» нижче.

#### Тригер — точний і керований

Пінг-понг вмикається рівно тоді, коли **в релізі змінюється текст керованої секції**
(тіло між маркерами) і в парку лишається пристрій зі старою версією. Іншими словами:
**зміна seed-тексту — це ламка зміна для парку з різними версіями.** Не зміна формату,
не зміна маркерів — досить одного зайвого рядка в тілі.

#### Механізм

1. Маркери — константи (`INVARIANTS_BEGIN`/`FINAL_BEGIN` і пари до них), однакові в
   усіх версій **одного** плагіна.
2. `spliceSection` вирізає **всі пари ВЛАСНИХ маркерів** і вставляє власне тіло.
3. Запис пропускається лише за умови `fixed === content` (`gitignore-invariants.ts`,
   гілка «нічого не змінилось»). Для чужого тіла ця умова не виконується **ніколи**.

Далі — замкнений цикл:

```
пристрій A (v1): бачить тіло_B → fixed ≠ content → пише тіло_A → коміт → push
пристрій B (v2): бачить тіло_A → fixed ≠ content → пише тіло_B → коміт → push
                 ...і так на кожному синку кожного пристрою, без кінця
```

#### Чому це гірше, ніж здається

`.obsidian/` має **автоматичне** розв'язання без MANUAL_CONFLICT (§II.1 п.3.b
NEW-DRAIN). Користувачу ніхто нічого не скаже: він побачить нескінченну низку комітів
у `.gitignore` і не матиме способу дізнатися, звідки вони. Кореневий `.gitignore` —
теж член множини синхронізації (DOT-FILES), тож вектор не обмежений `<configDir>/`.

Локального запобіжника немає: «свіжість» (`invariantState`) запам'ятовує тіло, яке
писали **ми**, і чуже тіло вона тільки підтверджує як чуже — тобто причину перезапису,
а не привід утриматись.

#### Що вже спостерігалось (і чому НЕ пінг-понг)

Польовий лог 2026-09-23 показав сусідній випадок: у репо лежав `.obsidian/.gitignore`,
писаний **старим плагіном** (`github-easy-sync`), а локально працював новий
(`git-easy-sync`). Це збіглося за один раунд — бо маркери в них **різні**, отже кожен
лишає чужий блок недоторканим як користувацький текст, і обидва блоки просто
співіснують. Третій sync дав «nothing to commit».

Тобто перейменування плагіна випадково вберегло нас від власного дефекту. Дві версії
**одного** імені такого захисту не мають.

#### Уточнення після порядкової збірки (2026-09-26)

Механізм керованих секцій переписано на **порядкову збірку** (DOT-FILES §3.1.5).
Перевірено, чи це щось змінює тут: **не погіршує**, але розділяє сценарій на два
різновиди, і їх варто не плутати.

**Різновид A — маркери ОДНАКОВІ, тіла різні** (дві версії одного плагіна). Пара
маркерів знаходиться, нутрощі викидаються цілком, вписується власне тіло. Унікальне
правило чужої версії при цьому **знищується**, і так на кожному помаху. Це рівно те
чергування, що описане вище; блочна модель поводилась так само (`spliceSection` теж
замінювала нутрощі цілком), тож **регресу немає**.

**Різновид B — маркери РІЗНІ** (перейменування плагіна, зміна тексту маркера). Пара не
впізнається, нутрощі не чіпаються; правила, що текстово збігаються з нашими,
втягуються в наш блок, а решта — **разом із чужими маркерами** — лишається в
user-space. Тут ping-pong'у немає: кожна версія лишає чужі маркери в спокої, і стан
стабілізується за один раунд (запінено тестом «an OLD version's markers are NOT ours»).

⚠️ **Але B НАКОПИЧУЄ.** Чужі правила осідають у користувацькому просторі назавжди —
інертним текстом, якого користувач не писав і про походження якого не здогадається.
Сьогодні це закривається проханням у README почистити руками.

**Для рішення це нічого не змінює:** кандидат (1) — версійна позначка в секції, де
старша версія поступається новішій — лікує **обидва** різновиди одним рухом, бо старший
пристрій просто не торкається чужого тіла. Записано тут, щоб наступного разу це не
довелося виводити заново.

#### ✅ РІШЕННЯ ВЛАСНИКА (2026-09-30): кандидат 1 — версійна позначка, старший поступається

Розглядалося три кандидати; для повноти вони лишаються записаними, бо відхилення двох із
них — теж рішення:

1. ✅ **Версійна позначка + правило «старший поступається».** Ухвалено — розгорнуто нижче.
2. ❌ **Вивести керовані секції зі синхронізації** — як `<configDir>/plugins/.gitignore`
   (D6a), що ігнорує сам себе. Спільні правила тоді не їздять між пристроями, а вони
   мають їздити свідомо — це відкат рішення DOT-FILES, не фікс.
3. ❌ **Документаційне пом'якшення** — «тримайте версію плагіна однаковою на всіх
   пристроях». Потрібне було лише на час переходу, а перехід визнано неістотним
   (див. «Перехід зі збірок без розпізнавача» нижче). Не робимо.

##### Де живе позначка — у РЯДКУ-МАРКЕРІ, і чому це не суперечить «маркери заморожені»

Рішення власника (2026-09-30), і воно скасовує припущення, з якого починався цей розбір
(«позначка мусить бути в тілі, бо маркер чіпати не можна»). Маркер можна — якщо його
**перестати впізнавати літеральним порівнянням**:

```ts
// %s = "" (стара форма) | "v2.1.0 " (нова)
BEGIN_TEMPLATE = "# ===== git-easy-sync invariants %s- DO NOT EDIT ====="
END            = "# ===== end of git-easy-sync invariants ====="   // БЕЗ змін
```

🔒 **Замороженим назавжди стає РОЗПІЗНАВАЧ, а не рядок.** Регулярка, у якій частина
`v<semver>` необов'язкова, впізнає обидві форми: безверсійну (усе, що вже лежить на дисках
і в репо) і версійну. Звузити її пізніше не можна з рівно тієї ж причини, з якої не можна
було міняти рядок: версія, що перестала впізнавати чужу форму, дописує другу секцію й
лишає першу сміттям, здатним перекрити нову за last-match-wins.

**Версія — тільки в BEGIN.** END не чіпаємо, і це не економія:

- дві копії однієї величини вимагають правила «хто виграє, якщо вони розійшлися»
  (ручна правка, обірваний запис, злиття чужого хвоста) — правила, якого нема з чого
  вивести;
- пара шукається як «перший BEGIN, далі перший END після нього»
  (`gitignore-assemble.ts:135-138`). Якби END ніс версію, регулярка мусила б приймати в
  ньому БУДЬ-ЯКУ версію — інакше секція з новим BEGIN і старим END не спарувалася б і
  стала сиротою. Тобто версія в END або не додає нічого, або додає режим відмови;
- побічна вигода: END у старої і нової версії лишається байт-у-байт однаковим — він і
  є точкою зчеплення тоді, коли BEGIN розійшовся формою.

##### Правило

Для КОЖНОЇ керованої секції окремо (`invariants` і `final` мають власні пари маркерів):

```
версія у файлі > моя  → секцію не чіпати ВЗАГАЛІ (ні тіло, ні розташування)
версія у файлі ≤ моя  → переписати своєю канонічною (сьогоднішня поведінка)
версії у файлі немає  → це до-позначкова форма, тобто v0 → переписати своєю
```

«Немає версії → v0, ми виграємо» — не симетрія заради симетрії. Протилежний вибір («немає
версії → не чіпати») заморозив би до-позначкові тіла назавжди: вони ніколи не оновилися б
до канонічних.

Порівняння — semver з урахуванням `-beta` (`2.0.3-beta` < `2.0.3`). Одна чиста функція;
вона ж знадобиться §4.1 (мок `requireApiVersion`, §6.0) і перевідкритому semver-резолверу
(§5.12) — писати її треба один раз і один раз тестувати.

##### Чому цикл гасне

Пристрій зі старшою версією тіла чужого не торкається, тож писати у відповідь нема чого.
Молодший пристрій пише один раз — і на цьому все: старший його правку бачить, але мовчить.
Після оновлення обох секція приходить до канонічної форми новішої версії.

Важливо, що тіло лишається **чистою функцією позначки**: два пристрої з ОДНАКОВОЮ версією
фізично не можуть написати різні байти, тож випадок «рівні версії, різні тіла» означає не
розбіжність версій, а ручну правку — і переписування тут правильне й сходиться за один
прохід (обидва пишуть те саме).

##### Перехід зі збірок без розпізнавача — НЕ проблема (рішення власника, 2026-09-30)

Механіка описується в один абзац, і вона така: збірка без регулярки порівнює маркер
літерально, тому маркера з версією не впізнає, допише свою секцію поруч, а нова на
наступному проході впізнає обидві (безверсійна = v0), з'їсть їх і напише одну. Тобто
введення позначки саме по собі є ламкою зміною — рівно один раз, на межі переходу.

**Рішення власника: це не проблема, і планувати під неї нічого не треба.** Усі пристрої
парку оновлюються разом і один раз; «вже встановлених збірок» як чинника не існує.
Кандидат 3 (рядок у README) існував саме для цього вікна — і разом із ним відпадає.
Залишається тут одним абзацом лише тому, що без нього наступний читач виведе цю
механіку заново й вирішить, що її проґавили.

##### Ціна в комітах — один на реліз, не один на пристрій

Позначка рухається з версією плагіна, тож після релізу перший оновлений пристрій перепише
секцію і зробить один коміт у `.gitignore`. Решта пристроїв на ТІЙ САМІЙ версії порахують
байт-у-байт те саме, гілка «нічого не змінилось» спрацює, і вони не напишуть нічого.

##### ✅ РЕАЛІЗОВАНО 2026-09-30 (`6177574`, `54e67fd`)

`src/sync2/gitignore-markers.ts` (форма маркера + правило) і `src/sync2/semver.ts`
(одне порівняння на три майбутні споживачі). Три уточнення, що з'явилися лише при
реалізації й варті запису:

1. **`inPlace` в асемблері лишається ПОБАЙТОВИМ, тоді як purge шукає за патерном.** Ця
   асиметрія і є тим, що дозволяє чужій версійній позначці бути знайденою і **заміненою**,
   а не збереженою: послаби `inPlace` до патерна — і версія у файлі не зрушить ніколи.
   Припінено мутаційною пробою.
2. **Стороння позначка рахується як дублікат нашої.** Інакше зайвий BEGIN іншої версії
   зникав, але в звіті `removed` про це не було ні слова — та сама «тиха видалена
   строка», від якої існує §4.2. Теж знайдено пробою, теж припінено.
3. ✅ **`<configDir>/plugins/<self>/.gitignore` — ЗАКРИТО того ж дня** (`4a18898`,
   рішення власника). Спершу його лишили без позначки: файл є константою, яку плагін
   переписує цілком, тож «арбітражу немає». Це було **неправильно**, і власник назвав
   причину прямо: файл нічого про себе не каже, хоча вирішує, чи покине токен пристрій.
   Тепер він відкривається **шапкою власного файлу** — рядок про призначення плюс
   версія, — і та сама поступка діє й там.

   Чому це не лише косметика: файл **їздить** (блок `<configDir>` повертає
   `plugins/*/.gitignore` у синк), отже «наш беззастережно» захищало його від
   користувача й ні від чого більше. Змінився б колись цей константний текст — і дві
   версії переписували б його одна одній на кожному синку, у єдиному файлі, куди
   секційне правило не дістає. Форма шапки:

   ```
   # ===== git-easy-sync v2.1.0 - managed file, DO NOT EDIT =====
   ```

   Її розпізнавач заморожений на тих самих умовах (версія необов'язкова), тож файл без
   шапки читається як v0 і отримує шапку наступним проходом. `newerSectionVersion`
   перейменовано на `newerVersionIn`: одна функція відповідає на «чи цей файл новіший за
   мене» для обох форм позначки.

   ⛔ **СКАСОВАНО 2026-10-25 (власник, «бритва Оккама»):** версія в шапці й поступка для
   цього файлу «лише ускладнюють і так складну систему». Тепер `<self>/.gitignore` — дві
   константи (ON / OFF) **без версії й без поступки**, переписуються цілком будь-ким із
   нас; шапка лишилась, але без версії: `# ===== git-easy-sync - managed file, DO NOT
   EDIT =====`. OFF — шапка, коментар і `*` (без allowlist і без маркерів `final`).
   Ціна вузька: файл їздить лише тоді, коли на ОБОХ пристроях увімкнено «Sync configs»
   (при OFF рушій не пускає `<configDir>/` ні туди, ні назад), а поки константа та сама,
   обидві збірки пишуть ті самі байти. Переписування туди-сюди можливе, лише якщо константу
   колись змінять і два пристрої з увімкненим «Sync configs» працюватимуть на різних
   збірках; за рішенням власника константа незмінна. `newerVersionIn` знову читає лише
   версійні рядки секцій.

##### Решта наших файлів — питання власника (2026-09-30), і відповідь різна

Коли позначка з'явилась у трьох файлах, власник спитав про інші константні файли. Обидва
випадки перевірені вимірюванням, не міркуванням:

| файл | їздить? | позначка | чому |
|---|---|---|---|
| `<configDir>/plugins/.gitignore` | **ні** | не треба | перший рядок — анкорований `/.gitignore`, який ховає сам файл; припінено тестом «the file hides itself, and no rule from above can undo that» (звірено і зі справжнім git). Дві версії фізично не можуть у ньому зустрітися; позначка була б записом на диск щорелізу, який нікуди не поїде |
| **чужі** `plugins/*/.gitignore` | **так** | ✅ виправлено `de6f2c6` | розгорнуто нижче |

🔴 **Чужі файли були найгіршим випадком із усіх — і не пінг-понгом.** У файл стороннього
плагіна ми пишемо два рядки (коментар-підпис + `*`) і впізнавали їх **побайтово**. Заміряно
двома написаннями коментаря:

```
*.map

# OFF (git-easy-sync).
*

# OFF (git-easy-sync v2.2).
*

# OFF (git-easy-sync).
*
```

Воно не чергується — воно **накопичується**, по два рядки за прохід, у файлі, який нам не
належить. Друга половина дефекту: збірка, якій наказано **прибрати** глушник, чужої пари не
бачить, отже `*` лишається і далі ховає теку того плагіна на всіх пристроях.

**Лікується впізнаванням, а НЕ поступкою.** `applyForeignSilencer` тепер приймає окремо
рядок для запису і предикат для впізнавання; предикат приймає будь-яку версію нашого
коментаря, включно з безверсійною формою, що лежить на дисках сьогодні. Якщо впізнана пара
вже є і вона потрібна — файл повертається **недоторканим**, хоч би яка версія її написала:
переписати її на власне написання означало б війну переписувань у чужому файлі. Строгою
лишається **ФОРМА**: останній рядок `*`, наш коментар прямо над ним, після них нічого.

⛔ **Версію в коментарі ПРИБРАНО 2026-10-25 (власник):** пара існує лише при OFF, коли
`<configDir>` взагалі не йде на сервер, — рядок локальний, і версія в ньому — складність ні
для чого. Пишемо `# syncConfigDir is OFF on this device (git-easy-sync).`; впізнавання
лишається з будь-якою версією, тож пари, які старші збірки записали з версією, і далі
прибираються при ON.

##### Область і точки дотику в коді

- **Два файли, що їздять:** кореневий `.gitignore` і `<configDir>/.gitignore`. Обидві
  секції в кожному.
- **НЕ стосується** `<configDir>/plugins/.gitignore` — він per-device, сам себе ігнорує,
  маркерів не має (D6a).
- Впізнавання маркерів сьогодні **літеральне у шести місцях**: `gitignore-assemble.ts`
  — пошук пари (`:135-138`), orphan-repair (`:207-213`), дедуп повторених рядків
  (`:250-257`), `:110`, `:310`; плюс `gitignore-migrate.ts:298` (`indexOf(FINAL_BEGIN)`).
  Розпізнавач мусить бути ОДИН на всі шість, інакше ми отримаємо рівно той розкол, від
  якого тікаємо: частина коду бачить секцію, частина — ні.
- Тести, що пришпилюють літеральні константи (`gitignore-invariants.test.ts`,
  `gitignore-migration.test.ts`, інтеграційний `dot-files-80-root-gitignore.test.ts`),
  переводяться на розпізнавач. ⚠️ Тест «an OLD version's markers are NOT ours» міняє
  зміст на протилежний: тепер вони НАШІ, і це ціль, а не регрес — Різновид B (накопичення
  чужих правил у user-space) цим і закривається.

##### Тести

- 🔴 **RED-сходження:** два `enforce()` з РІЗНИМИ тілами по черзі над одним файлом —
  без фіксу не сходиться, з фіксом сходиться за один прохід;
- поступка: у файлі `v9.9.9`, у нас `v2.1.0` → байти не змінились **і** розташування
  секції не змінилось;
- відсутня версія → переписано своєю;
- рівні версії, тіло понівечене руками → переписано (і обидва пристрої пишуть те саме);
- безверсійний BEGIN + наш END і навпаки → пара знаходиться, сироти не лишається;
- окремо **кореневий** `.gitignore`, не лише `<configDir>/`.

##### ✅ Дві діри в поступці закрито (власник, 2026-12-03, «рівень 2»)

1. **Рахується лише НАШ рядок версії** — той, що стоїть одразу під нашим BEGIN, як і в
   злитті (`isOurVersionLine`). Рядок версії, вставлений будь-де в правила людини
   (скажімо, разом із правилами з іншого сховища), раніше «заморожував» увесь файл
   назавжди: блок більше ніколи не відновлювався (перевірено пробою). Тепер такий
   рядок не виграє; збирання прибирає його як копію нашого рядка і пише про це в лог.
2. **`.*` і `.*/` — постійні жителі ВЕРХНЬОГО блоку кореневого файла**, хоч би яка
   версія його записала. Поступаючись новішій збірці, старіша все одно довписує
   відсутнє з цих двох правил на початок верхнього блоку (під BEGIN і рядком версії,
   вище за будь-яке `!`-правило блоку), решту файла не чіпає, у лог — WARN
   `floor-restored`. Якщо верхнього блоку немає взагалі, це не макет новішої збірки,
   а пошкоджений файл: позначці не довіряємо, файл набуває вигляду цієї збірки
   (WARN `yield-refused`). **Обіцянка:** жодна збірка не прибирає ці два рядки зі
   свого верхнього блоку — інакше старіший пристрій довписував би їх на кожному
   проході (закріплено тестом).

Свідомо НЕ зроблено (власник): довіра новішій версії лише тоді, коли файл прийшов з
GitHub, і збереження блоків новішої версії в `.runtime/`. Після двох пунктів вище
лишаються тільки випадки, коли людина сама переписала рядок під «DO NOT EDIT», або
коли новішого пристрою вже немає. Тести: `tests/sync2/gitignore-invariants.test.ts`
(«the yield keeps `.*` and `.*/`…»), `tests/sync2/gitignore-markers.test.ts`.

### 5.12 ⚙️ РЕВІЗІЯ ПІД НОВИЙ ДВИГУН (2026-09-30) — читати ПЕРЕД §5.2, §5.6, §5.9

Фазу 2 писано влітку під `pullIfNeeded`/`bootstrapFromRemote`. Після SWITCH
(2026-08-31) цього коду немає. MASTER-PLAN §6.5 зафіксував п'ять місць і сказав
«ревізія при реалізації» — ось вона, звірена з кодом, а не з пам'яттю. **Де §5.2/§5.6/§5.9
розходяться з цією секцією, права ця.**

#### 5.12.1 Один гейт замість двох — бо bootstrap перестав бути окремою фазою

`bootstrapFromRemote` **видалено** (`sync2-manager.ts:25` називає це прямо: «cold start is
discovery»). Холодний старт — це звичайний drain: discovery з порожньою cold-мапою
природно віддає весь вміст репо (`fullTreeDiffAgainstColdBaseline`, `discovery.ts:196`,
§II.12), а `[commit]` при порожньому baseline позначає кожен локальний файл як `added`.

Отже **§5.2 і §5.9 зливаються в ОДИН гейт**, як MASTER-PLAN і передбачав. Окремої
bootstrap-процедури не пишемо; три «відмінності bootstrap-шляху» з §5.9 перестають бути
відмінностями:

| §5.9 казав | у новому двигуні |
|---|---|
| `baselines: []`, бо baseline ще немає | те саме значення виходить само: зберігаємо те, що є в cold-мапі, а на холодному старті там порожньо |
| `frozenBeforeCommit: null`, бо бази немає | поле **зникає цілком** (5.12.3) |
| манифест з дерева bootstrap'у, не окремим запитом | те саме: discovery вже принесла shа манифесту; тягнемо ОДИН блоб манифесту |

#### 5.12.2 Де саме стоїть гейт — і чому `main.js` не тягнеться

🔑 **Головне спостереження, якого не було влітку: у новому drain блоби тягнуться ЛІНИВО.**
`getBlobFromRepo` викликається на Vault-step (`drain.ts:1952`) і в merge-шляхах
(`:1240`, `:1559`, `:1731`) — тобто **після** `_diff3`, а не при discovery. Ціль §5.2
(«манифест прочитати, бандл не тягнути») виконується вже самою структурою: досить, щоб
рішення ухвалювалося до Vault-step.

Гейт складається з двох частин, і обидві потрібні:

1. **Рішення — пре-прохід над набором шляхів цього drain'у**, ПІСЛЯ discovery й ДО
   поfileового циклу. Шляхи виду `<configDir>/plugins/<id>/**` групуються по `<id>`
   у пам'яті (те саме «групування», яке §5.2 описувала як «порцію» — воно тепер наше,
   а не двигунове). Для кожної групи, де у вхідному наборі є `manifest.json`, тягнеться
   ОДИН блоб — манифест — і рішення ухвалюється за §5.1/§6.3.
2. **Дія — запис у `heldPluginUpdates` + предикат.** Далі нічого спеціального робити не
   треба: заморожений шлях стає несинхронізовним, і весь drain його просто не бачить.

**Предикат — одна вставка, і це перевірено заново (2026-09-30).** `isSyncable`
(`change-detector.ts:29`) — вільна функція з явними аргументами, але єдина лійка до неї
це `ChangeDetector.checkSyncable` (`:704`): через нього йдуть Pass 1 (`:412`, `:423`),
Pass 2 (`:575`), `findChangeForPath` (`:609`) і весь drain (`main.ts:1305` віддає
`isSyncable: (p) => detector.checkSyncable(p)` у `drain-deps`). Вставка живе в
`checkSyncable`, де `this` уже має все потрібне. Симетрія «невидимий в обидва боки»
(§5.3) зберігається без жодного плумбінгу.

⚠️ **Одне місце, якого §5.2 не могла передбачити: батч, застейджений ДО заморозки.**
Локальні зміни їдуть не з поточного скану, а з батчу в `sync_store`, і в ньому можуть
лежати шляхи папки плагіна, застейджені попереднім `[commit]`. Предикат їх не прибере —
батч уже сформовано.

✅ **РІШЕННЯ ВЛАСНИКА (2026-10-01): такі записи ПРОПУСКАЮТЬСЯ — у репо вони не їдуть.**
Батч при цьому мусить завершитися штатно (інакше він не закриється ніколи).

Це єдине місце в усьому плагіні, де ми свідомо **не пускаємо нагору зміну, яку зробив
користувач**, тому підстава записана явно: під заморозкою локально можна поставити лише
**сумісну, тобто СТАРІШУ** версію (§5.7), і якби вона поїхала в репо, вона відкотила б
оновлення на здорових пристроях. Наслідок, який користувач побачить, той самий, що вже
зафіксований у §5.7: **при розморозці його ручна установка буде перезаписана версією з
репо**. Прийнято як відома поведінка, а не як побічний ефект.

Закривати явним тестом, а не сподіванням — у старому двигуні цієї ситуації не існувало.

✅ **РІШЕННЯ ВЛАСНИКА (2026-12-04): теку, яку диск уже має байт у байт, НЕ морозимо.**
Заморозка тримає несумісну збірку ПОЗА диском; коли вона вже на диску, тримати нічого.
Знайшов це живий гейт на копії справжнього сховища: на диску й у репо лежав той самий
obsidian-linter 1.35.0 (потребує Obsidian 1.14.4), а пристрій мав старіший Obsidian.
Холодний старт (перший Sync або після Reset) не має бази, тож увесь вміст репо для нього
«вхідний», і гейт морозив теку: WARN про оновлення, якого не існує, жодних baseline,
тека німа в обидва боки. Тепер перед заморозкою гейт звіряє кожен вхідний файл теки з
диском (`folderAlreadyOnDisk`, `drain.ts`): усі збігаються — теки не чіпаємо, і файли далі
йдуть звичайним шляхом (рівність → baseline). **Лише точний sha**: порівняння в
канонічній формі могло б стягнути сам бандл, а саме цього гейт і уникає; один файл, що
різниться, — і тека морозиться, як раніше. Тести: `drain.test.ts` «a cold start keeps a
plugin whose files on disk already ARE the repo's» і запобіжник «a cold start with a
DIFFERENT build on disk is still held».

#### 5.12.3 Розморозка без `compare` — і `frozenBeforeCommit` зникає

§5.6 і §7.1.2 зробили `compare(frozenBeforeCommit…head)` несучою конструкцією. У новому
двигуні `compare` схований усередині гібридного discovery (§II.12) і **може не виконатись
узагалі** (tree-fallback). Тому:

🔴 **`frozenBeforeCommit` видаляється з форми запису (§5.5).** Разом із ним відпадають
тест 6.4.7 (регрес `expectedHead` vs `currentHead`) і 6.5.3 (фолбек на 404) — не тому,
що питання зникло, а тому, що зникла конструкція, яка його ставила.

**Нова розморозка** (та сама транзакція, той самий порядок, запис знімається ОСТАННІМ):

1. **відновити baseline** із запису (§5.4 лишається чинним — див. 5.12.4);
2. **прочитати піддерево папки плагіна на `head`** — `getRepoTree({sha: headTreeSha})`
   (`client.ts:919`, той самий транспорт, що §II.13.2 уже використовує для Шару 2),
   відфільтроване префіксом папки;
3. **порівняти піддерево з відновленими baseline** — і це дає ПОВНИЙ набір видів зміни
   без жодної бази комітів:
   - є на `head`, sha ≠ baseline → застосувати;
   - є на `head`, baseline немає → додати;
   - **є в baseline, немає на `head` → видалити локально** — рівно вимога §7.1.2, яку
     старий фолбек «забрати з head» виразити не міг, і яку легко було лишити дірявою;
4. зняти запис; 5. позначити плагін зачепленим → релоад шляхом Фази 1.

**Чому це строго краще за стару схему, а не просто «інакше»:** стан проти стану не має
бази, якої можна не досягти. Відпадає весь клас «за місяці заморозки база зникла
(force-push, GC)» разом із фолбеком, який довелося б писати й тестувати окремо. Аналогія
з `git status` (порівнює стани), яку §5.6 відкидала як хибну для старого pull, тут стає
буквально правильною — бо ми самі читаємо стан.

⚠️ **Пастка `truncated`** успадковується від §II.13.2 і мусить бути оброблена так само:
обірване дерево — це не «файлів немає», і трактувати його як видалення заборонено.

#### 5.12.4 Baseline: механізм той самий, аксесори інші

`snapshot-store.ts` не існує. Baseline живуть у cold-кошиках
(`file-baselines.ts`, METAFILE §2.2), а сам запис `heldPluginUpdates` — у hot-парі
(`hot-metadata.ts`; METAFILE §1.A свідомо лишив під нього місце). Форма снапшота
`{path, baselineSha, mtime, size}` не змінилася.

✅ **Причина §5.4 ЖИВА** — перевірено 2026-09-30, а не успадковано вірою: Pass 2
`change-detector.ts:546-559` досі робить `removals.push(path)` для шляхів, що стали
ігнорованими («gitignore is a two-way mute»), і флашить їх одним `removeMany`. Тобто
заморозка без збереження baseline і далі веде до даунгрейду. Тест 6.4.6 лишається
найважливішим у Фазі 2.

#### 5.12.5 Що ще їде цим самим кроком (у §9 цього не було)

> ⏭️ **ВИНЕСЕНО ЗА МЕЖІ ФАЗИ 2 (власник, 2026-10-01).** Два перші пункти нижче —
> semver-резолвер і зняття інтеримного mtime-шва — їдуть **окремим кроком ПІСЛЯ** Фази 2.
> Причина: вони не потрібні заморозці й нічого в ній не ламають, але міняють розв'язання
> колізій для `main.js`/`manifest.json`/`styles.css` **на всіх пристроях**. Заморозка має
> дістатися пристроїв без цього ризику; розприспані E3/E5 їдуть разом із резолвером.

- 🔧 **Перевідкрити semver-резолвер.** §5.9.1 посилається на `semverSide`
  (`conflict-detection.ts:206`) — **файл видалено при SWITCH**. Правило «старша версія
  плагіна виграє» треба реалізувати заново в plugin-гілці `_diff3`
  (`diff3.ts:228` повертає `{kind: "plugin-dispatch"}` — готова точка кріплення, стаб
  саме під це й проєктувався).
- 🔧 **Зняти інтеримний mtime-шов.** `drain.ts:1182` і `:1884` розв'язують plugin-core
  колізію через `pickNewestForObsidian` із логом «interim until PLUGIN-UPDATE-COMPAT».
  Замінюється правилами цієї фази.
- 🔧 **Розприспати E3/E5** (`tests/integration/.../E3-plugin-js-semver.test.ts`,
  `E5-plugin-styles-atomic.test.ts`) — вони чекають саме на це.
- 📌 **Порядок робіт.** MASTER-PLAN §6.5 ставив Фазу 2 ПІСЛЯ Фази 6. **Заміщено
  рішенням власника 2026-09-30:** Фаза 2 йде раніше. Причина прагматична: Фаза 6 —
  матриця краху наскрізь, і вона тільки виграє від того, що плагінні правила вже на
  місці, а не будуть переписані після неї.

---

## 6. Тестування — що писати ДО коду

Тест-перший (CLAUDE.md §4). Порядок тестів дзеркалить §9: спершу те, що робимо безумовно.
Кожен пункт нижче має бути **червоним до реалізації** — якщо тест зелений на порожньому
місці, він перевіряє не те.

### 6.0 Передумови в інфраструктурі (без них нічого не напишеться)

`mock-obsidian.ts` (аліас `obsidian` у `vitest.config.ts:35`) сьогодні **не експортує**
нічого з потрібного. Перед першим тестом додати:

- **`apiVersion: string` + `requireApiVersion(v): boolean`** і сетер
  `setMockApiVersion("1.12.7")`. Реалізація `requireApiVersion` у моці має бути справжнім
  semver-порівнянням, а не заглушкою — інакше тест 6.2.4 (пастка `1.13.4` проти `1.13.0`)
  нічого не ловить.
- **`Platform.isDesktopApp`** із сетером. Наявний `setMockPlatform("mobile")` керує лише
  поведінкою `adapter.rename` (`mock-obsidian.ts:262`) і для `isDesktopOnly` не годиться.
- **Керований `app.plugins`-дубль** — фейковий `ObsidianPluginManager` (`src/main.ts:121`) із
  налаштовуваними `enabledPlugins`, `plugins`, і `disablePlugin`/`enablePlugin`, що
  записують виклики й повертають задане значення. Це ядро всіх тестів Фази 1.

⚠️ **Мок `requireApiVersion` — це справжня semver-логіка, яку пишемо ми самі.** Тому 6.2.4
перевіряє не лише гейт, а й мок. Це прийнятно (у продакшені викликається реалізація
Obsidian), але мок мусить мати **власний тест із двох рядків** — `1.13.4` проти `1.13.0` і
`1.12.9` проти `1.13.0`, — щоб зламаний мок падав голосно, а не зеленив таблиці над собою.

`recordedNotices` + `clearRecordedNotices` уже є (`mock-obsidian.ts:325`) — ними перевіряємо
§4.3. Приватні методи `GitHubSyncPlugin` тестуються без `onload` за зразком
`tests/main-pre-sync-gate.test.ts` (`Object.create(prototype)` + `vi.hoisted`).

### 6.1 Фаза 1 — постумова й чесний звіт (§4.2, §4.3)

Робиться першим: не залежить від Фази 2 і ловить відмову з будь-якої причини.

| # | сценарій | очікування |
|---|---|---|
| 6.1.1 | `enablePlugin → true`, `plugins[id]` присутній | успіх; у лозі «done»; без `error` |
| 6.1.2 | `enablePlugin → false`, `plugins[id]` **присутній** (падіння в `onload`) | **відмова**; «done» НЕ записано |
| 6.1.3 | `enablePlugin → false`, `plugins[id]` відсутній (падіння на обчисленні модуля — випадок Templater) | **відмова** |
| 6.1.4 | `enablePlugin → undefined` (гіпотетичний майбутній Obsidian), `plugins[id]` відсутній | **відмова** — саме заради цього кон'юнкція, а не один булеан |
| 6.1.5 | будь-яка відмова | у `recordedNotices` є дієве повідомлення про перезапуск Obsidian; НЕМАЄ «Plugin updated» |
| 6.1.6 | кілька плагінів, один падає | решта перезавантажена; звіт роздільний, а не «N plugins updated» |

⚠️ **6.1.4 — це антирегрес на `enabledPlugins.has(id)`.** Якщо хтось «спростить» перевірку до
множини, 6.1.2–6.1.4 мусять почервоніти: голі `disablePlugin`/`enablePlugin` її не чіпають
(§2.5), тож вона завжди `true`.

### 6.2 Фаза 1 — гейт перед релоадом (§4.1)

Головне твердження всієї фази — **`disablePlugin` не викликано жодного разу**. Саме виклик
`disablePlugin`, а не щось інше, і є шкодою.

| # | сценарій | очікування |
|---|---|---|
| 6.2.1 | манифест на диску `minAppVersion: 1.13.0`, `apiVersion 1.12.7` | `disablePlugin` НЕ викликано; запис у лозі |
| 6.2.2 | манифест `1.12.2`, `apiVersion 1.12.7` | релоад відбувся штатно |
| 6.2.3 | `app.plugins.manifests[id]` каже `1.7.7`, а на **диску** `1.13.0` | пропуск — доводить, що читаємо диск, а не кеш |
| 6.2.4 | манифест `1.13.4`, `apiVersion 1.13.0` | пропуск. **Антирегрес на відкинуте порівняння по `major.minor`** — воно згорнуло б обидва в «1.13» і пропустило релоад далі |
| 6.2.5 | `manifest.json` відсутній / битий JSON | пропуск (fail-safe напрям) + запис у лозі |
| 6.2.6 | манифест без поля `minAppVersion` | релоад відбувся (поле необов'язкове де-факто) |
| 6.2.7 | `isDesktopOnly: true`, `Platform.isDesktopApp === false`, плагін **у `enabledPlugins`** | пропуск — випадок «автор додав прапорець новою версією» (§5.1) |
| 6.2.8 | `isDesktopOnly: true`, десктоп | релоад відбувся |

### 6.3 Фаза 2 — рішення про заморозку (чиста функція)

Виділити предикат в окрему чисту функцію — тоді таблиця вище тестується без рушія взагалі,
а нижче лишається тільки інтеграція з drain.

| # | вхід | очікування |
|---|---|---|
| 6.3.1 | вхідний манифест несумісний | `freeze` |
| 6.3.2 | сумісний | `pass` |
| 6.3.3 | у порції немає `manifest.json` | `pass` (версія не мінялася, §5.2) |
| 6.3.4 | битий / нечитний манифест | за рішенням із §7 — таблиця тестів не місце для вибору поведінки |

### 6.4 Фаза 2 — drain

Рівень `Sync2Manager` із мокнутим клієнтом і реальним `Vault`-моком.

**Спершу — один дешевий тест на рівні предиката (§5.3).** Усе нижче спирається на те, що
`isSyncable` для замороженого шляху повертає `false` **в обидва боки**. Перевірити це прямо,
а не лише через наслідки: якщо хтось згодом реалізує заморозку як фільтр тільки на боці pull
(рівно та помилка, яку виправляли на початку розбору), 6.4.2 спіймає її опосередковано через
`findChanges`, а цей тест — одразу й однозначно.

| # | сценарій | очікування |
|---|---|---|
| 6.4.1 | несумісне оновлення в drain | 🎯 **`getBlob` викликано для `manifest.json` і НЕ викликано для `main.js`/`styles.css`.** Побайтова незмінність файлів — слабший наслідок: вона зелена й тоді, коли бандл завантажили і викинули. Захищаємо саме те, що великий файл не тягнеться взагалі (§5.2, порядок «манифест першим»). Плюс: запис створено, `baselines` містить усі 4 шляхи |
| 6.4.2 | заморожений плагін, локальна правка `main.js` | `findChanges` для цих шляхів порожній (push не бачить) |
| 6.4.3 | заморожений плагін, у репо ще одне оновлення | нічого не записано (pull не бачить) |
| 6.4.4 | `main.js` у батчі 1, `manifest.json` у батчі 2 | до рішення **нічого не записано**; §5.2 — рішення на згрупованій порції |
| 6.4.5 | `data.json` у порції | заморожений разом із рештою папки (§5.2) |
| 6.4.6 | 🔴 **регрес §5.4** | заморозити → прогнати drain (Pass 2 стирає baseline) → розморозити → **вихідної зміни на push НЕМАЄ**. Без збереження baseline у записі цей тест червоний, і саме він захищає від даунгрейду |
| 6.4.7 | 🔴 ~~регрес `frozenBeforeCommit`~~ | **ЗНЯТО (§5.12.3)** — поля більше немає; розморозка порівнює стан зі станом і бази не має. Замість нього: **запис НЕ містить жодного посилання на коміт** — щоб ніхто не відновив дельта-схему тихцем |

### 6.5 Фаза 2 — розморозка

| # | сценарій | очікування                                                                                                                                                            |
|---|---|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| 6.5.1 | 🔴 **регрес §5.6** | заморозити → `lastSync` просунувся за коміт оновлення → розморозити → **оновлення таки приїхало**. Реалізація «понадіємось на наступний `compare`» цей тест провалить |
| 6.5.2 | 🔴 **транзакційність §5.6** | крок 2 падає (мережа/404) → запис НЕ знято, шлях лишився замороженим, вихідної зміни немає; наступний **drain** повторює і завершує успішно                           |
| 6.5.3 | ~~`compare` віддає 404 (база зникла)~~ | **ЗАМІНЕНО (§5.12.3):** дерево на `head` прийшло з `truncated: true` → розморозка **не застосовує нічого** і НЕ читає відсутні шляхи як видалення; запис лишається, наступний drain пробує знову |
| 6.5.4 | під час заморозки плагін у репо оновився ще раз | приїхала остання версія, не проміжна                                                                                                                                  |
| 6.5.5 | під час заморозки плагін у репо видалено | доки заморожений — локально **живий і працює**; при розморозці видалений, і не раніше (§7.1.2) |
| 6.5.5a | те саме, але `compare` віддав 404 → фолбек | шляхів немає на `head` → локально видалено (фолбек мусить виражати видалення, §5.6) |
| 6.5.6 | ручна установка сумісної версії під час заморозки (§5.7) | у репо нічого не поїхало; після розморозки її перезаписала версія з репо                                                                                              |
| 6.5.7 | розморозка НЕ прив'язана до `onload` | вимкнути startup-sync у налаштуваннях → перезапустити → **нічого не сталося**; ручний sync → розморозка відпрацювала (§5.6)                                           |
| 6.5.8 | файл був на диску на момент заморозки, за час заморозки зник із репо | після розморозки він видалений локально, а НЕ запушений назад (обґрунтування кроку 1, §5.6)                                                                           |

### 6.6 Фаза 2 — bootstrap (§5.9)

| # | сценарій | очікування |
|---|---|---|
| 6.6.1 | порожній vault (холодний старт = звичайний drain, §5.12.1), старий `apiVersion`, `syncConfigDir` увімкнено | папка несумісного плагіна **не створена взагалі** (навіть порожньої теки); запис є; `baselines: []` — бо cold-мапа порожня, а не бо це окрема гілка |
| 6.6.2 | те саме, `syncConfigDir` вимкнено | заморозки немає — уся `<configDir>/` і так закрита; запис не створюється |
| 6.6.3 | bootstrap → оновлення Obsidian → розморозка | довантаження через фолбек «з `head`», бо бази немає |
| 6.6.4b | **свідомий downgrade лишається робочим** | користувач навмисно ставить старішу версію плагіна (сценарій BRAT), заморозки немає → зміна пушиться й доходить до інших пристроїв. Антирегрес: ніхто не «полагодив» рушій забороною зниження версій (§5.9.1) |
| 6.6.4a | 🔴 **§5.9.1 без гейта — задокументувати наявну дірку** | baseline вказує на `v3`, на диску `v2` (як після перевстановлення з BRAT), репо `<self>/main.js` не чіпало → drain **пушить `v2`**, а НЕ обирає старшу версію. Пришпилює, що §28 тут не вмикається (reconcile Branch 1) |
| 6.6.4 | 🔴 **§5.9.1, наш власний плагін** | на диску сумісна `v2` (як від BRAT), у репо несумісна `v3` → 🎯 `getBlob` для `<self>/main.js` **не викликано**; файл побайтово незмінений; запис створено; наступний drain **нічого не пушить**. Саме тут завантаження-і-викидання коштує найдорожче — свіжа установка на мобільному |
| 6.6.5 | розморозка `<self>/` | запис іде **marker-протоколом** — у процесі існують `sync-tmp` + marker, потім підміна; НЕ простий `writeBinary` (§5.9.1) |

### 6.7 Симетрія між пристроями

| # | сценарій | очікування |
|---|---|---|
| 6.7.1 | заморожено на пристрої A | у репо нічого не змінилося; пристрій B зі свіжим Obsidian отримує оновлення штатно |

### 6.8 Чого автотести НЕ покривають

- **Поведінку самого Obsidian** (§2). Наші тести перевіряють НАШУ реакцію на мокнутий
  плагін-менеджер; вони не можуть довести, що `enablePlugin` справді повертає `false`. Ці
  факти перевіряються грепом по бандлу (процедура — початок §2) і мусять переперевірятися
  при мажорних оновленнях Obsidian. Страхувальна сітка на випадок зміни — кон'юнкція 6.1.4.
- **Реальне падіння плагіна.** Один ручний прогін на пристрої з фікстурою — плагіном, чий
  `main.js` падає на обчисленні модуля:

  ```js
  class Boom extends undefined {}        // або: throw new Error("boom")
  ```

  Відтворює точний режим відмови Templater 2.24.3 і **не залежить від версії Obsidian**, тож
  знижувати застосунок не треба. ⚠️ Спроба відтворити інцидент підняттям `minAppVersion` не
  спрацює на жодній версії (§2.1) — перевірено на живому Obsidian.
- **Інтеграційний рівень.** Сценарії Фази 2 вимагають керованого `apiVersion`, якого на
  реальному Obsidian не підмінити. Тому Фаза 2 лишається на unit/manager-рівні; в
  `tests/integration/` іде щонайбільше перевірка, що звичайне (сумісне) оновлення плагіна
  проходить наскрізь без регресій.

Якщо колись знадобиться справжній старий Obsidian: asar-и лежать у релізах
`obsidianmd/obsidian-releases`; застосунок вантажить **найновіший** `obsidian-*.asar` з
`~/Library/Application Support/obsidian/`, тож для відкату треба покласти туди старий,
**прибрати новіший** і вимкнути автооновлення. Тільки на тестовому vault-і.

---

## 7. Рішення власника

### 7.1 Ухвалено (2026-08-02)

| # | питання | рішення |
|---|---|---|
| 1 | Чи робити Фазу 2 взагалі | **РОБИТИ.** |
| 2 | Чи морозить Фаза 2 нашу власну папку | **ТАК** — `<configDir>/plugins/<self>/` нарівні з чужими (§4.4, §5.9.1). Починати з bootstrap |
| 3 | Чи морозити desktop-only плагіни на мобільному | **НІ** (§5.1) |
| 4 | Форма UI для утриманих оновлень | **UI немає, тільки лог** (§5.8) |
| 5 | Битий / нечитний вхідний манифест | **Локальне перемагає, заморозки НЕ створюємо** — розгорнуто в 7.1.1 |
| 6 | Плагін видалено в репо, поки був заморожений | **Видалення застосовується при розморозці — і не раніше** — розгорнуто в 7.1.2 |

#### 7.1.1 Битий вхідний манифест — локальне перемагає, без заморозки

`minAppVersion` прочитати неможливо, отже рішення про сумісність ухвалити нема на чому.
Обидва підвипадки розв'язуються однаково:

- **локальний манифест теж змінено** (конфлікт) → перемагає локальне;
- **локально нічого не чіпали** (не конфлікт) → теж перемагає локальне.

**Заморозку НЕ створюємо.** Це свідома відмова від симетрії з §4.1: там fail-safe напрям —
«не чіпати працююче», і тут він теж дотриманий (локальне лишається), але **без** запису в
`heldPluginUpdates`, бо заморожувати за фактом зіпсутого файлу в репо означало б стан, з
якого немає автоматичного виходу.

«Локальне перемагає» вживається у наявному значенні §28 (`side: "ours"`): файли **не
записуються**, `recordSync` **не викликається**. Наслідки, обидва прийнятні:

- якщо локальні файли відрізняються від baseline — наступний push підніме локальну версію
  в репо, тобто **зіпсутий манифест там полагодиться сам** із справного пристрою;
- якщо локальні файли збігаються з baseline — не станеться нічого, і оновлення буде
  пропущене остаточно (вказівник просунеться). Це прийнятно: зіпсутий манифест у репо —
  зламаний стан, який хтось однаково мусить полагодити, а полагодження буде **новим
  комітом**, тобто новою дельтою, яку ми підхопимо штатно.

#### 7.1.2 Видалення в репо під час заморозки

Заморожений шлях відфільтрований із кожного `compare`, тож про видалення ми не дізнаємось,
доки заморозка тримається. Рішення: **застосувати видалення при розморозці — і не раніше.**
Тобто заморожений плагін продовжує працювати локально навіть після того, як його прибрали з
репо; зникне він тоді ж, коли Obsidian доросте.

Реалізаційний наслідок — це **закріплює `compare` як основний шлях розморозки** (§5.6, крок
2): саме він повідомляє про видалення (`removed`). Фолбек «забрати з `head`» видалення
виразити не може безпосередньо, тому в ньому це має бути явним правилом: **шляху немає на
`head` → видалити локально**.

### 7.2 Відкладено (перевірити пізніше, поза областю цього документа)

⚠️ **НЕПЕРЕВІРЕНЕ, помічене при розборі §4.1.** Шлях прямого застосування (локальний файл не
змінений) резолвера §28 не питає взагалі. Тобто в теорії можлива розбіжність бандла:
`manifest.json` локально не чіпали — його перезаписує віддалена версія; `main.js` локально
змінений — §28 обирає «ours». На диску опиняється новий манифест зі старим бандлом.
`pullBundleSnapshots` захищає **вхідні дані резолвера** від такого перекосу, але чи захищає
воно сам **результат** — не перевірялося. Якщо це реальна дірка, вона існує вже сьогодні,
незалежно від Фаз 1 і 2, і має розбиратися окремо.

---

## 8. Розглянуто й відхилено

### 8.1 `.sync-new` — карантинні файли поруч із живими

Утримувати нову версію на диску у файлах `main.js.sync-new` тощо (окремий суфікс, щоб
bootloader і `AtomicWriteRecovery` їх не застосували); порівняння для цього шляху
перенаправляти на карантинний файл в обидва боки.

Механіка коректна, і `atomicWriteFile` з нею працює без змін (`main.js.sync-new`
стажується через `main.js.sync-new.sync-tmp`, що підпадає під наявний `*.sync-tmp*`).
Дає одну перевагу над §5: застосування **офлайн**.

**Чому не зараз — асиметрія зворотності.** `heldPluginUpdates` → `.sync-new` це чисте
розширення: запис уже називає, який плагін утримано, додати збережений вміст пізніше —
надбудова над наявним. Зворотний перехід так не працює: файлова конвенція, її семантика
відновлення й погрупований по плагіну apply доведеться нести завжди. Складність, узята
наперед, повертається щодня; складність, яку дешево додати потім, — це не інвестиція,
а «потім».

Аргумент «правила завантаження можуть стати жорсткішими» цей вибір **не розрізняє**: обидва
варіанти читають те саме поле і морозять ті самі оновлення (§5.1).

### 8.2 Рядок у `.gitignore` замість запису в метафайлі

`.obsidian/.gitignore` **синхронізується** (є у віддаленому дереві). Рядок, доданий на
одному пристрої, заморозив би плагін і на здоровому. Відкидається.

### 8.3 Не просувати `lastSyncCommitSha`, поки щось заморожене

Прецедент у коді є — `anyOverlapDeferred` (`src/sync2/sync2-manager.ts:1213`, `:1357`)
навмисне лишає `lastSync` на місці, щоб наступний прохід зайшов у reconcile. Але він
розрахований на короткий конфлікт «до наступного push». Заморозка триває місяцями: база
лишиться древньою, кожен синк перезавантажуватиме й перевідкидатиме ту саму дельту, reconcile
вмикатиметься постійно.

### 8.4 Відкат на `.sync-bak` після невдалого релоаду

Виявити відмову і повернути старі файли з бекапу атомарного запису. Мертве двічі: відновлені
старі файли розійдуться з baseline і поїдуть у репо як даунгрейд (§5.4, той самий механізм),
а шкода й так обмежена одним перезапуском — відкат купив би години.

### 8.5 Відновлення втраченого стану увімкненості

Знято: ми його не втрачаємо (§2.5).

---

## 9. Порядок робіт

Тест-перший (§6). Кожен крок — окремий коміт із зеленими тестами; наступний не починається,
доки попередній не зелений.

> ⚙️ **ПЕРЕПИСАНО 2026-09-30 під новий двигун.** Кроки 0-3 (Фаза 1) не змінились —
> вони від двигуна не залежать. Кроки 4-9 (Фаза 2) перебудовано за §5.12, і перед ними
> з'явився Крок −1: §5.11 не залежить ні від Фази 1, ні від Фази 2, а захищає від
> сценарію, який може спрацювати на будь-якому релізі.

### Крок −1 — §5.11: версійна позначка й правило поступки

Незалежний від обох фаз. Розпізнавач-регулярка замість літерального порівняння в усіх
шести місцях (§5.11, «Область і точки дотику»), версія в BEGIN, правило «старший
поступається», semver-порівняння з `-beta`.

**Тести:** RED-сходження двох `enforce()` з різними тілами + таблиця §5.11.
**Готово, коли** RED-тест червоний до фіксу і зелений після, і окремо перевірено
кореневий `.gitignore`.

> ✅ **ФАЗА 1 ЗАКРИТА, ВКЛЮЧНО З РУЧНИМ ПРОГОНОМ (2026-09-30, десктоп, Obsidian 1.13.4).**
> Фікстура §6.8 — `tests/fixtures/reload-probe/`. Лог обох прогонів:
>
> ```
> 22:35:28  INFO   BRAT-style reload skipped   reason="needs Obsidian 99.0.0, this is 1.13.4"
> 22:38:59  ERROR  BRAT-style reload FAILED    reason="enablePlugin returned false"
> 22:40:08  INFO   BRAT-style reload done      (після повернення робочого main.js)
> ```
>
> Що з цього доведено, а не припущено:
> - **§2.3 підтверджено на живому Obsidian**: `enablePlugin` справді повертає `false`, а не
>   кидає. Досі це трималося лише на грепі по бандлу;
> - гейт і звіт **не зламали щасливий шлях** — третій рядок, якого план не вимагав, і
>   саме той регрес, який легко проґавити, перевіряючи лише відмови;
> - у вікні прогонів жодної іншої помилки чи попередження.
>
> ⚠️ **Межа: усе це ДЕСКТОП.** Гілка `isDesktopOnly` (6.2.7) на живому мобільному не
> прогонялась — вона тримається на юніт-тесті плюс грепі по бандлу (§2.1).
>
> ✅ **КРОКИ 0–3 РЕАЛІЗОВАНО 2026-09-30** (`376a21b`, `89fc139`, `6913b52`). Фаза 1
> закрита. Що з'ясувалося при реалізації й чого не було в плані:
>
> - **`reloadPlugin` прибрано, а не задепрекейчено** (§2.4 і так це приписував): шлях
>   через нього повертає `void`, тобто був структурно несумісний із вимогою §4.2 —
>   судити про результат там нема по чому;
> - **релоади стали послідовними, а НАШ id — останнім.** Самооновлення зносить
>   екземпляр посеред циклу, тож при старих окремих таймерах усе, що йшло після нас,
>   змагалося з власним тирдауном — і програвало мовчки;
> - **тести 6.1.x довелося дати манифест**, бо після Кроку 2 гейт читає його для КОЖНОГО
>   плагіна, і фікстура без манифесту чесно пропускає релоад. Це не підгонка тестів під
>   код: рівно так поводиться продакшн, і §4.1 це приписує (нема чого читати → не чіпаємо).

### Крок 0 — передумови в моках (§6.0)

`apiVersion` / `requireApiVersion` (справжнє semver-порівняння + власний тест на нього),
`Platform.isDesktopApp`, керований дубль `app.plugins`. Без них не пишеться **жоден** тест
Фази 1, тож це буквально перший коміт.

**Готово, коли:** мок має власний тест (`1.13.4` vs `1.13.0`, `1.12.9` vs `1.13.0`).

### Крок 1 — §4.2 + §4.3: чесний звіт про релоад

Єдина частина, цінна **безумовно**: ловить відмову з будь-якої причини, не залежить від
Фази 2, і саме її відсутність перетворила інцидент §1 на тихий. Тому — першою.

`reloadPluginById` перестає викидати результат; відмова = `(результат === false) || !pm.plugins?.[id]`.
Notice «N plugins updated» більше не показується до того, як результат відомий.

**Тести:** 6.1.1–6.1.6. **Готово, коли** 6.1.4 червоний проти `enabledPlugins.has(id)`.

### Крок 2 — §4.1: гейт перед релоадом

**Будуємо, попри те що Фаза 2 зробить його майже мертвим** (врізка в §4.1). Причина
прагматична: Фаза 2 — це підсистема на тижні, а цей гейт — ~20 рядків, і він прикриває весь
період її розробки. Після Фази 2 лишається другою лінією для змін без `manifest.json`.

**Тести:** 6.2.1–6.2.8. **Готово, коли** 6.2.4 червоний проти порівняння по `major.minor`.

### Крок 3 — правило §4.4 у чеклист релізу

Один рядок, поки латентно: перед підняттям нашого `minAppVersion` перевірити, що заморозка
покриває `<self>/` (після кроку 6) або що гейт кроку 2 на місці.

---

> **Далі — Фаза 2. Рішення ухвалене (§7.1, п.1): РОБИМО.**

> ✅ **ФАЗА 2 ЗАКРИТА, ВКЛЮЧНО З ПРОГОНОМ НА ПРИСТРОЇ (2026-10-02, десктоп, Obsidian
> 1.13.4).** Прогони 3–5 фікстури `tests/fixtures/reload-probe/`. Що довів лог, а не
> висновок:
>
> **Заморозка (13:03:48).** Мережевий слід за один drain:
> `GET compare` → `GET blob 25c91ff (0.8 KB)` → `plugin update HELD`. Звірено
> `git hash-object`: `25c91ff` — це **manifest**, а блоб бандла (`841b70c`) у лозі
> **не з'являється взагалі**. Головне твердження §5.2 — «манифест прочитано, бандл не
> завантажено» — виміряне, а не виведене. На диску лишилась версія A; у записі обидва
> baseline із `{sha, mtime, size}`.
>
> ⚠️ **Передбачення §4.1 справдилось:** рядка `BRAT-style reload skipped` у цьому
> прогоні **немає**. Файли не лягли → плагін не зачеплено → релоад не планувався. Днем
> раніше, на збірці без Фази 2, той самий сценарій давав саме `reload skipped`: дві фази
> тепер видно як два різні механізми.
>
> **Розморозка (13:08:13).** `GET tree/<head>?recursive=1` → обидва блоби → `hold
> LIFTED` → запис знято (`heldPluginUpdates = {}`, слот `seq=96`). Видно, що це
> **стан проти стану**, а не дельта: читається дерево, а не `compare`, тому коміт, що
> лежить позаду бази, таки застосовується.
>
> 🔴 **§5.4 підтверджено без додаткового синку:** cold-baseline після розморозки вказують
> рівно на застосований вміст (`841b70c…` / `25c91ff…`). Якби baseline не врятували в
> запис, там лишились би sha версії A — і наступний скан відправив би стару версію в репо.
>
> 🔑 **Непередбачене й найцікавіше — дві фази розійшлись, і це правильно.** Одразу після
> `hold LIFTED` стоїть `BRAT-style reload skipped — needs Obsidian 99.0.0`. Розморозка
> читає **запис** (у прогоні його відредаговано на `1.0.0`), а гейт релоаду — **манифест
> із диска**, де лишилось `99.0.0`. Оновлення застосувалось, працюючу пробу не
> вивантажили. У справжньому сценарії обидва входи сказали б те саме; тут зсунули лише
> один — і перемогла обережніша половина. Рівно те, заради чого §4.1 лишили другою
> лінією.
>
> ✅ **КРОКИ 4–7 РЕАЛІЗОВАНО 2026-10-01** (`7932377`, `d84f03a`, `e661b77`). Що
> з'ясувалося при реалізації й чого не було в плані:
>
> - **Vault-step ітерує `state.trackedFiles`**, тож предикат сам по собі заморозку не
>   робить: утриманий шлях, що лишився в мапі, усе одно буде записаний. Гейт вичищає мапу.
>   Предикат тримає осторонь НОВУ роботу; він не відкликає ту, що вже засіяна цим
>   проходом;
> - 🔴 **епілог переносить baseline із `tracked.remote`** — знайдено мутаційною пробою на
>   сусідньому кроці (стейджинг `<self>/`). Будь-який шлях, залишений у трекінгу, отримує
>   НОВУ sha проти старого диска, і наступний скан пушить стару версію. Це той самий
>   даунгрейд §5.4, лише іншими дверима;
> - **`hot.update` став ЧАСТКОВИМ**: гейт пише `heldPluginUpdates` сам по собі, посеред
>   прогону, бо запис і врятовані baseline мусять лягати разом (§5.5). Епілог для цього
>   надто пізно;
> - **`listUnder(prefix)`** — новий метод у baselines-деп: рятувати треба baseline **усієї
>   папки**, а не лише шляхів із цієї зміни. Реалізований через `allPaths` + `get`
>   по одному: групове читання віддає лише sha, а holdу потрібні ще `{mtime, size}` —
>   без них baseline назавжди вимикає stat-короткий-шлях детектора;
> - **Крок 7 (лог) вийшов усередині Кроку 6** — рядки `plugin update HELD for this
>   Obsidian` / `plugin update hold LIFTED` / `batch entry skipped` / `hold not lifted`
>   пишуться там, де ухвалюється рішення.

### Крок 4 — примітиви заморозки (§5.3, §5.4, §5.5 + §5.12.4)

Гейт — тонкий шар над цими трьома. Якщо почати з гейта, примітиви народяться всередині
нього й потім їх доведеться виносити.

- **форма запису** `heldPluginUpdates` у hot-парі метафайлу (`hot-metadata.ts`; METAFILE
  §1.A лишив під нього місце). **БЕЗ `frozenBeforeCommit`** — §5.12.3;
- **предикат:** `ChangeDetector.checkSyncable` (`change-detector.ts:704`) повертає `false`
  для шляху під утриманою папкою. ✅ Перевірено заново 2026-09-30: вільна `isSyncable`
  (`:29`) викликається рівно з цього методу, всі інші звернення — Pass 1 (`:412`, `:423`),
  Pass 2 (`:575`), `findChangeForPath` (`:609`) і весь drain через `main.ts:1305` — ідуть
  через нього. **Плумбінг не потрібен, це одна вставка**;
- **збереження/відновлення baseline** через аксесори `file-baselines.ts` (§5.12.4).

**Тести:** прямий тест симетрії предиката (§6.4, перед таблицею) + 6.4.2, 6.4.3.

### Крок 5 — функція рішення (§6.3)

Чиста функція, тестується без рушія. Тут же живе гілка **7.1.1** (битий манифест → `pass`
без заморозки, локальне перемагає) — це властивість рішення, а не гейта.

**Тести:** 6.3.1–6.3.4.

### Крок 6 — ЄДИНИЙ гейт (§5.12.1, §5.12.2) + `<self>/` + розморозка (§5.12.3)

**Заморозка й розморозка йдуть ОДНИМ кроком** — заморозку без розморозки можна
відвантажити й не помітити роками, бо симптом («плагін не оновлюється») нічим не
відрізняється від «оновлення ще не було».

Складові:
- **пре-прохід** над набором шляхів drain'у після discovery й до поfileового циклу:
  групування `<configDir>/plugins/<id>/**` у пам'яті, ОДИН блоб манифесту на групу,
  рішення за Кроком 5, запис у `heldPluginUpdates`;
- ⚠️ **пропуск записів батчу**, застейджених до заморозки (§5.12.2) — з тестом, а не
  з надією;
- `<self>/` нарівні з чужими (§7.1 п.2), а запис при розморозці — **marker-протоколом**
  (`plugin-update-bootloader.ts` уже є), бо перезаписуємо код, що виконується (§5.9.1);
- **розморозка в drain, не в `onload`** (§5.6): відновити baseline → прочитати піддерево
  папки на `head` (`getRepoTree`) → застосувати діф проти baseline, включно з
  **видаленнями** → зняти запис **останнім** → релоад шляхом Фази 1;
- ⚠️ **`truncated` з §II.13.2** — обірване дерево не є «файлів немає» і не сміє
  прочитатися як видалення.

**Тести:** 6.6.1–6.6.5 + 6.6.4a/4b, 6.5.1–6.5.8 (у редакції §5.12.3: 6.5.3 знято,
замість нього — `truncated`). **Готово, коли** 6.5.1 червоний проти «наступний drain
підхопить сам».

📌 **Порядок усередині drain ухвалено (2026-10-01):** розморозка йде ПЕРЕД discovery
(одразу після того, як відомий `headHash`), гейт — ПІСЛЯ засівання `trackedFiles`.
Інакше розморожені шляхи не потрапили б у цей прохід: discovery дає дельту
`base…head`, а коміт з оновленням лежить позаду бази — його приносить лише власний
піддеревний діф розморозки.

### Крок 7 — лог (§5.8)

Рядок при заморозці й при знятті: id, утримувана версія, потрібний `minAppVersion`. UI
немає за рішенням §7.1 п.4, підтвердженим 2026-09-30 — але без сліду в лозі майбутнє
розслідування «чому тут стара версія» починатиметься з нуля, як сьогоднішнє починалося
з логу.

### Крок 8 — симетрія й наскрізна перевірка

✅ **Фікстура готова** (`tests/fixtures/reload-probe/`, прогони 3–5 у її README):
`main-v2.js` + `manifest-future.json`. Лишився **ручний прогін на пристрої**.

6.7.1 на юніт-рівні вже закрито всередині Кроку 6: тест «a local edit already staged in a
batch is SKIPPED, never pushed» перевіряє саме симетрію — пристрій, що тримає оновлення,
**не відправляє свою стару копію в репо** (`world.headFiles()` лишається з новою версією).
Друга половина («пристрій B зі свіжим Obsidian отримує оновлення штатно») за побудовою
локальна: запис живе лише на пристрої, що тримає, і в репо не потрапляє взагалі.

⚠️ **Чого прогін на пристрої НЕ може показати напряму:** зняття заморозки за справжнім
оновленням Obsidian. Умова — `requireApiVersion(99.0.0)` — не стане істинною ніколи, і це
правильно за дизайном (§5.1: подія ЛОКАЛЬНА). Тому прогін 5 рухає не застосунок, а сам
запис: `minAppVersion` у hot-парі міняється руками на досяжний. Для нашого коду ці два
випадки нерозрізненні — запис є його єдиним входом.

---

### ✅ ЗРОБЛЕНО 2026-10-02 — semver-резолвер і зняття інтеримного шва (§5.12.5)

Реалізовано після Фази 2, як і вирішив власник. Що варто знати понад план:

- **Резолвер один, викликається з двох місць.** Разом із ним пішов **рукописний дубль
  ліниного дотягування `remote.mtime`**, що жив у Vault-step: дві копії однієї
  передумови — це спосіб лишити правильною лише одну (та сама пастка, що §II.13.1);
- ⚠️ **знайдено й прибрано ДРУГУ реалізацію semver.** `plugin-js.ts` ніс власний
  `compareSemver` (мертвий код від SWITCH), і дві реалізації **вже розходились**: стара
  свідомо **прирівнювала** `1.0.0-beta` до `1.0.0` («не можемо знати, яка бета новіша») і
  віддавала рішення годиннику. Нова впорядковує їх за semver 2.0.0 — передреліз нижчий за
  реліз, — бо це **визначено**, а не вгадано, і наші власні збірки виходять як `-beta`.
  Рішення зафіксовано в коментарі на місці видалення;
- **годинник лишився фолбеком, не видалений**: однакові версії або нечитна версія нічого
  не кажуть про те, який бандл новіший, і вигадувати там відповідь було б гірше за чесний
  тайбрейк, який пінить E4;
- ⚠️ **межа, названа чесно:** правило діє на **колізію** (обидві сторони рухались). Якщо
  бандл розійшовся односторонньо — скажімо, remote змінив лише `main.js`, а локально
  правили лише `styles.css` — колізії немає в жодному файлі, кожен застосується своєю
  стороною, і бандл може змішатись. E5 цього випадку не покриває, бо в ньому рухались
  обидві сторони. Справжня атомарність бандла (рішення по теці, а не по файлу) лишається
  відкритою.

**Тести:** 4 юніти на само́му правилі (вища віддалена версія перемагає **попри новіший
локальний годинник**; вища локальна перемагає й їде в репо; рівні версії → годинник;
нечитна версія → годинник) + розприспані E3 (2 випадки) і E5 — усі зелені проти живого
GitHub разом із E4.

### ⏭️ Було відкладено: semver-резолвер і зняття інтеримного шва (§5.12.5)

Винесено з фази рішенням власника (2026-10-01): не потрібне заморозці, але міняє
розв'язання колізій для файлів плагінів на всіх пристроях, тож їде окремо й після.

Правило «старша версія плагіна виграє» у plugin-гілці `_diff3` (точка кріплення —
`{kind: "plugin-dispatch"}`, `diff3.ts:228`); далі прибрати `pickNewestForObsidian` із
`drain.ts:1182` і `:1884` разом із логом «interim until PLUGIN-UPDATE-COMPAT».

**Тести:** розприспані E3 і E5; плюс unit на самому правилі (semver з `-beta` — та сама
функція, що в Кроці −1).
