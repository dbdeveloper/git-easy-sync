# 1. Data Model: What a Device Remembers

Part of the SYNC2 reference ([overview](../SYNC2.md)). This chapter assumes the
overview and nothing else.

The overview describes synchronization as two steps, **Commit** and **Drain**, with
a queue between them, and a drain that decides each file by comparing three
versions: **base**, **local** and **remote** (§0.5). This chapter answers the
question those ideas leave open: *what does a device have to keep on its own disk
for all of that to work, and why exactly that?*

How to read it:

- §1.1–§1.3 are the model: what is remembered, where, and how content is named.
- §1.4 follows the example from the overview, record by record, including a
  conflict from start to end. If you read only one section, read that one.
- §1.5 describes each record in turn: what it holds, who writes it, when it goes
  away, and what happens if it is lost.
- §1.6 shows which record keeps which of the promises I1–I7.
- §1.7 holds implementation notes — file formats, caching, code locations. It can
  be skipped on a first reading.

---

## 1.1 Six records, and the questions they answer

The engine keeps no copy of the repository's history (§0.2). What it keeps instead
is the smallest set of records that lets it answer, at any moment, the questions a
sync has to ask. There are six (the queue and the store that holds its content count
as one), and each exists because of one question:

| The question | The record that answers it |
|---|---|
| What did this device and GitHub last agree on, file by file? | **Baselines** — one per synchronized file: the *base* of §0.5. |
| What has this device changed that GitHub has not seen yet? | **The queue** of batches, and the **sync store** that holds their content: the *local* side. |
| Where in GitHub's history did the last sync end? | **The anchor** — the GitHub commit the last completed drain ended on. The next drain asks GitHub what changed *since* that commit: the *remote* side. |
| A drain was interrupted. What had it already worked out? | **The drain journal.** |
| A drain was interrupted. Which files had it already finished? | **The progress log.** |
| Which files are in conflict, and with what? | **The conflict ledger.** |

The first three are the three versions of §0.5, turned into storage. None of them
is a copy of a file the person is editing: the base is a fingerprint, the local
version is a snapshot taken by the Commit, and the remote version stays on GitHub
until it is needed. The last three exist because a drain can stop at any moment
(§0.6) and because a conflict can stay open for days.

A few smaller files exist as well; they are listed in §1.5.7.

## 1.2 Three places

A file under synchronization exists in up to three places:

- **The Vault** — Obsidian's folder on this device. It is the only place the
  person edits. The engine treats it as the person's property. The drain writes
  there only what a decision produced — a version received from GitHub, a merge
  result, a conflict copy — and deletes there only for a reason it can name: another
  device deleted a file this device had not changed, or a conflict copy has become
  identical to its note. Two more writes are its own upkeep: at its start it restores
  the plugin's managed `.gitignore` files, as the Commit does, and at its end it removes
  the folders its deletions left empty (chapter 2, §2.5, §2.11). The Commit writes there too, but only
  to keep the vault fit to sync, each case named in chapter 3: it renames a file whose
  name some platform cannot hold (making its new folder, and removing the old folder
  once it is empty), rewrites a note in canonical form (§1.3) when that setting is on,
  puts back a note that suddenly became empty, writes an empty `.gitkeep` into every
  ordinary folder that lacks one, and restores the plugin's managed `.gitignore` files
  — the four `.gitignore` files that hold the plugin's own rules (chapter 2, §2.5).
- **The Repo** — one branch of one GitHub repository, identified by the triple
  *(owner, repository, branch)*. It is the shared truth all devices converge on,
  and the engine reaches it only through GitHub's web API. Each device may also own
  a private **conflict branch** in the same repository (§0.4, chapter 5).
- **The device's own records** — the six records above, in a folder the plugin
  owns: `<configDir>/plugins/<plugin-id>/.runtime/`, where *configDir* is
  Obsidian's settings folder, usually `.obsidian/`. These records describe this
  device's relationship with the Repo, so they are **never synchronized**: the
  rule that excludes the whole `.runtime/` folder is written into the code, not
  into a `.gitignore` the person could edit by mistake. This is a matter of
  correctness, not tidiness: a record that travelled to another device would bring
  this device's counters and agreements with it and corrupt that device's view.

## 1.3 How content is named

The engine never compares files by name and date to decide whether they are the
same. It compares their **blob SHA**: the 40-character fingerprint git computes from
a file's bytes (precisely, SHA-1 over `"blob <size>\0"` followed by the bytes).
Two files with the same blob SHA have the same content; a one-byte difference gives
a different SHA.

The engine uses git's own fingerprint rather than one of its own choosing so that a
value computed on the device can be compared directly with the values GitHub
reports, with nothing to translate.

Four conventions follow:

- **A deletion has a fingerprint too.** "This file is deleted" is written as the
  all-zero SHA, `0000000000000000000000000000000000000000`. No content hashes to it,
  so a deletion can travel through the same fields as a SHA. The one exception is
  the batch, where a deletion is written as an empty SHA (`null`), because that is
  what GitHub's own API uses for deletions.
- **Size proves a difference, never sameness.** Different sizes prove that two
  versions differ; equal sizes prove nothing and only lead to the fingerprint. The
  size is compared first only where it can save the whole read: when a batch is
  repaired from the vault (chapter 6), a vault file whose size differs from the
  entry is not read at all. The Commit does not take this shortcut. A file whose
  size or time moved is read and fingerprinted anyway, because its bytes are what
  the batch records (chapter 3).
- **One shortcut is trusted.** A vault file whose size *and* modification time are
  exactly those recorded when this device last agreed on it is taken as unchanged,
  without reading it — unless a newer version of it, or its deletion, already waits
  in the queue (§1.4, step 1). That is the only place a time stands in for
  content, and it only ever concludes "unchanged since recorded"; a time never
  proves that two versions differ (§1.7.6).
- **Normalized text is compared in its normal form.** When the person turns on text
  normalization, a text file is compared in its canonical form — line endings `LF`,
  no byte-order mark, and a final newline added if it is missing — so two versions
  that differ only in those details count as the same. Binary files and files in
  configDir are never normalized: Obsidian rewrites its settings files itself. Chapter 3 describes where normalization is
  applied.

## 1.4 One sync, record by record

This is the example of §0.3, Ann with a laptop and a phone, seen through the
records: its four steps, then two more that show a conflict while it is open and
when it is resolved. Fingerprints are shortened to letters: `ideas.md` has content
**A** on both devices, and both devices' baselines say **A**. GitHub's `main` is at
commit **C1**, and both anchors say **C1**.

### Step 1 — the laptop records an edit (Commit)

Ann edits `ideas.md` on the laptop; its content is now **B**. She presses Sync. The
Commit runs first:

1. It walks the vault and compares each file's size and modification time with
   those stored in its baseline. For `ideas.md` they differ, so it reads the file
   and computes its fingerprint: **B**, not the baseline's **A**. It is a change.
   (A file whose size and time still match its baseline, with nothing waiting for
   it in the queue, is not read at all — this is what keeps the Commit fast on a
   large vault. Strictly, the Commit compares a
   file with the newest version of it already waiting in the queue, if there is
   one, and with the baseline otherwise; chapter 3 gives the full rule.)
2. It copies the file into the **sync store**, the engine's folder of file
   versions, where each copy is named by its content's fingerprint instead of its
   path. A real fingerprint is 40 hexadecimal characters; say **B** is
   `76ed7dc3614d1e4f1ca9e965737d2ea21bb9b72b`. Then the copy of `ideas.md` lands in
   `<configDir>/plugins/<plugin-id>/.runtime/sync_store/76ed7dc3614d1e4f1ca9e965737d2ea21bb9b72b`.
   If a file with that name is already there, nothing is copied: the same content
   is already stored, for this file or another one (§1.5.3 explains when that
   happens, what else the store holds, and when it is cleaned). The bytes written
   are the bytes the Commit just fingerprinted, not a second read of the file, so
   the copy matches its name even if Ann keeps typing.
3. It writes a **batch**: a small directory in the queue whose list says
   "`ideas.md` → **B**, this size, this modification time". The list holds no file
   content.

Ann can keep typing now. Records on the laptop: one batch in the queue, **B** in the
sync store. The baseline still says **A**, and the anchor still says **C1** — nothing
has been agreed with GitHub yet.

### Step 2 — the laptop sends it (Drain)

The drain starts by asking GitHub for the latest commit on `main` — its *head*:
still **C1**, equal to the
anchor, so nobody else has changed anything. Then it takes the batch:

1. It decides `ideas.md`: base **A** (the baseline), local **B** (the batch),
   remote **A** (GitHub has not changed it). Only the local side differs, so the
   local version wins.
2. It uploads **B** and creates commit **C2** on `main`.
3. Once GitHub has confirmed the commit, the drain saves its records in a fixed
   order: the conflict ledger (unchanged here), the **drain journal**, a line in the
   **progress log** ("`ideas.md` is settled at **B**"), and finally it deletes the
   batch. An interruption from here on loses nothing it worked out.
4. At the end it writes the results: the baseline of `ideas.md` becomes **B**, the
   progress log is deleted, the anchor becomes **C2**, and the journal is deleted.
   Last, it removes **B** from the sync store, because no batch, journal or conflict
   needs it any more. The content is safe on GitHub, which can be asked for it by its
   fingerprint.

Records on the laptop afterwards: baseline **B**, anchor **C2**, nothing else.

### Step 3 — the phone receives it (Drain)

On the phone Ann opens Obsidian, which syncs. The Commit finds nothing (the phone
changed nothing), so the queue is empty. The drain asks GitHub for the head: **C2**,
which differs from the phone's anchor **C1**. So it asks GitHub for the list of
files changed between **C1** and **C2**: `ideas.md`, now **B**.

It decides `ideas.md`: base **A**, local **A** (no batch mentions the file, so the
local side is unchanged), remote **B**. Only the remote side differs, so the remote
version wins. The drain downloads **B**, checks the file in the vault once more just
before writing (Ann might have started typing in it), writes **B** into the vault,
and appends "`ideas.md` → **B**" to the progress log. At the end it sets the
baseline to **B** and the anchor to **C2**, and clears the journal, the progress
log and the downloaded copy.

One detail is worth knowing. The drain records the baseline of `ideas.md` with a
modification time of zero, because the time the phone's file system gave the file it
just wrote is not something the drain controls. The phone's next Commit therefore
sees a time that differs from the baseline, reads the file once, finds fingerprint
**B** equal to the baseline, and stores the real time. From then on the file is not
read again until it changes.

### Step 4 — a conflict

Ann edits the same sentence on both devices: the phone's version is **P**, the
laptop's **L**. The phone syncs first, exactly as in step 2: `main` moves to **C3**
with **P**, and the phone's baseline and anchor follow.

The laptop's Commit records **L** in a batch, as in step 1. Its drain finds `main`
at **C3**, and the list of changes since **C2** contains `ideas.md` → **P**. Now it
decides `ideas.md` with base **B**, local **L** and remote **P**: both sides differ.
It tries a three-way merge, the edits overlap, and the merge fails. This is a
**manual conflict**: one only Ann can resolve, as opposed to the overlapping-free
case of step 3 in §0.3, which the merge resolves by itself. From here the records
change in a new way:

- **L** does not go to `main`. It goes to the laptop's **conflict branch** on GitHub.
  The name of that branch is written into the drain journal while the drain runs,
  and into the anchor's record when the drain ends, so the next drain finds the
  same branch again.
- The vault gets a conflict copy of `ideas.md` holding **P**, next to Ann's file
  holding **L**.
- The **conflict ledger** gets an entry for `ideas.md`: the version this device sent
  to the conflict branch (**L**), and the conflict copy in the vault (**P**).
- The baseline of `ideas.md` becomes **P** and the anchor **C3**. That is what
  GitHub's `main` now holds; the disagreement is recorded in the ledger, not in the
  baseline.

### Step 5 — the conflict is open, and Ann keeps writing

Ann does not resolve the conflict at once. Her laptop file holds **L**, but its
baseline now says **P**. By the rule of step 1, every Commit would see **L ≠ P** and
record **L** again, and the drain would send it to `main` — exactly what the conflict
is meant to prevent. Two rules stop that, and both read the conflict ledger:

- **The Commit compares a conflicted file with its conflict-branch version, not
  with its baseline.** While the ledger says `ideas.md` is in conflict, the Commit's
  question is "does the file differ from **L**, the version on the conflict branch?"
  An untouched **L** is therefore not recorded again.
- **The drain sends edits of a conflicted file to the conflict branch.** Ann adds a
  paragraph; the file is now **L2**. The Commit records **L2** once, because it
  differs from **L**. The drain finds `ideas.md` in the ledger, sends **L2** as a new
  commit on the conflict branch, not on `main`, and updates the ledger entry: the
  version on the conflict branch is now **L2**. The conflict copy is left as it is.

So while the conflict is open, `main` keeps **P**, the conflict branch collects every
version Ann writes, and the baseline stays **P**. The rest of the vault syncs as
usual.

### Step 6 — Ann resolves the conflict

Ann resolves the conflict by deleting the copy: her version wins. Her file holds
**L2**, the baseline still says **P**. With the copy gone, the conflict is no longer
in force (§1.5.6), so the Commit goes back to comparing the file with its baseline: **L2 ≠
P**, an ordinary change, recorded once. The drain sees that the copy is gone, drops
the ledger entry, and sends **L2** to `main`. Once no conflict is left on this
device — the branch serves all of them — it joins the conflict branch to `main` with
a merge commit and deletes the branch (§0.4), and the branch name is cleared.

## 1.5 The records in detail

Each record below is described the same way: what it is for, what it holds, who
writes it and when it goes away, and what happens if it is lost or damaged.

### 1.5.1 The anchor

**For.** Remembering where in the Repo's history the last completed drain ended,
and a few other values that describe this device's relationship with the Repo as a
whole. "The anchor" names both that commit and the small record that holds it
together with those values; the context makes clear which.

**Holds.**

| Field | Meaning |
|---|---|
| `lastSyncCommitSha` | The anchor proper: the commit the last completed drain ended on. The next drain asks GitHub for the changes between this commit and the current head. |
| `remoteIdentity` | The Repo the records were built against: *(owner, repository, branch)*. |
| `conflictBranch` | The name of this device's conflict branch, or nothing. Only the name is kept; where the branch currently points is always asked from GitHub. |
| `heldPluginUpdates` | Plugin updates this device has deliberately not installed, because its Obsidian is too old to run them, together with a copy of those plugin files' baselines, which must survive until the update is installed (chapter 7). Normally empty. |
| `recheckLinks` | Links under which a drain skipped a change from GitHub, one name per link; once a link is gone, a drain asks GitHub what changed under its name (chapter 4, §4.5). Normally empty. |

**Written by** the drain, once, at its very end, and only if the drain completed. An
interrupted drain leaves the anchor where it was, so the next drain asks about the
same span of history again — together with the journal, that is how it resumes.
`heldPluginUpdates` is the exception: it is written in the middle of a drain, when an
update is held or released, and a held update's record and its copy of the
baselines go in one write (chapter 7). `recheckLinks` gains a name in the middle of a
drain too, the moment the drain skips a change under a link, so the anchor cannot move
past the change first; a name is dropped only in the drain's last write, together with
the anchor.

**If lost.** The anchor is kept in two alternating copies (§0.6, details in
§1.7.1), so a crash while writing it costs at most that one write. If both copies
are gone, the drain cannot ask for "changes since a commit". It reads the Repo's
whole file list instead and compares each file with its baseline — which is also
what a device's very first sync does, when it has no anchor yet. Files that already
match are left alone. The same fallback is used when GitHub cannot answer "what
changed since the anchor": when the anchor commit no longer exists
(someone rewrote the history), or when more files changed than GitHub lists in
one answer (chapter 4).

**The identity check.** If the person points the plugin at a different repository
or branch, nothing this device recorded against the old one is true for the new one.
This cannot be detected from the data: to a device with old baselines, an empty new
repository looks exactly like a repository in which every file was deleted — and
pulling that "deletion" would empty the vault. Only the identity tells the two
apart.

**No change on the fly.** Owner, repository and branch are the
cornerstone of a vault's link to its Repo: changing them is in effect a Reset (a
command in the settings that wipes the device's own records, below), meant
to be rare and conscious, and the plugin's job is to keep the harm smallest. So the
engine never reads them from the Settings fields while an identity is recorded: every
request to GitHub, the drain's main branch, History (the plugin's view of a file's
versions on GitHub) and the remote `.gitignore`
cleanup address the **recorded** Repo (`src/sync2/engine-connection.ts`). The fields
count only while nothing is recorded — the first sync of a device, and the first after
a Reset — and that sync records them. A field the person changes therefore does
nothing by itself: a sync already running goes on with the recorded Repo, and the
change is decided by the person in a window, "Repository settings changed", which every
Commit and Sync opens first — a click or the timer alike (the one window a background
run may open), one at a time, and never while the fields are being typed. Its text is one
line that fits a phone screen: "New settings (owner: …, repo: …,
branch: …) need a full re-initialization from GitHub." — the NEW values, as GitHub will be
asked about them; an emptied field reads "(empty)", an empty branch "main".

- **Continue** — GitHub is asked about the new repository first; if it does
  not know it, the token (the GitHub access token the person enters in Settings) cannot
  read it, or there is no network, nothing changes and
  the window says why. A missing branch is the usual question, "create it from this
  vault?", and "no" changes nothing. Then everything the plugin keeps about the old Repo
  is cleared but the settings stay (`resetRuntimeState` with `keepSettings`, its own
  marker), and the Commit or Sync starts again: with nothing recorded it takes the
  fields, and its first sync records them.
- **Put back old settings** — owner, repository, branch and token return, and the
  Commit or Sync goes on.
- **X, Esc, the phone's back** — this Commit or Sync does not run; nothing changes. The
  timer asks again on its next tick.

The Reset in the settings offers both ways: **Reset all data** — the
settings go too, the token included (`resetPluginState`) — and **Reinit plugin using
Settings** — the same wipe as the window's Continue, the settings stay
(`resetKeepingSettings`).

The plugin's *diff editor* shows two versions of a file side by side for the person to
compare and combine: a file and its conflict copy (then it is a *conflict editor*), a
version from History, or any two files. Leaving it with its `[←]` button (the ← arrow)
writes the result into the vault.

Every Reset — this one and the ones in the settings — closes every open diff editor (a
conflict, a History version, any origin) and every History list, without saving: their
autosave sessions, the History caches and the conflict ledger go with `.runtime/`, and an
editor left open would lose its later edits without a word. A Reset kills what runs and asks nothing, because from that moment none of it
matters. It cancels every sync and commit and waits until they have stopped; then, at the
moment it is certain, it closes every window a diff editor opened (each closed one means
"do nothing") and kills every editor — a `[←]` in flight stops before it writes the vault,
says nothing and goes nowhere. The one thing it lets finish is a `[←]` already writing the
vault, a few milliseconds, and the wipe waits for that alone. A Reset that gives up closes
nothing. The Diff Panel — the plugin's list of conflicts, from which their editors open
— stays and reads the
vault again: a copy that was tracked (listed in the conflict ledger) shows as one
without a record (synthetic, §1.5.6).

An emptied owner or repository field opens the window only when there is a copy to put
back; otherwise it is plain "not configured". A plugin reload changes nothing of this:
the record is on disk, so the window comes after a reload too. The old values come from `.runtime/data.json`,
a copy of the settings of the last working connection (§1.5.7): it is refreshed
after a drain that ended ok, and only while the fields still match the recorded
identity and are not being edited — a sync that began before a field was retyped
still ends ok against the old Repo and must not copy values GitHub never confirmed.

Why this matters (probed against real GitHub): a client that read the fields live
would send the rest of a running sync elsewhere as soon as Branch was edited — no
click needed: with another existing branch the edits would land there and the vault
would lose every file that branch lacks (read as "deleted on GitHub"); with a name
that does not exist the engine would create that branch on GitHub with the whole
vault, unasked.

**Plugin data damaged.** Nothing recorded normally means the first
sync of a device or the first after a Reset, with no sync state either; the fields are
then recorded, nothing is wiped. But the record lives in the two hot metadata slots
— the anchor's two alternating copies (§1.7.1) — and one damaged slot is covered by the other. If both are damaged or removed
while the rest stays — baselines, a drain journal, a queued batch, the progress log —
taking the fields
would run the old Repo's state against whatever they name now: with another branch,
every file that branch lacks reads as "deleted on GitHub" and leaves the vault (probed
against real GitHub). In normal operation, and after a kill, the plugin
should not get there by itself: the writers of that state check the record first, and
an interrupted Reset is finished at the next start. One writer does not check — the
start that records a self-update's baselines (a self-update: a new build of this plugin
that arrived through sync and was installed at start, chapter 7) — but a Reset throws a staged build of
the plugin away, so that start has nothing to record (chapter 6, §6.9). After a power loss it can, because
neither platform forces writes onto storage (chapter 6, §6.1): the write that recorded
the Repo on the first sync may be lost while later state survives, or a Reset cut off in the middle may
lose its marker but keep part of the wipe (inferred from the write order, not
reproduced). Otherwise only something outside the plugin gets there: a hand deletion, a
partial backup restore, another sync tool.
Then nothing in `.runtime/` can be trusted, the settings neither: every Commit and Sync
is refused before GitHub is asked, whatever the fields say (`isDataDamaged`,
`PluginDataDamagedError`), and the person reads "Plugin data damaged. Please open
Settings and press [Reset] to recreate all needed data." — in a window at start and on
every Commit or Sync (one at a time), and as the failure text. While it stands the
timer and the start-up sync (the Sync the plugin runs shortly after it starts, when
*Sync on startup* is on; chapter 6, §6.4) do not run. Either way of the Settings Reset clears it.


**Not while the fields are being typed.** A change of the token, owner, repository or
branch in Settings raises a flag that holds the timer and the plugin's start-up sync
back until Settings close; each skipped run is logged. A skipped tick is simply followed
by the next one; a skipped start-up sync runs once when Settings close. The flag lives
in memory only and Settings lower it on every way they close (`IntervalScheduler`,
`connectionSettingsBeingEdited`). A person's own Commit or Sync is never held back by
it.

### 1.5.2 Baselines

**For.** The *base* of every decision. A baseline records, for one file, the
fingerprint of the version this device and the Repo last agreed on. Comparing the
local and remote versions with it is what tells "the other device changed this"
from "both devices changed this" (§0.5). Baselines are therefore not a cache: they
cannot be recomputed from the vault or from GitHub alone.

**Holds**, per file: the agreed fingerprint, and the size and modification time the
file had in the vault when the agreement was recorded. The size and time serve the
Commit's shortcut: a file whose current size and time equal the stored ones, with
nothing waiting for it in the queue, is unchanged and is not read (§1.4, step 1).

**Written by**, only when an agreement with the Repo has been reached:

- the **drain**, for every file it sent, received or deleted, and for every file it
  found already equal on both sides, all at once at its end;
- the **progress log** replay (§1.5.5), for agreements an interrupted drain had
  already reached;
- the plugin's **start-up**, after it has installed a new version of itself that
  arrived through sync (chapter 7);
- the **release of a held plugin update**, which puts back the baselines it set
  aside, and records the files it then installs (chapter 7).

Two operations erase baselines wholesale, both a Reset: the one in the settings, which
returns the plugin to a clean state, and the one of the "Repository settings changed"
window, which keeps the settings (§1.5.1).

The Commit never records a new agreed fingerprint. It only updates the stored size
and time of a file it found unchanged, and drops the baselines of files that are no
longer synchronized.

**If lost.** Baselines are stored in 64 separate files (§1.7.2), so damage is
usually confined to a fraction of them. A file whose baseline is missing is treated
as a file this device has never seen. If its content matches the Repo, the
baseline is simply recorded again. If it differs, the engine decides with no base:
for a note the result is a conflict copy, never a silent overwrite; for a file in
configDir the Repo's version wins (chapter 4). The "newer edit wins" rule of §0.5
needs a base to tell which side edited; without one the engine does not guess. Losing baselines costs extra work and
possibly extra conflicts, never lost content.

### 1.5.3 The queue and the sync store

**For.** The *local* side: everything this device has changed and GitHub has not yet
received.

**Holds.** The queue is a folder of **batches** in the order they were recorded. A
batch is a directory with one list, its *metafile*, naming up to 100 files. For each
file the list holds its path, its fingerprint (empty for a deletion), its size and
its modification time at the moment of the Commit. The batch also records that
moment, which later becomes the date of the GitHub commit.

The list holds **no file content**. Content lives in the **sync store**:
`<configDir>/plugins/<plugin-id>/.runtime/sync_store/`.

**What the sync store is.** It is the plugin's one place for the bytes of every
file version that a Commit, a drain, the Deleted bin or an open History tab still
needs. It holds four kinds of content:

- **Versions waiting to be sent** — what the Commit recorded and the queue names
  (step 1 of §1.4).
- **Versions downloaded from GitHub** — the remote side and the base of a merge,
  and the result of a merge before it is sent. If a drain is interrupted, the
  journal still names them, so the next attempt finds them here and does not
  download them again.
- **Deleted files** — when the person deletes a file, its last content is kept
  here, first for the Deleted bin and then for the batch that records the
  deletion, until that batch has reached GitHub.
- **Versions opened in History** — a GitHub version of a file that the person opened
  in the plugin's History view. It stays while that file's History tab is open, so
  opening it again needs no download — also after a restart that brings the tab
  back. The tab's list of versions names it (§1.5.7). Not part of the engine; the
  engine only keeps what the list names.

Each copy is named by its fingerprint, not by its path: the fingerprint of the
content of `ideas.md` might be `76ed7dc3614d1e4f1ca9e965737d2ea21bb9b72b`, and the
copy is `sync_store/76ed7dc3614d1e4f1ca9e965737d2ea21bb9b72b`. The real path is not
lost: it lives in the records that refer to the copy — the batch list, the drain
journal, the conflict ledger, the Deleted bin's index and the History tabs' lists
each pair a path with a fingerprint. A copy that no record names any more is garbage and is removed by the
**sweep** (see "Goes away" below).

This split has three consequences later chapters rely on:

- **A version is stored once**, however many files, batches, merges or conflicts
  refer to it. Two files with the same content (a copied note, a duplicated
  template), a file edited and then edited back while an earlier batch still waits,
  a deleted file whose content another file still has — each costs one copy. Before
  writing, the store checks whether a file of that name exists, and skips the write
  if it does. On a phone with little free space this matters; elsewhere it costs
  nothing.
- **Content is protected before any list names it.** The Commit stores a version
  first and writes the list after it. In between, nothing names the version, so the
  Commit *pins* it — marks it, in memory, as in use — and a cleanup running at the
  same moment leaves it alone; the pin is released once the list is on disk. A list
  can still name a version the store does not have (after damage, or for a change
  recorded without a fingerprint). The drain then takes the content from the vault
  — or, if the file has changed since, drops that one entry for the next Commit to
  record afresh (chapter 3).
- **A file name is a claim, not a proof.** A power loss can leave a file with the
  right name and size but wrong bytes. The first time a drain reads a
  version from the store, it recomputes the fingerprint; a mismatch is treated as if
  the version were missing.

**Written by** the Commit (new batches, at the end of the queue, and their content)
and the drain (which takes batches from the front, and adds to the store the
versions it downloads and the results of its merges). The two do not lock
each other out. Two small marker files in each batch directory, `.attempted-commit`
and `.attempted`, tell them which batches each may touch, and the only lock is per
version, in memory, around storing and removing it (chapter 3). Outside the engine,
the Deleted bin and the History view also store versions; both pin a version until
their own record names it, as the Commit does.

**Batches are not merged by default.** Each Commit with changes makes its own
batches, and each batch becomes its own commit on GitHub (§0.4). Only if the person
turns on the setting that folds work done offline into one commit
(`consolidateCommits`, off by default) does a new Commit add its changes to the last
batch still waiting in the queue.

**Goes away.** A batch is deleted once its commit is confirmed by GitHub. The sync
store is cleaned by the **sweep**, a garbage collection that runs at the start and
at the end of every drain, when the plugin starts, and when a History tab closes —
not after a Commit on its own; since every Sync ends with a drain, the store is
cleaned on every Sync. A sweep outside a drain never runs beside one: if a drain is
running, that sweep is skipped (the drain sweeps by itself), and a drain that starts
while it runs waits for it.
The sweep keeps every version still named by a batch, the drain journal, the
conflict ledger, the Deleted bin (where the plugin keeps recently deleted files for
a while, so they can be restored), an open History tab, or a Commit in progress,
and removes the rest.
The sweep decides by these references only; it never removes a version for being
damaged.

**If lost.** The store holds two kinds of version, and this is why it is called a
store and not a cache. Versions received from GitHub can be downloaded again.
Versions created on this device — committed content, merge results — exist nowhere
else until they are sent. When one is missing or damaged, the drain takes the
content from the vault if the file there still matches, and otherwise skips the
entry for this round; the next Commit records the file again. If space ever had to
be freed by force, only downloaded versions could go.

Besides disk space, the store saves network requests. Inside one drain, a version this device has just sent becomes the remote version for the
following batches, and its bytes are already in the store — nothing has to be
downloaded. At the end of the drain the store is cleaned (step 2 of §1.4); by then
no record needs those bytes.

### 1.5.4 The drain journal

**For.** Letting an interrupted drain resume instead of starting over. A drain can
cover many batches and, on a poor connection, several attempts hours apart.

**Holds.** For each file the drain is handling, a **tracked file**: the base it is
deciding against, the remote version, and whether the file has turned out to be a
conflict. There is no third, local version in it, and that is not an omission. The
local version is in the batch, where the drain reads it. Once a file in a batch is
decided, both halves move forward: the base becomes this batch's local version, and
the remote becomes the decided result. The next batch that touches the same file is
decided against that pair.

An example shows why the base moves to the *local* version. Ann commits `ideas.md`
twice while offline: batch 1 holds **L1**, batch 2 holds **L2**, which she wrote by
editing **L1**. Meanwhile the phone sent **R**. Both were edited from **B**. The
drain decides batch 1 with base **B**, local **L1**, remote **R**, and the merge gives
**D1**, which contains both Ann's and the phone's edits; it is sent. For batch 2 the
common ancestor of Ann's **L2** and GitHub's **D1** is **L1**: **L2** was made from it,
and **D1** contains it. So batch 2 is decided with base **L1**, local **L2**, remote
**D1**, and the merge adds Ann's second edit to **D1** while keeping the phone's. With
**D1** as the base instead, the phone's edits would look like something **L2**
removed, and the merge would undo them.

So inside a drain, "remote" widens from §0.5's "the version on GitHub now" to "the
version that will be on GitHub once this drain has sent what it decided".

The journal also holds the drain's working copy of the conflict ledger (§1.5.6) and
the name of the conflict branch, if this drain is using one. The ledger file is the
durable record; after each batch the drain saves the ledger first and then the
journal, so a conflict the journal knows about is always in the ledger too — after a
kill; a power loss can break this (chapter 6, §6.9). A
resumed drain does not take its conflicts from the journal: it reloads the ledger
and looks at the vault.

The journal holds only fingerprints, sizes and similar facts. Content stays in the
sync store.

**Written by** the drain, after each batch it finishes, never per file — and also
when it first creates a conflict branch name and at the steps of joining the conflict
branch to `main`. Never after the drain has started writing into the vault.

**Goes away** when the drain completes: the drain deletes it after writing the
anchor. A journal found at the start of a drain therefore means "the last drain did
not finish", and the new drain continues from it.

What the journal deliberately does **not** hold is the head of `main`. It is always
asked from GitHub, because a head remembered from an interrupted attempt may be
days old.

Why the conflict branch's name is in two places: while a drain runs, the journal is
its working state, and the name is part of it. Between drains there is no journal,
so the anchor carries the name forward.

**If lost.** The drain starts from the anchor again and repeats the work. Batches
already sent were deleted the moment their commits were confirmed, and their files
are in the progress log, so they are not sent twice.

### 1.5.5 The progress log

**For.** Making sure that work an interrupted drain had already finished is not
mistaken for new local edits. Without it, a drain that wrote **B** into the vault
and then died would leave a vault file **B** next to a baseline **A**, and the next
Commit would report **B** as Ann's own change. The same holds for a file the drain
*sent*: its batch is already gone, but its baseline still says **A**, so without a
line in the log the next Commit would record **B** once more and send it again.

**Holds** one line per file the current drain has settled with the Repo, written
*after* the vault write or the push is confirmed — never before. Files in a manual
conflict get no line, because nothing about them is settled; nor do the plugin's
own files, whose new version is installed only at the next start (chapter 7).

**Written by** the drain. **Read by** the next Commit, which first replays the lines
into the baselines and only then looks for changes, and by the next drain, which
does the same when it starts. A line the disk has undone is not replayed (chapter 6): when the file holds the OLD version again (its baseline) or is
gone — for a deletion, when the file is still there. A power loss can keep a
line while losing the write it describes; the start-up recovery then puts the old note
back, and a blind replay would call it new, so the next Commit would send the old note
over the Repo's newer one (found on a seeded test disk; never seen on a device). Any
other content is replayed — the new version, and also a file the person edited after
the drain stopped. A dropped line counts as never written: the drain asks GitHub
again. The price: right after an interrupted sync, undoing a just-pulled change to
exactly the old text, or deleting a just-pulled new file, looks the same as the power
loss — that file comes back from the Repo once (nothing is lost). The check reads a
file only when its size equals the old version's. Replaying deletes the log.

**Goes away** at the end of a completed drain, after the drain has written the
baselines itself.

**If lost.** A damaged line — typically the last one, being written when the power
failed — is skipped. If the whole log is lost, the files it listed can come back as apparent
local changes, which the next drain then finds already equal to the Repo: extra
work, no wrong result. One case costs more: in a drain that only received (no batch
finished, so no journal on disk), if GitHub has moved on again before the next drain,
the received version meets the newer one as a local edit — usually a clean merge, at
worst a conflict copy that was not needed. Nothing is lost (chapter 6, §6.6).

### 1.5.6 The conflict ledger

**For.** Remembering the conflicts that are open on this device. Conflicts outlive
drains — a person may take a week to decide — so they need a record of their own.

**Holds**, per file in conflict:

- the version this device sent to its conflict branch. A conflict that first
  appears when the drain writes the vault (§4.11) has sent nothing yet; there this
  is the version received from GitHub, until the person's next edit goes to the
  branch;
- the list of conflict copies in the vault, in the order they were created. The
  newest is the working copy, the one new versions from GitHub are merged into
  (chapter 5, §5.4). An empty list is a valid state: the
  file is still in conflict, and its version is still held on the conflict branch,
  although no copy is in the vault at the moment. "No entry" means the file is not
  in conflict at all.

The two halves can be recovered in different ways. The conflict copies are files in
the vault, so they can be found again by looking at the vault. The version on the
conflict branch can only be fetched from GitHub. So any code that rewrites an
entry — for example to update the list of copies — must keep the conflict-branch
half exactly as it was.

**Written by** the drain. The only other writers are the recovery that sends the whole vault again when a deleted branch cannot be put
back (§4.7), which empties it, the plugin's start, which finishes or undoes a
copy replacement the drain left unfinished (§5.5), and both Resets (§1.5.1), which
delete it.
Everything else — the plugin's conflict views (the Diff Panel and the conflict editors),
the Commit — only reads it, together
with the files on disk, to answer one question: *is this conflict still in force?*
Every part of the plugin answers it by the same rule: a copy that is gone, or
byte-equal to the person's file, no longer holds the conflict. The rule is written
twice in the code, once for one copy at a time and once in the picture the Commit
and the conflict counter — the number of open conflicts shown in the status bar and on
the Diff Panel's ribbon button — read (chapter 5).

**If lost.** The ledger is written atomically (the new content goes to a temporary
file that then replaces the old one, chapter 6), so an interrupted write leaves
either the old ledger or the new one. It can still be lost in rarer ways: a power
loss right after the replacement on a device that has not yet flushed the file to
storage, or damage from outside the plugin. A ledger that cannot be read counts as
empty, and the plugin logs that as a real degradation. A ledger that does not exist
also counts as empty, silently: that is the normal state of a device that has never
had a conflict.

The conflict itself does not disappear. The copies are still in the vault, and a
copy with no ledger entry is a *synthetic* conflict: the plugin's conflict view
still finds it and shows it as a conflict until the person resolves it (chapter 5).
What is lost is the holding back. With no entry, the Commit compares the person's
file with its baseline again, so in step 5 of §1.4 **L2** would be sent to `main` as
an ordinary change, and the conflict branch would be joined to `main` at the end of
that drain. The decision is still Ann's, only in a different order: deleting the
copy keeps **L2**, which `main` already has; renaming the copy over her file sends
**P** back to `main` as an ordinary change.

### 1.5.7 Other files

All of these live in `.runtime/` unless noted otherwise.

Files fall into two kinds. **Data files** have ordinary names. **Marker files** —
files whose presence decides something; they may also carry content — start with a
dot and have no extension, wherever they live. The convention makes a marker recognizable at
a glance, and outside `.runtime/` the dot also hides it from Obsidian's file list.

| File | What it is for |
|---|---|
| `.recheck-paths` | Files a drain had to skip (writing into the vault failed, or a plugin update could not be installed), and files the plugin's start-up code asks to have checked again. Written *before* the drain moves on, so the anchor can move forward without hiding the file. The next drain asks GitHub about each one again. |
| `vault-step-progress.jsonl` | The progress log (§1.5.5). |
| `push-queue/<batch>/.attempted-commit`, `.attempted` | Which batches the Commit and the drain may touch (chapter 3). |
| `.sync_network_error` | The last network failure that outlasted every retry, so the settings page can still show it after a restart; removed by the first network call that succeeds (chapter 6). |
| `diff2-layout-restore.json` | Which conflict-editor tabs to reopen after a restart. Not part of the engine. |
| `gitignore-seeds.json` | The plugin writes rules into `.gitignore` files to keep its own and Obsidian's private files out of the Repo (chapter 2, §2.5). This file holds the fingerprints of what it wrote, so the first sync treats that content as a base and not as the person's edit. |
| `.sibling-tx-mark` | A replacement of a conflict copy that is in progress — a newer version of the other side taking an existing copy's place — so a crash in the middle can be completed or undone (chapter 5, §5.5). |
| `.gitignore-migration-done` | A one-time cleanup of older `.gitignore` rules has run (chapter 2, §2.10). |
| `.self-update-applied` | What the plugin's start-up code installed when a new version of the plugin arrived through sync, so the baselines can learn it (chapter 7). |
| `.token_expired` | The last known state of the GitHub token, for the settings page and the status bar. The value in memory decides; the file only carries it across restarts. |
| `data.json` | A copy of the plugin's settings file as it was when a drain last ended ok while owner / repository / branch still matched the recorded identity and nobody was editing them in Settings — the settings of the last **working** connection, token included (§1.5.1). Written only when missing or different in content. Its presence says the device has reached its Repo at least once; it goes only with `.runtime/` (a Reset).  What **Put back old settings** restores the token from (§1.5.1). Never logged, never synced. |
| `commit-stats.json` | Timings from which the Commit estimates how long it will take, to decide whether to show a progress notice (chapter 9). It can never affect data. |
| `push-queue/<batch>/uploaded-blobs.json` | Contents of a batch already uploaded to GitHub, so a retried send continues instead of uploading again (chapter 4). |
| `push-queue-staging/` | Where a new batch folder is born, holding only its `.attempted-commit` marker, before it is moved into the queue in one step (its metafile and contents are then written in the queue while the marker is up); and where a batch leaving the queue — sent by the drain, left empty by a Commit, or discarded by the repair of a batch a Commit left unfinished (chapter 3, §3.9) — is moved in one step, as `<id>.removed/`, before it is removed (chapter 6, §6.3). |
| `history/<tab>.json` | One per open History tab (not part of the engine), named by a fingerprint of the file's path: the file's whole list of GitHub versions, and for each version opened in it, its fingerprint in the sync store or "the file is absent there". The sweep keeps the versions it names. A restored tab shows the list at once. Deleted when the tab closes, and at start for a tab that did not come back; the sweep then removes the versions nothing else names. |
| `deleted.json`, `diff2-autosave/` | The state of the plugin's conflict editor and of its **Deleted bin**, which keeps recently deleted files for a while so they can be restored. Not part of the engine; the sweep keeps the versions the bin still needs. |
| `../.reset-in-progress`, `../.gitignore-migration-in-progress`, `../.gitignore-migration-unoffered` | Markers that must survive **Reset** — a command in the settings that returns the plugin to a clean state and deletes `.runtime/` entirely — so they live one folder up. |
| `../.reset-keep-settings-in-progress` | The Reset of the "repository settings changed" window (§1.5.1): `.runtime/` is deleted but the settings stay. Its own marker, never a variant of `.reset-in-progress` — an interrupted write can leave a marker empty, and an empty `.reset-in-progress` means the full Reset, which would erase the token and the fields just typed. Finished at the next start by the wipe alone. |

## 1.6 Which record keeps which promise

The promises I1–I7 of §0.7 are kept by the records together with the algorithms of
later chapters. The records' share is this:

| Promise | What the records contribute |
|---|---|
| I1 — no local change lost | A change exists in the queue and the sync store from the moment of the Commit until GitHub confirms it. A stored version is pinned until a list names it, and a missing version falls back to the vault. |
| I2 — no remote change overwritten | The baseline is the base of every decision, so "both changed" is always recognized. When baselines are lost, a note gets a conflict copy, not an overwrite. |
| I3 — synchronization settles | The anchor moves forward only after a complete drain; `.recheck-paths` keeps every skipped file on the list until it is settled. |
| I4 — a batch is all-or-nothing | A new batch folder enters the queue in one move with its marker up and is completed there; the marker files decide which batches a drain may take. |
| I5 — consistent bookkeeping | Baselines change only on an agreement with the Repo. The progress log is replayed before the next Commit looks for changes. Another Repo is reached only through a Reset (§1.5.1). |
| I6 — nothing retries forever | Every record can be left as it is at any point, so the drain can stop and let the next run continue. |
| I7 — a crash after any batch is harmless | The journal is written after each batch, the progress log after each confirmed write, and the anchor only at the end. Every record's write is safe to interrupt (§1.7); what a power loss can still break is in chapter 6, §6.9. |

## 1.7 Implementation notes

This section is for readers changing the code. The design decisions at the end
explain choices that look surprising from outside.

### 1.7.1 Two alternating copies: the anchor and the journal

Code: `src/sync2/hot-metadata.ts` (the anchor, `metadata-a.json` /
`metadata-b.json`), `src/sync2/drain-journal.ts` (the journal,
`tracked-files-a.json` / `tracked-files-b.json`).

Each copy carries an integer `seq` that grows by one with every write. Reading
takes the copy with the higher valid `seq`. Writing always replaces the *other*
copy, the one with the lower `seq`, and gives it the next number. The copy with the
higher `seq` is never written.

This is why an ordinary file write, with no atomic rename, is safe here. A write
torn by a crash damages only the copy being replaced; the other copy still holds
the last good state. The damaged copy reads as invalid and is the next write's
target, so it heals without a repair step. Which copy to write, and the next
`seq`, are worked out from the disk on every write, never remembered in memory:
the disk can change in ways memory does not see — a torn copy after a crash, a
Reset that deleted `.runtime/`, a restored backup.

- **One write carries every field.** Values that change for one event — the anchor
  commit and the conflict-branch name at the end of a drain; a held plugin update
  and the baselines it set aside — go in one write, so a crash cannot leave half of
  the event.
- **A counter, not a clock.** A clock can go backwards or give two writes the same
  value. The copies carry no timestamp at all, so nothing can mistake one for the
  counter.
- **Slot choice in detail.** An invalid copy counts as `seq` −1. On equal `seq` the
  copy `a` is read, and `a` is also the next one written; in normal operation the
  counters are never equal (every write goes one above both), so this happens only
  with both copies invalid — the next write then goes to `a` with `seq` 0.
  A damaged copy is never deleted — it is simply the next one overwritten. The two
  copies are separate files, so a torn write cannot reach the other one, and parsing
  plus a shape check is enough; no checksum is needed.
- **A write succeeded when it did not throw.** There is no read-back. The value in
  memory changes only after the write returns, so a failed write needs no rollback.
- **Lenient per field.** A malformed field reads as empty without invalidating the
  copy; only a missing `seq` or unreadable JSON does. A held-update entry missing
  either of its halves is dropped whole, because acting on half of it would hold
  files whose baselines are gone.

### 1.7.2 Baselines in 64 files

Code: `src/sync2/file-baselines.ts`; files `.runtime/file-baselines/<id>.json`.

```ts
interface FileBaseline {
  baselineSha: string; // the agreed fingerprint: the base of every decision
  mtime: number;       // the vault file's modification time when it was agreed
  size: number;
}
```

- **Buckets.** A path's baseline lives in one of 64 files, chosen by a hash of the
  path (FNV-1a, 32-bit, modulo 64). A change to one file rewrites one bucket, not
  the whole map, and a torn write damages one bucket. Each bucket is written through
  `atomicWriteFile` (chapter 6). The hash function and the number 64 together define
  where every path's baseline is stored, so neither can change without moving every
  baseline of every vault.
- **A small cache.** Six buckets are kept in memory. Any access, a read included,
  makes a bucket the most recent, so a bucket that is often read and never written
  does not drop out. Writes go to disk at once.
- **Group access.** `getMany`, `setMany` and `removeMany` sort the paths by bucket
  and open each bucket once: ten paths in three buckets cost three reads and three
  writes. A loop of single calls across more than six buckets would evict and re-read
  on every step, so a per-path loop over many files is not merely slower — it is a
  pattern the code must not use. A full pass (`forEachBucket`) reads each bucket once and does not
  put what it read into the cache, so it does not push out the working set.
- **One operation at a time.** The Commit and a drain use the same store, often at
  the same moment. Every operation, reads included, waits until the one before it has
  finished: a read can push a bucket out of the cache, and pushing it out can write
  it. Without this order, two writes into one bucket can collide and the bucket file
  can disappear from disk. `forEachBucket` copies one bucket at a
  time inside that order and calls its function outside it, so the function may use
  the store itself. Each bucket it sees is whole, but two buckets may come from
  different moments.
- **The Commit's time refresh is conditional.** When a Commit finds a file whose time
  moved but whose bytes still match the baseline, it records the new time
  (`refreshStatsIfUnchanged`). It does so only if the stored fingerprint is still the
  one it read: a drain may have recorded a newer one in the meantime, and writing the
  old one back would make the next Commit report the drain's version as a local edit.
  A baseline that was removed meanwhile stays removed.
- **Times after a drain.** The drain writes a new baseline with `mtime: 0` (§1.4,
  step 3). A precise time would be harmful, not just unneeded: if the person edited
  the file during the drain without changing its size, a recorded time could match
  the edited file and hide that edit from every later Commit. With zero, the next
  Commit reads the file exactly once. If a baseline's fingerprint did not change,
  the drain keeps the stored size and time instead (`keepProvenStats`), so an
  unchanged file is not read again.
- **A damaged bucket reads as empty**, and is replaced by the next write to it.

### 1.7.3 The queue and the sync store

Code: `src/sync2/batch-metafile.ts`, `batch-writer.ts`, `get-batch.ts`,
`sync-store.ts`; folders `.runtime/push-queue/<id>/` and `.runtime/sync_store/`.

```ts
interface BatchMetafile {        // push-queue/<id>/meta.json
  v: 1;
  id: string;                    // = the folder name: the Commit's time (UTC, 17 digits),
                                 //   never below the queue's last id — the queue's order
  createdAt: number;             // the moment of the Commit
  entries: BatchEntry[];         // at most 100 (MAX_BATCH_ENTRIES)
}
interface BatchEntry {
  path: string;
  sha: string | null;            // null = deleted
  size: number | null;
  mtime: number | null;          // the vault file's time at the Commit
  deletedSha: string | null;     // deletions only: the last content, for the Deleted bin
}
```

- `deletedSha` is separate from `sha` on purpose: `sha: null` is what tells GitHub
  "delete", and `deletedSha` lets the Deleted bin offer the file back after the
  deletion was committed.
- The metafile parser is strict about structure — one malformed entry rejects the
  whole file — but ignores fields it does not know.
- Every code path that rewrites a metafile — crash repair, and folding a new
  Commit into the last batch when `consolidateCommits` is on — rebuilds each entry from the fields the parser
  knows. A field the parser does not carry is erased by ordinary operation.
- Folding into the last batch rewrites its metafile with the crash-safe write
  (`atomicWriteFile`, chapter 6, §6.3): a stop inside it leaves the whole old file or the whole new one
  in its staged copies, and the batch repair puts one back before deciding anything;
  the sweep reads those staged copies too, since the metafile is absent for a moment.
  A plain write (an ordinary write in place) truncates first: a process killed inside it would leave the
  metafile torn, the batch would be discarded, and the Deleted-bin copies it alone
  refers to would be removed.
- The sync store names each file by its fingerprint. A Commit in progress *pins*
  the versions it has written but not yet listed, so a sweep running at the same
  time does not remove them.

### 1.7.4 The journal

```ts
interface DrainState {
  trackedFiles: Map<string, TrackedFile>;
  conflicts: Map<string, ConflictEntry>;  // the conflict ledger as this drain sees it
  conflictBranchName: string | null;
}
interface TrackedFile {
  base: FileInfo;       // the base this file is decided against
  remote: FileInfo;     // the Repo's version, or the merge result that replaced it
  isManualConflict: boolean; // "manual": only the person can resolve it
}
```

The journal's code is a copy of the anchor's two-copy code, not a shared base: the
two check their contents differently.

`FileInfo` is the engine's description of one version of one file: path,
fingerprint, size, modification time, kind (ordinary, deleted, or unknown), and,
where known, the name of the device that made it. A conflict copy's `FileInfo` also
records the fingerprint of the version it was made from (`originSha`) and the time
shown in its name (`timeLabel`). The journal is written once per completed
batch, and its three parts go in one write because they must be read back
consistent with each other. The sweep reads it to keep the versions an interrupted
drain still needs.

### 1.7.5 The progress log and the ledger

- Progress log: `src/sync2/vault-step-progress.ts`, file
  `.runtime/vault-step-progress.jsonl` — one JSON object per line, appended. A
  damaged last line is skipped on reading.
- Conflict ledger: `src/sync2/conflict-store-v2.ts`, file `.runtime/conflicts.json`:

  ```ts
  {
    lastSiblingTxGuid: string | null,   // the last completed copy replacement
    conflicts: {
      "<path>": {
        conflictBase: FileInfo,         // the version on the conflict branch
        siblings: FileInfo[],           // the conflict copies, oldest first
      }
    }
  }
  ```

  The sweep keeps each entry's `conflictBase` version (it can be fetched again only
  while the conflict branch exists) and each copy's `originSha`; the copies
  themselves are files in the vault.

- The identity check: `Sync2Manager.reconcileRemoteIdentity`
  (`src/sync2/sync2-manager.ts`).

### 1.7.6 Design decisions

**Why Commit and Drain keep separate records.** One "scan, merge, send" pass would
have to hold the vault still during network work that takes minutes on a phone, or
read files while the person edits them. With the queue between them, the Commit is
fast, local and frequent, and the drain slow, networked and resumable. The cost is
that the drain sees a change only after a Commit has recorded it — which is also
what makes I4 possible.

**Why content lives in a store named by fingerprint, not inside batches.** A batch
carrying copies of its files would duplicate every version on every new Commit.
Named by fingerprint, a batch is a few hundred bytes of metadata, folding one batch
into another (when the person asked for it) is a merge of two lists, and the same stored version serves the Commit, the
merge and the conflict record.

**Why the anchor and the baselines are stored differently.** The anchor is a few
values that must change together and must never be lost: two complete copies are
cheap and give a crash-proof write without relying on the platform's file rename.
Baselines are tens of thousands of small independent records: two complete copies
would rewrite the whole map on every sync. Buckets keep a write proportional to the
change and confine damage to one bucket.

**Why modification times are never evidence.** Times are used only as a shortcut
("unchanged since recorded") and, in one deliberately chosen place, to break a tie
between two versions of a file in configDir (chapter 4). They never prove that
content differs: clocks differ between devices, copying a file resets its time, and
the drain writes files whose time it does not control.
