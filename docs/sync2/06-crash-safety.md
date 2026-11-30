# 6. Crash Safety and Recovery

Part of the SYNC2 reference ([overview](../SYNC2.md)). This chapter assumes the
overview — §0.6 and §0.7 above all — and chapter 1 ([Data Model](./01-data-model.md)),
whose records it protects: the anchor, baselines, the queue and the sync store, the
drain journal, the progress log and the conflict ledger. Chapter 4
([The Drain](./04-drain.md)) and chapter 5 ([Conflicts](./05-conflicts.md)) describe
what the engine does; this chapter explains why stopping it at any point leaves
nothing broken, and what the plugin does at its next start and its next Sync to
carry on. The Commit is described only as far as "what a stop leaves on disk"; its
inner workings are chapter 3's.

How to read it:

- §6.1 says what crash safety has to achieve, and names the two ways a run can stop.
- §6.2 follows one Sync that is cut off in the middle, through the next start and
  the next Sync. If you read only one section, read that one.
- §6.3 shows how each kind of file is written, and what a stop can leave of it.
- §6.4 is the plugin's start: what it repairs, in which order, and what it leaves
  for the next Sync.
- §6.5 and §6.6 go through the Commit and the drain write by write: what a stop
  between two writes leaves, who notices it and what it costs.
- §6.7 covers stopping on purpose — Cancel, a network failure, a Reset, a full
  resend; §6.8 covers what a power loss adds.
- §6.9 lists the limits and accepted risks; §6.10 shows which part keeps which of
  the promises I1–I7.
- §6.11 holds implementation notes — code locations, tests, and the design decisions
  with the alternatives they replaced. It can be skipped on a first reading.

---

## 6.1 What crash safety has to achieve

A Sync on a phone is interrupted all the time. The person presses Cancel, the train
enters a tunnel, the system kills Obsidian to free memory, the battery dies, the
person disables the plugin or Obsidian reloads it after an update. None of these
asks the engine first. Crash safety is everything that makes such a stop harmless:

- **Nothing the person wrote is lost or undone.** A local edit either reaches GitHub
  or becomes a visible conflict (I1); a version from another device is never written
  over silently (I2). A stop may cost repeated work — a file downloaded twice, a
  batch built again — never a version.
- **No half-done state is acted on.** A batch is taken whole or left whole (I4), and
  the records never contradict each other in a way a later step could act on (I5).
  When they cannot be trusted at all, the engine refuses to run rather than guess
  (§6.8, "Plugin data damaged").
- **The files the person can reach are whole as soon as the plugin starts** (owner,
  2026-11-24). Notes, files in Obsidian's settings folder, plugin files, managed
  `.gitignore` files, `.gitkeep` files and conflict copies are repaired at the
  plugin's start, before the person can open them — not at the next Sync, which may
  be hours away. The engine's own records under `.runtime/` may wait for the next
  Sync: the person does not see them, and the Sync is the only reader that acts on
  them.
- **Nothing depends on a chance to clean up.** The engine never relies on running
  code after the stop. Everything the next start and the next Sync need is decided
  from what is on disk.

Two limits frame the chapter. A person who edits `.runtime/` by hand, or another
program that does, brings in states the engine cannot foresee; the engine detects
the worst of them (§6.8) and does not try to repair the rest (owner, 2026-11-24:
"we must stop somewhere"). And GitHub is trusted: what it confirmed, it keeps.

### Two ways to stop

The chapter keeps two kinds of stop apart, because they guarantee different things.

**(a) The process stops.** Cancel, an error, Obsidian killed or closed, the plugin
disabled or reloaded. Every write that finished before the stop is on disk, and in
the order it was made. A Cancel happens between two writes, never inside one. A kill,
or an error of the disk (a full disk, an I/O error), can land inside a single write,
which is then missing or cut short — but only that one write. Every argument of the form "A is written before
B, so a stop between them leaves A without B" is an (a) argument.

**(b) Power loss**: the power vanishes, or the operating system dies, without shutting
down first — a forced restart, a crash of the system, a battery too worn to hold the
load (Apple's "unexpected shutdown"), a desktop computer losing mains power. A
shutdown the system makes itself is (a), not (b): it stops Obsidian and then writes its
caches out, and a phone whose battery runs flat normally ends that way (owner,
2026-11-27). Neither platform lets the plugin force a write onto storage: Obsidian
Mobile's file layer has no `fsync`, Obsidian on the desktop calls none (checked in
1.14.5), and the plugin uses none. So (b) is no more a phone's case than a desktop's,
and a desktop without a battery meets it more often. After a power loss, the last writes before it may be missing,
cut short, or kept **out of order**: a later write may survive while an earlier one
is lost. Write order proves nothing here; only checking the content does. §6.8 lists
what the engine checks, and §6.9 what remains.

Unless a row says otherwise, the tables of this chapter describe (a).

## 6.2 One interrupted Sync, from the inside

Ann's phone runs a Sync. The Commit has recorded one batch: Ann's edit of `todo.md`.
The drain has sent that batch — `main` on GitHub has her edit — and is now in the
vault phase, writing the laptop's new version **B** of `ideas.md`, a short note, into
the phone's vault. Ann has `ideas.md` open in a tab. Obsidian is killed in the middle
of that write.

**What is on disk.** The drain writes a short note that Obsidian already knows *in
place*, so the open tab keeps its cursor (§6.3). Before touching the note it wrote the new bytes
to a staged copy next to it, and a small marker that names the fingerprint of those
bytes. The note itself is cut off: half of **B**, the rest gone. The drain journal is
on disk — the drain saved it when the batch ended — and so is a line in the progress
log saying "`todo.md` is settled at Ann's version". Nothing says `ideas.md` is
settled: its line is written only after its write returns. The anchor still names
the commit `main` had before this drain.

**At the next start.** Before the person can open anything, the plugin looks for
interrupted writes in the whole vault (§6.4). It finds the marker of `ideas.md`,
hashes the staged copy, sees the fingerprint the marker names, and puts the staged
copy in place of the cut-off note. `ideas.md` now holds **B**, whole. Had the staged
copy itself been damaged — possible only after a power loss — its fingerprint would
not match, and the plugin would have dropped it and left the note alone (§6.8).

**At the next Sync.** The Commit first replays the progress log into the baselines.
`todo.md` on disk is not its old version, so the line stands, and `todo.md`'s
baseline becomes Ann's version: the Commit does not see it as a new edit, and it is
not sent twice. Then the Commit looks for changes. `ideas.md` holds **B** while its
baseline still says the old version, so it is recorded as a change — the drain never
got to say otherwise. The drain then finds the journal, which means "the last drain
did not finish", and continues from it. It asks GitHub for the head of `main` again,
finds that `ideas.md`'s "local" version **B** is exactly the version on GitHub, and
settles it without sending anything. The vault phase runs again for the files it had
not reached; the anchor moves; the journal goes away.

**What it cost.** One batch entry that turned out to be equal to GitHub, and the
vault phase repeated for the files not yet written. No version was lost, nothing was
sent twice, no conflict appeared. The real-GitHub test of the pulled-note half of
this case (§6.11) checks that the note is whole after the restart and that the next
Sync sends nothing (the branch head does not move).

The same Sync cut off at other points ends the same way, by different routes:

- **Before the push was confirmed**, the batch is still in the queue and is sent by
  the next drain. If the push did reach GitHub and only the answer was lost, the
  next drain finds its own files already on `main` and makes no second commit
  (§6.6).
- **In the middle of the progress log or the baselines**, the next replay repeats
  the lines; replaying is idempotent.
- **After a power loss instead of a kill**, the staged copy may be damaged, the
  progress line may outlive the write it describes, and a later file may survive an
  earlier one. §6.8 shows how each of these is caught.

## 6.3 How each kind of file is written

The engine writes few kinds of files, and each kind gets the cheapest protection
that makes a stop harmless for it. The question for every file is the same: if a
stop leaves it missing, cut short or old, who notices, and what does it cost?

### The crash-safe write

Almost every file the person can see that the sync engine writes — a pulled note, a canonical
rewrite of a note, a conflict copy, a managed `.gitignore`, a file in Obsidian's
settings folder, a note restored after it suddenly became empty — goes through one
helper, the crash-safe write (`atomicWriteFile`). So do several of the engine's own
records: the baselines, the conflict ledger, the replacement mark of a conflict copy
(§5.5), a folded batch's metafile and the copy of the last working settings. The
exceptions are a `.gitkeep`, which is empty and written plainly, and the one-time
`.gitignore` migration, which has a resume of its own (chapter 2). The helper has two
ways of writing, chosen by the file.

**Rename (most files).** Used for a new file, a file over 256 KiB, and every file
Obsidian does not index — which is every path with a segment that starts with a
dot, so all of `.obsidian/`, `.runtime/` and the managed `.gitignore` files:

1. write the new bytes to a staged copy, `<name>.ges-tmp<ext>`;
2. if the file exists, move it aside to `<name>.ges-bak<ext>`;
3. move the staged copy to the file's name;
4. remove the backup.

If a step fails while the plugin runs, the backup is moved back and the staged copy
removed. A stop leaves one of three shapes, which the start-up recovery (§6.4)
resolves:

- a staged copy alone → it is dropped: the write never happened;
- a backup and no file → the backup goes back: the write never happened;
- a backup and the file → the file is kept only when it matches the file's baseline
  (the version the engine last agreed with GitHub); otherwise the backup goes back.
  The engine's own records have no baselines, so for them the old file always goes
  back — except a batch's metafile, which the batch repair settles first: the
  metafile itself if it reads, else the new staged copy, else the old backup (§6.5).

A save the person makes is the exception to the last rule: the engine would write its
own file again, but nothing would redo the person's save. Today that is the root
`.gitignore` saved from the plugin's `.gitignore` editor. Such a write also leaves,
right after step 1, the marker the in-place way uses, holding the fingerprint of the
new bytes, and removes it last. A backup and the file next to that marker → the file
is kept when it hashes to the fingerprint: the save was in place and only the cleanup
was cut off (owner, 2026-11-27). A staged copy with the marker is installed, as in the
in-place way; a file cut short falls back to the baseline rule.

"The write never happened" is safe for every caller, because no caller moves on
before the write returns: the step that depends on it — a progress line, the next
record — was never made either.

**In place (short notes Obsidian knows).** A file of at most 256 KiB that Obsidian
already indexes is written through Obsidian's own in-place write, so a tab showing
it keeps its cursor and scroll position. Renaming would close such a tab.

1. write the new bytes to the staged copy, `<name>.ges-tmp<ext>`;
2. write a marker, `.<name>.ges-tmp.`, holding the fingerprint (git blob SHA) of
   those bytes;
3. write the note in place;
4. remove the staged copy, then the marker.

If the in-place write fails while the plugin runs (a disk error, not a kill), the
note may be half-written. The helper writes the new bytes once more with a plain
write and reads them back; only when they read back as the new version is the write
done (owner, 2026-11-24). If that fails too, the staged copy and its marker stay, and
the error goes to the caller: the next start finishes the write. Until then the note
may be cut off — and a Commit run before that start can record it as an edit (§6.9).

A stop leaves a marker behind. At the next start, a marker with a staged copy that
hashes to the marker's fingerprint is finished: the staged copy replaces the note.
Any other staged copy — cut short, or not proven by a fingerprint — is dropped, and
the note left as it is. A marker without a staged copy means the write had finished
and only the cleanup was cut off; the marker is removed.

The fingerprint in the marker exists for power loss (owner, 2026-11-23): without it,
a marker that survived while the staged bytes did not would install a damaged copy
over a good note.

Staged copies, backups and markers never reach GitHub: the root `.gitignore`'s final
block, which nothing overrides, excludes `*.ges-tmp*` and `*.ges-bak*` (chapter 2), so
a Commit that runs while one is left over does not record it.

The plugin's own files — `main.js`, `manifest.json`,
`styles.css` — arriving from another device use the same staged-copy-and-marker
shape, and their marker has always held the fingerprint; they are installed at the
next start, before the engine starts (§6.4, step 2; chapter 7).

### Two alternating copies

The anchor and the drain journal are small, written often, and must never be lost
whole. Each is kept in two files with a counter (§1.7.1): a write replaces the copy
with the smaller counter, so the copy with the larger one — the last good state —
survives whatever happens to the write in progress. A copy that does not parse loses
to the other. No recovery step is needed. Reading and writing the anchor go through
one queue (2026-11-22), so a Commit that records the repository and a drain that moves
the anchor at the same moment cannot lose each other's fields.

Removing the journal when a drain completes deletes the **older** copy first (owner,
2026-11-20). It used to delete them in a fixed order, so a stop between the two
deletions could leave only the older copy — a state one batch behind, which the next
drain would have taken for the last good one.

### Lines appended to a log

The progress log (§1.5.5) and the recheck list (`.recheck-paths`, the files the drain
must ask GitHub about again) only grow by appending lines. A reader
takes only complete lines; a line cut off by a stop is ignored. A lost progress line
costs a file that looks like a local change and then turns out equal to GitHub (one
case costs more, §6.6). A
recheck line is written *before* the drain moves past the file it describes, so under
(a) a stop that cuts the line short has also stopped the drain before it moved on.

The recheck list is the one log that is also shortened: when the drain has answered
some of its paths, it writes the rest to `.recheck-paths.rewriting` and moves that
over the list. On a phone a move cannot replace an existing file, so the list is
removed first; a stop right there would leave only the `.rewriting` file. The reader
therefore takes the paths of both files (owner, 2026-11-20), and the next shortening
removes both. The suffix is `.rewriting`, not the crash-safe write's `.ges-tmp`, so
the start-up sweep never takes the file for an unfinished write of its own.

### Content named by its fingerprint

The sync store (`.runtime/sync_store/<sha>`) holds file contents under their own
fingerprint, written straight to that name. A copy cut short keeps its name, so the
store never trusts a copy it has not checked: the drain hashes each copy the first
time it reads it in a run and treats a mismatch as missing. A local copy (a batch's
content) that is missing or damaged is written again from the vault when the file
there still has that version — size first, then fingerprint; otherwise the entry is
left out of the push, and the next Commit records the file as it is now. Leaving an
entry out does not change the metafile, so a repeated attempt of the same batch tries
the repair again. A remote copy
that is missing or damaged is downloaded again; a damaged one is not replaced, so it
is detected again on every read and costs a download each time (accepted, §6.9).

**Removing contents nobody needs.** The store is swept at the start and at the end of
each drain, once after the plugin's start, and when a History tab closes. A sweep
first lists the store, then collects every reference — the Deleted bin's records, the
queued batches' metafiles (with a metafile's staged copy and backup), the drain
journal, the conflict ledger, the open History tabs — and removes what is listed but
not referenced. Listing first means that a content written after the listing is never
a candidate. A content a Commit has stored but whose batch is not written yet is
*pinned*, in memory; the sweep keeps pinned contents, and a pin released while a sweep
runs keeps protecting until that sweep ends, because the sweep may have collected its
references before the durable one existed. The Deleted bin is read before the queue
because a Commit writes the metafile first and only then releases the bin's record;
the other order could miss both. Pins live only in memory on purpose: a stop loses
them together with the work that needed them, and the contents left behind are
exactly what the next sweep should remove. A sweep decides by references only, never
by damage. It holds the store's lock for one content at a time, never for the whole
sweep, so a Commit storing a content waits at most for one removal. A sweep that fails
never stops a drain: it is only clean-up.

### Batches in the queue

A Commit creates a new batch folder in `push-queue-staging/<id>/` holding only the
`.attempted-commit` marker, and moves it into the queue with one rename. The metafile
and the contents are written there while the marker stays up, and the marker comes
down last; the drain does not take a batch whose marker is up (it waits up to 30 seconds,
then leaves it for later). A batch is therefore either
not in the queue at all, or in it and complete, or in it with the marker up — which
the next start repairs (§6.5).

Only the Commit adds batches, and the Commit and the drain each raise their own marker
before they look at the other's. A Commit that finds the last batch claimed by a drain
(`.attempted`) does not fold into it and starts a new batch instead; a drain that finds
`.attempted-commit` on the oldest batch waits and never skips to a later one. Batches
therefore leave the queue in order, and no fold lands in a batch that is being sent.

The one exception is a batch that leaves the queue while the drain waits on it (owner,
2026-11-29). Two things take a batch out with its marker up: a Commit whose batch
ended with nothing in it, because every file in it was edited again between the
Commit's two reads of it (below), and the repair after a failed Commit, which discards a
batch whose metafile never finished (§6.5). The drain then takes the next batch. It
never writes its own marker into a folder that is gone: on the computer Obsidian
refuses that write (read from its code, 1.14.5), and on the phone it almost certainly
does too — its write asks for no missing folder to be made (inferred, not tried on a
device) — so before this the Sync failed there. A batch
leaves the queue in one step — renamed into `push-queue-staging/` with its marker
still up, and removed there — and is never taken apart file by file in place, where a
waiting drain could see the marker gone while the folder still stands and claim what
is about to vanish.

Folding a Commit into the last batch rewrites its metafile with the crash-safe write
(owner, 2026-11-22). Before that it was a plain rewrite, and a stop inside it could
destroy every Commit already folded into the batch. The other rewrite is crash-safe
too (2026-11-27): when a file changes between the Commit's hashing and its storing of
contents, its entry is dropped and the metafile rewritten — new batch or fold alike.
The next Commit records that file. When the dropped entries were all the batch held,
the batch leaves the queue at once, as above, and the Commit counts none of them. In a
fold the dropped entry may have replaced a file an earlier Commit counted: that file
then leaves the queue too, the Commit says "Nothing to commit", and the next Commit
records the file as it then is.

### Plain writes

Everything else is written plainly, in place. A plain write is used where a missing
or damaged file costs nothing a later step does not repair (the one exception, a
metafile rewrite, is above):

| File | A damaged or missing copy means |
|---|---|
| Uploads already made for a batch (`uploaded-blobs.json`) | the uploads are made again. It is a file of its own, not part of the metafile, because the batch repair may rewrite the metafile |
| The Deleted bin's index (`deleted.json`) | the bin forgets its entries, and their contents go with the next sweep: those deleted files can no longer be restored from the bin (a version that reached GitHub stays in `main`'s history) |
| Seeds of the managed `.gitignore` blocks | the next write of a managed `.gitignore` lacks its base; at most a spurious conflict on it (inferred, not tested) |
| Commit statistics, the last network error | an estimate or a message, never data; a damaged mark reads as "no error" |
| The record of an applied self-update (`.self-update-applied`) | own plugin files look changed once; the drain settles them (chapter 7) |
| Markers: a claimed batch (`.attempted`), a Reset in progress | §6.4, §6.7 |

### What the engine checks by content

Write order protects against (a). Against (b) only checking the content helps, and
these are all the checks the sync engine makes:

1. the staged copy of an in-place write against the fingerprint in its marker (above);
2. the plugin's own staged files against the fingerprint in their marker (chapter 7);
3. a conflict copy written by a replacement, by size and fingerprint (§5.5);
4. each sync-store copy, hashed on its first read in a drain (above);
5. the progress log replayed against the disk (§6.8, rule A);
6. a note that suddenly became empty, at Commit time (§6.8);
7. the two alternating copies, the baseline buckets, the ledger, the journal, the
   metafiles and the log lines, by parsing: a damaged file reads as invalid or empty;
8. sync state with no repository recorded — "Plugin data damaged" (§6.8).

Nothing detects a file that is whole but **old** — a newer write lost after a power
loss while the older content stays intact — except where a later record contradicts
it. §6.8 goes through the cases.

## 6.4 What the plugin does at start

The start is where the files the person can reach are made whole (§6.1). Each step
below runs only when it finds something to do, and each can itself be stopped and
simply runs again at the next start. The order matters; the reason for each place is
given with the step.

0. **The previous copy of the plugin is waited for** (owner, 2026-11-27) — before
   anything touches the disk. Obsidian does not wait for a plugin's unload: after it
   is turned off and on, updated by another tool, or reloaded by its own update, the
   OLD copy's code runs on until its next await fails, while this start begins. So
   this copy first takes the "current copy" place — from then on the old copy starts
   no write: every write it tries is refused, at the start of the write, so one already
   begun finishes whole — and then waits until no copy has a drain, a crash-safe
   write or a Commit's batch write in flight. A batch write is many writes, counted
   together from its first step to its end, however it ends (owner, 2026-11-29):
   refused part-way, an old copy's batch write leaves its marker up, and the repair of
   step 7 must look after that, not before — otherwise the marker stays up, and every
   drain waits on it and takes nothing from the queue until the next start. The old
   copy's own unload gave its place up first and stopped its drain, its requests and
   its worker before anything else, so the wait is about the length of one write. It has no time limit (owner); a wait over three seconds writes
   one line in the developer console, saying what it waits for. The place and the
   counts are kept where a reload does not reset them (a value shared by every copy in
   the window); a killed process starts from nothing, as it should.
1. **A Reset that was cut off is finished** — first of all, because whatever the
   other steps would recover belongs to state the person already chose to throw away.
   A full Reset leaves `.reset-in-progress` in the plugin's folder: a staged build of
   the plugin is removed, `.runtime/` is wiped, the settings become the defaults, the
   marker goes. The Reset that keeps the settings ([Reinit plugin using Settings], or
   [Continue] in the "Repository settings changed" window) leaves
   `.reset-keep-settings-in-progress`: the staged build is removed, `.runtime/` is
   wiped, the settings stay, the marker goes (§6.7). Because this comes before step 2,
   a build staged before the Reset — or the part of it a cut left whole — is never
   installed.
2. **The plugin's own update is installed**, if another device's newer `main.js`,
   `manifest.json` or `styles.css` is staged next to the running ones and its
   fingerprint matches. The plugin then reloads itself with the new code, and this
   start ends here — before the settings are read, because the old code would only
   run for a moment before the reload replaces it (chapter 7).
3. The settings and the log are opened. Nothing is repaired here.
4. **Baseline files and the conflict ledger caught in the middle of a rename are put
   back** — a backup with no file next to it is moved back to the file's name. This
   runs before any record is read (owner, 2026-11-24): the next step may write
   baselines, and a baseline file read as empty because only its backup was there
   would be written back with only the new rows in it, losing the rest.
5. **The anchor is read. A self-update installed at the previous start is
   recorded in the baselines** (chapter 7). This must come before the sweep of step 9,
   which compares a file with its baseline: with the old baseline still in place, the
   sweep would take the new build for an unfinished write after a power loss and put
   the old one back (tested on a seeded disk; §6.11).
6. The Deleted bin's index is read and checked against its stored contents.
7. **Batches a Commit did not finish are repaired.** The staging folder of a batch
   that never entered the queue is removed. A queued batch whose
   `.attempted-commit` marker is still up is checked: a metafile caught in the middle
   of a fold is put back whole from its staged copy or its backup; each missing
   content is taken again from the vault when the file there still has that size and
   fingerprint, and dropped from the batch otherwise; a batch whose metafile cannot be
   read at all is discarded. Its changes are still in the vault, so the next Commit
   records them again (§6.5).
8. The conflict ledger is read, for the views that show conflicts. The one-time
   `.gitignore` migration resumes if it was cut off (chapter 2). **A save of the
   conflict editor that was cut off is recovered**: the editor writes the person's
   note and the copy as one pair — it first records the fingerprints both files will
   have, then stages and writes them — and at start each file is judged by its
   content against those fingerprints, to finish the pair from the staged copies or
   go back to the editor's saved session. This is the conflict editor's own
   transaction, with its own rules and accepted risks (`src/diff2/exit-commit.ts`,
   `src/diff2/onload-recovery.ts`). It runs before the sweep, because the editor's
   staged copies carry no marker and the sweep drops a staged copy without one.
9. **The sweep of interrupted writes** walks the whole vault, dot folders included,
   and resolves every staged copy, backup and marker the crash-safe write left
   (§6.3). Plugins whose files it finished are reloaded.
10. **A conflict-copy replacement that was cut off is finished or undone** (§5.5) —
    after the sweep, so that the copies it checks are whole. (It used to be skipped
    while an older copy's drain was still stopping; step 0 now waits for that drain
    before any step runs.)
11. **The records are checked for "Plugin data damaged"** (§6.8). If they are, a
    window says so as soon as Obsidian's layout is ready, and no automatic Sync runs.

When the layout is ready, a Commit or Sync that was asked while the PREVIOUS copy
waited for its own reload runs (§6.7). Five seconds later the sync store is swept
(unreferenced contents removed), leftover synthetic conflict copies are cleaned, and
the start-up Sync runs if it is turned on. The delay lets Obsidian finish rewriting
its own settings files at launch; a Sync the person starts is not delayed. (It once
also let an older copy's drain end; step 0 waits for that now.)

**What waits for the next Commit or Sync.** Only the engine's own records under
`.runtime/`, which nothing but a Sync acts on:

- the progress log is replayed into the baselines by the next Commit or drain
  (§6.6, §6.8);
- an unfinished drain's journal is continued by the next drain;
- the recheck list is read by the next drain;
- a batch a dead drain had claimed (`.attempted`) is simply claimed again;
- uploads already made for a batch are reused by the next attempt;
- the last network error stays on the settings page until a request succeeds.

**When "start" happens with editors open.** Obsidian runs the same start when the
person enables the plugin in a running session, and when the plugin reloads itself
after an update. The sweep of step 9 may then finish a write by moving a staged copy
over a note that an open tab shows. Obsidian's reaction to that has not been checked
on a device; it is listed as a limit (§6.9).

## 6.5 The Commit: what a stop leaves behind

The Commit (chapter 3) looks for changes and records them as a batch. Two facts make
almost every stop inside it harmless:

- **It sends nothing to GitHub.** It only asks, on a device's first Sync, whether the
  repository exists, and fetches the last synced version of a note that suddenly
  became empty (§6.8).
- **Apart from replaying the progress log a drain left, it never moves a baseline to
  a new version.** It refreshes the size and date of
  files that did not change, forgets the baselines of files that left the synced set,
  and writes batches — nothing else in the baselines. Every change it was recording is
  therefore still a difference between the vault and the baselines, and the next
  Commit finds it again.

The Commit does write files the person can see in five places: managed `.gitignore`
files, files whose names some platform cannot hold (renamed through Obsidian, which
also rewrites the links to them — a file in a folder whose name starts with a dot is
renamed plainly, since Obsidian does not index it; when a folder's name is the unsafe
part, the safe folder is made first and the old one removed once it is empty, chapter
3), `.gitkeep` files in empty folders, a note restored because it suddenly became
empty, and the canonical rewrite of a text file when that setting is on. Each goes
through the crash-safe write, except the renames, which are one rename each, and
`.gitkeep`, which is empty.

| Stop | Left on disk | Who notices, and how | Lost or repeated | Test |
|---|---|---|---|---|
| Inside the replay of the progress log | some baseline files written; the log still there | the next replay repeats it | nothing | `vault-step-progress.test.ts` |
| Inside the write of a managed `.gitignore` | staged copy or backup | start-up sweep (§6.3) | the next Commit writes it again | `atomic-write.test.ts` (the sweep's rules) |
| After a forbidden name was renamed | the file under its new name | the next scan: the old name is a deletion, the new one an addition | nothing | `cross-platform.test.ts` (naming only) |
| After contents were stored for a batch that was never written | unreferenced contents in the sync store | the next sweep | nothing | `sync-store.test.ts` |
| After a `.gitkeep` was created | the file, not yet in a batch | the next scan | nothing | none (inferred) |
| Inside the restore of a note that became empty | staged copy or marker | start-up sweep | nothing: the restored note equals its baseline | `sync2-manager.test.ts`, `atomic-write.test.ts` |
| Inside the canonical rewrite of a note | staged copy and marker | start-up sweep installs the rewrite | nothing; GitHub gets the canonical note, never a cut-off one | `batch-writer.test.ts`; real GitHub (§6.11) — both on the desktop and the phone shape |
| A new batch, before it entered the queue | `push-queue-staging/<id>/` | start: removed | nothing; the changes are found again | `get-batch.test.ts` |
| A new batch in the queue, metafile missing or unreadable | the folder, marker up | start: the batch is discarded | nothing; the changes are found again (their Commit dates are lost) | `get-batch.test.ts` |
| A batch taken out of the queue (left empty, or discarded), not yet removed | `push-queue-staging/<id>.removed/` | start: removed | nothing; it held nothing to send | `get-batch.test.ts` |
| Metafile written, some contents missing | marker up | start (or the same Commit after an error, below): each missing content is taken again from the vault if size and fingerprint match, else its entry is dropped | an entry whose file changed since is dropped; the next Commit records the file as it is now | `batch-writer.test.ts`, `get-batch.test.ts` |
| Batch complete, marker still up | marker | start: the marker is removed | nothing | `get-batch.test.ts` |
| Inside a fold into the last batch | the metafile's staged copy or backup, marker up | the start (or the same Commit after an error) puts a whole metafile back — `meta.json` itself if it reads, else the new staged copy, else the old backup | at worst the fold is lost, and its changes are found again | `batch-writer.test.ts` |
| Inside the rewrite of a metafile after an entry was dropped (a file changed between the Commit's hashing and its storing of contents) | the metafile's staged copy or backup, marker up | the same as for a fold: a whole metafile is put back (the owner's 2026-11-22 decision, applied here 2026-11-27 — until then a plain write, a site the decision missed) | nothing; the dropped file is recorded by the next Commit. With the plain write, a torn metafile lost the batch, and with it the copies the Deleted bin had already handed to it | `batch-writer.test.ts` (both platforms, a new batch and a fold, killed at every write) |
| An error inside a batch write while the plugin runs (an I/O error; a full disk) | marker up | the same Commit repairs the batch at once, with the start-up repair (owner, 2026-11-20); before that, every drain waited 30 seconds on the batch and took nothing from it or behind it until a restart. On a full disk the repair may fail too — putting a missing content back writes to the sync store again — and then the marker stays up until the next start, with the 30-second waits back (inferred from the code; there is no design for a full disk, chapter 3) | as the three rows above | `batch-writer.test.ts` (every write point), `sync2-manager.test.ts` |

Only one Commit runs at a time; a request that arrives meanwhile makes it run once
more, an error never restarts it, and none of this outlives the process, so a restart
has no Commit in progress. Three things keep a Commit from interfering with a drain
that runs beside it. A Commit does not replay the progress log while a drain runs —
that drain is appending to it and replays it at its own start — and a drain that
starts during a Commit's replay waits for it, so a replay never removes lines a
running drain has just written. The refresh of sizes and dates writes a baseline only if it is still the one the scan
read, so it never puts an older version back over one a drain has just written
(2026-11-20). And a Reset holds every Commit and Sync while it runs, and the scan stops
between two files when the Sync is cancelled (2026-11-20), so no Commit writes after a
Reset has wiped `.runtime/`.

## 6.6 The drain: what a stop leaves behind

The drain (chapter 4) works batch by batch and writes the vault only at the end. Its
records are written at few, fixed points — the end of each batch, the naming of the
conflict branch, each step of joining that branch to `main`, the ledger in the vault
phase when a conflict ends there, and the end of the drain — and every one of them is placed so that a stop right before or right after it
leaves a state the next drain handles.

**At the end of each batch**, in this order:

1. the conflict ledger is saved;
2. the journal is saved;
3. a line is added to the progress log for each file this batch settled;
4. the batch folder leaves the queue — in one step, renamed into `push-queue-staging/`,
   and is removed there.

The ledger comes first because of one combination. The journal is the only place
where "this file is a manual conflict" becomes durable for the batch. A journal that
says so while the ledger has no record of the conflict would be read by the next
drain as "the person resolved it", the conflict branch would be joined and deleted,
and the next batch would write this device's version over the other one on `main`.
With the ledger saved first, the only state a stop can leave between the two is a
record without the journal's flag, which the next drain re-raises from the ledger.
The progress lines come after the journal, because they state a fact — the push is
confirmed and the journal is on disk. The batch goes last, because a batch still in
the queue after its push is recognized by the next drain (below). It leaves in one
step (owner, 2026-11-30): removed in place, the folder was taken apart entry by entry
(Obsidian's desktop removal goes file by file), and while the queue held only this
batch, a Commit that folds into the last batch could claim it in between — the
drain's `.attempted` already gone, the metafile still there. The fold then wrote into
a folder about to vanish, and the files it recorded left the queue with it, or the
removal failed after a successful push. Renamed out first, the batch is either whole
in the queue, with the drain's marker, or not there at all, and the fold starts a new
batch. The repair after a failed Commit, which runs while a drain may be doing this,
leaves the staging folder and every `<id>.removed/` in it alone; at start-up the
whole staging folder goes.

The journal is saved in the middle of a batch at one place only: when the drain
first names the device's conflict branch, the name must be on disk before the branch
is touched. That write takes the journal **as it is on disk** and adds the name,
never the half-done batch in memory (owner, 2026-11-20). Saving the half-done batch
made a restart take that batch's earlier files as already sent: a clean edit in the
same batch as the device's first conflict never reached GitHub, and the vault phase
wrote `main`'s version over it. Nothing else saves the journal inside a batch: a Cancel and
the exit after too many refused pushes save nothing, and a conflict born in the vault
phase never reaches the journal, because nothing saves the journal once the vault
phase has begun.

**At the end of the drain**, in this order: the answered paths leave the recheck
list; the baselines are written and the progress log is removed; the ledger is saved;
the anchor moves; the journal is removed, the older copy first; the sync store is
swept.

| Stop | Left on disk or on GitHub | Who notices, and how | Lost or repeated | Test |
|---|---|---|---|---|
| Before the batch's commit exists | uploads already made, listed in `uploaded-blobs.json` | the next attempt skips them | at most uploads repeated | `tree-accumulator.test.ts` |
| Commit created on GitHub, branch not moved | an unreferenced commit; the batch still queued | the next drain builds the batch again | nothing | real GitHub: `drift/H2-update-branch-head-retry.test.ts` |
| Branch moved, answer lost — or a stop before the batch end | `main` has the batch; the journal is one batch behind; the batch is still queued | the next drain finds its own files on `main` equal to the batch: nothing to send, **no second commit** | nothing | `drain.test.ts` |
| Conflict-branch push cut off | `main` sent, the branch not | the next drain derives the conflict again; a live check keeps the branch push from repeating | nothing | `drain-conflicts.test.ts` |
| Ledger saved, journal not | a conflict record without the journal's flag | the next drain raises the flag from the ledger | nothing | `drain-conflicts.test.ts` |
| Journal saved, batch not removed | the batch still queued, the journal moved on | the next drain takes the batch, finds nothing to send, removes it | nothing | none (inferred; the nearest cell stops at the journal save itself) |
| Sent batch taken out of the queue, not yet removed | `push-queue-staging/<id>.removed/` | start: removed | nothing (it was sent) | `get-batch.test.ts` |
| Joining the conflict branch cut off | the branch merged or deleted, the records still name it | the next drain: a branch already gone is forgotten; a merged one is only deleted | nothing | `drain-conflicts.test.ts` |
| Inside a vault write | staged copy, backup or marker | the start-up sweep finishes or undoes it (§6.3); without a progress line the next drain finds vault and GitHub equal and settles the file | nothing; at most a download repeated | `atomic-write.test.ts`; real GitHub (§6.11) |
| Vault write done, its progress line not yet written | the new version, an old baseline | the next Commit records it as a change; the drain finds it equal to GitHub and sends nothing | one spare batch entry. In a drain that only received (no journal on disk), if GitHub has moved on again meanwhile, the received version meets the newer one as a local edit: usually a clean merge, at worst a conflict copy that was not needed — the design's known residual case | `drain.test.ts` |
| Progress line written, drain stopped | lines, old baselines | the next Commit or drain replays them first | nothing | `drain.test.ts`, `sync2-manager.test.ts` |
| A removal: the file captured in the Deleted bin, not yet removed | the file and its capture | the start drops the capture, since the file is still there (§6.4, step 6); the next drain removes the file again and captures it anew | nothing | `deleted-store.test.ts` (the capture); the redo: none (inferred) |
| Inside a conflict-copy replacement | the mark and up to two copies | the next start (§5.5) | at most one update of a copy, redone by the same drain | `sibling-tx.test.ts`; real GitHub (§6.11) |
| Inside the baselines at the end | some baseline files written, the log still there | the next drain replays the log and repeats the vault phase and the end | nothing | `drain.test.ts` |
| Anchor moved, journal not yet removed | the new anchor and a full journal | the next drain finds nothing new and removes the journal | nothing | `drain.test.ts` |
| Between the two journal removals | the newer copy | as the row above | nothing | `drain-journal.test.ts` |
| Inside the final sweep | unreferenced contents | the next sweep | nothing | `drain.test.ts` |

A stop inside any GitHub request is a stop before or after it: GitHub either did the
request or did not. Where only the answer was lost, the request is safe to repeat
(contents and trees are named by their fingerprint; a commit built again is the same
commit, and a branch that already moved is recognized, above) — with one exception,
restoring a deleted branch, listed in §6.9.

## 6.7 Stopping on purpose

**Cancel.** The drain looks for a Cancel at fixed points — before each batch, before
each file of a batch, before sending a batch, before the conflict branch is joined,
before each file of the vault phase — and a Cancel also stops a request or a merge in
progress; for GitHub a stopped request is like one whose answer was lost (§6.6).
Nothing is written at a Cancel: the drain stops where it is, and the next drain
continues from the last saved state (chapter 4, §4.12). The drain's end has no Cancel
point: it only records work already done. The Commit's scan stops between two files. A conflict-copy replacement has no point where a Cancel stops it;
it always runs to its end (§5.5).

**A network failure.** Every request goes through one retry helper with a limit; when
it gives up, the drain stops as at a Cancel, and the reason is kept on the settings
page until a request succeeds (§4.12). Nothing retries forever (I6).

**A Reset.** A Reset holds every Commit and Sync, cancels a running drain and waits
for it to stop — up to 60 seconds. If it does not stop, nothing is changed and the
person is told so. Then:

1. the marker is written (`.reset-in-progress`, or `.reset-keep-settings-in-progress`
   for the way that keeps the settings);
2. a new build of the plugin that a Sync staged and the next start would install is
   removed — markers first, then the staged files (owner, 2026-11-27: "if we restore
   everything, we do it totally"); the plugin stays on the build it runs, and our own
   reload planned after that Sync skips itself, since nothing new is waiting;
3. `.runtime/` is removed;
4. the engine's records are set up anew;
5. for a full Reset, the settings become the defaults;
6. the marker is removed.

A stop anywhere in between leaves the marker, and the next start finishes the Reset
(§6.4, step 1). The vault is never touched: notes stay, and conflict copies stay as
synthetic copies (§5.7). A write into the vault that a conflict editor has already
begun is allowed to finish; the wipe waits only for that. Every open conflict editor
and History tab is closed, and
edits not yet applied in them are lost (the README says so; the window, which must fit
a phone, does not).

**A repository change.** Changing the owner, the repository or the branch in Settings
does nothing by itself; the next Commit or Sync shows the "Repository settings
changed" window, whose [Continue] is the Reset that keeps the settings (chapter 1,
§1.5.1).

**A full resend.** When the anchor's commit cannot be put back on GitHub — GitHub no
longer has it, or the repository was recreated empty — the drain clears its sync state
and sends the whole vault again (chapter 4, §4.7). It removes, in this order, the progress log, the journal, the baselines
and the ledger's entries, and then clears the anchor; the repository record and the
queue stay. A stop before the anchor is cleared ends the same way at the next drain,
which finds the commit still missing. A stop after it leaves a device with no
baselines, which the next Sync treats as the first sync of an existing vault.

### The plugin turned off, reloaded or updated while it works

Obsidian does not wait for a plugin's unload. When the plugin is turned off and on,
updated by another tool, or reloaded by its own update, the OLD copy's code runs on —
until its next await fails — while the NEW copy starts. The guard against two drains
belonged to one copy and could not see the other. One mechanism closes it (owner,
2026-11-27):

- **The old copy stops itself first.** Its unload gives up the "current copy" place,
  cancels its drain and its Commit's scan, aborts its requests and refuses every
  further call to its worker — all before the unload's one await (saving the layout of
  the conflict editors). A call that meets the stopped worker is a stop like Cancel,
  never a "network error".
- **The old copy writes nothing more.** Every write of the engine starts by asking
  whether its copy is still current; a retired copy's write is refused, at the start
  of the write, so a write already begun finishes whole. Inside a loop of independent
  writes (the store sweep, placing `.gitkeep` files) each one asks. The refusal is a
  stop: a drain it ends is "cancelled", not "failed", and nothing is shown.
- **The new copy waits** for the old copy's drain and crash-safe writes before any
  step of its start (§6.4, step 0), with no time limit; a wait over three seconds
  writes one line in the developer console.
- **The plugin's own reload carries what was asked.** After a Sync brings a new build
  of the plugin, it reloads itself a few seconds later. A Commit or Sync asked in
  that window — by the person or by the timer — is not started (the reload would cut it
  off) and nothing is shown; it is remembered in the window, and the new build runs it
  once its layout is ready: however many were asked, one Commit, then one drain. The
  real path has three copies — the old one, the old `main.js` loaded once more whose
  start installs the staged build and reloads again, and the new build — and the
  request crosses both reloads. If the reload does not happen (a build kept back for an
  older Obsidian, or a failed reload while the copy still runs), the old copy runs the
  request itself. Turned off for any other reason, nothing is carried. A Commit
  already running when the reload fires is cut off like a kill: its batch is repaired
  at the next start and the next Commit finds the rest.
- **The old copy's reload timer dies with it.** Turned off inside that window, the old
  copy once still fired its timer and turned the plugin back on; the timer is now
  cancelled at unload, and a retired copy touches no plugin.

What the old copy may still do: finish the one write it had begun, write its own log,
and save the conflict editors' layout. On real GitHub, with two copies of the engine
on both platforms and both Sync shapes: a reload in the middle of a pull, of a push
(before the tree, before the commit, after GitHub moved the branch with the answer
lost) and of a Commit leaves the vault equal to GitHub with every change there exactly
once. `main.ts`'s own start and unload have not yet run in Obsidian with two copies;
that check is in the manual test checklist (section 8).

## 6.8 Power loss

Everything in §6.5–§6.7 relies on write order: "A was written before B, so a stop
between them leaves A without B". After a power loss that is no longer
true — the last writes may be lost, cut short, or kept in a different order
(§6.1). The engine therefore checks content wherever a lost or reordered write would
otherwise be acted on. This section goes through the cases; what remains is in §6.9.

**A staged copy cut short while its marker survived.** The marker of an in-place write
holds the fingerprint of the staged bytes, and the start-up sweep installs the staged
copy only when it hashes to that fingerprint (owner, 2026-11-23). Otherwise the staged
copy and the marker are dropped, and the note stays as it was — the old version, if
the in-place write had not begun. The plugin's own staged files are checked the same
way before they are installed (chapter 7).

**A progress line that outlived the write it describes** (owner, 2026-11-23, "rule
A"). The drain writes a pulled note with the rename way, appends "this file is settled
at the new version" to the progress log, and the power fails. The line survives; the
removal of the backup does not. At the next start the sweep finds the new note next
to its backup, sees that the baseline is still the old version, and puts the old note
back — correctly, as far as the sweep can know. A blind replay of the line would then
set the baseline to the new version while the vault holds the old one, and the next
Commit would send the old note over the newer version on GitHub: another device's
change undone, silently.

So a replayed line is checked against the disk, and **dropped only when the disk
holds the old version or nothing**: for a written file, when the file is gone or
equals its baseline; for a deletion, when the file is still there. Any other content
is replayed — the new version, and also a file the person edited after the drain
stopped. A dropped line counts as never written: the baseline stays old, and the next
drain asks GitHub again. The check reads a file only when its size equals the old
version's, or the old size is not known.

Why not the stricter rule "replay only when the disk holds the line's version"? It
was tried first and broke an ordinary case: after a Cancel in the middle of a pull,
the person edits a file the drain had already written; the strict rule dropped its
line, the baseline stayed old, and the person's edit then met the newer version on
GitHub as a conflict — with text and with binary files alike. Rule A keeps that edit an
ordinary change.

Rule A's price: right after an interrupted Sync, undoing a just-pulled change back to
exactly the old text, or deleting a just-pulled new file, looks the same as the power
loss. That file comes back from GitHub once; nothing is lost.

**A conflict copy cut short.** A replacement checks the new copy by size and
fingerprint against its mark (§5.5) and never removes a copy that does not match.

**A sync-store content cut short.** Hashed on its first read in a drain (§6.3).

**One of two alternating copies cut short or lost.** A copy that does not parse loses
to the other; a write that was simply lost leaves the previous state, which the drain
treats as "the work since then was not done" and repeats.

**A baseline file cut short.** It reads as empty, and the files it held look new to
the engine: a file equal to GitHub settles quietly; a note that differs becomes a
conflict copy, never an overwrite; a file in Obsidian's settings folder takes GitHub's
version (chapter 1, §1.5.2).

**A batch metafile cut short.** The batch is discarded, and its changes are found
again in the vault (§6.5).

**A note that suddenly became empty.** A lost write can leave a file of
zero bytes. A Commit that finds a note now empty puts back the version it compared the
note with — the newest one waiting in the queue, else the conflict branch's while a
conflict is in force, else the last synced one (chapter 3, §3.6) — from the sync
store, else from GitHub, instead of recording the change, and says so: *"ideas.md" suddenly became empty — restored its last committed version.*
The guard covers every file except `.gitkeep`. It cannot tell this from a person
emptying a note on purpose (chapter 3). If neither the sync store nor GitHub can give
that version — offline, say — the empty file is recorded as the change, and only a
warning is logged.

**The repository record lost while the sync state survived: "Plugin data damaged".**
The anchor records which repository and branch the device syncs with (§1.5.1).
Without it, but with baselines, a journal, a queued batch or a progress log on disk,
the engine cannot know which repository that state belongs to; taking the
repository from the Settings fields could run one branch's state against another
branch and remove files from the vault (probed against real GitHub, 2026-11-22). So
the engine refuses every Commit and Sync before asking GitHub, shows "Plugin data
damaged. Please open Settings and press [Reset] to recreate all needed data." at
start and on every Commit or Sync, and runs no automatic Sync until a Reset (owner,
2026-11-23). After a kill the plugin should not get there: the writers of sync state
check the record first — all but one (open, §6.9) — and an interrupted Reset is
finished at the next start. After
a power loss it can — the write that recorded the repository on the first Sync may be
lost while a later batch survives, or a Reset cut off in the middle may lose its
marker while part of the wipe persisted (inferred from the write order, not
reproduced). The cost is one more Reset, never a silent switch.

## 6.9 Errors, limits and accepted risks

Each limit below is stated with the condition that reaches it. "Accepted" marks the
ones the owner decided to leave as they are.

**A note cut off by a failing disk while the plugin runs.** When Obsidian's in-place
write fails midway and the plugin's second, plain write fails as well, the note
stays cut off until the next start, which installs the staged copy (§6.3). A Commit
that runs before that start records the cut-off note as an edit and sends it; the
good version is in the staged copy and in GitHub's history, and the next start's
repair is then sent as the following change. Accepted (owner, 2026-11-24).

**Power loss: what content checks cannot see.** Accepted as a platform limit (owner,
2026-11-23; first written for a phone, it holds on the desktop just the same,
2026-11-27):

- the in-place write of a note cut short *and* its staged copy lost — no complete
  copy is left anywhere on the device;
- a new file, or a file written the rename way, cut short after its backup was
  removed — there is no witness of the good version.

In both cases the damaged content reads as the person's edit and is sent to GitHub.
The good version stays in GitHub's history, and a file that became empty is caught
(§6.8).

**A vault write lost while a later record about it survived.** At its end the
drain writes each file's baseline from what it decided, without reading the file
again. If a power loss then keeps the new baselines but loses the vault write before
them, the file holds the old version next to a new baseline, and the next Commit
sends the old version over the newer one on GitHub — the same outcome as the
progress-log case that rule A closes (§6.8), reached by another record. Here no
witness is left: the progress log is cleared in that same step. The newer version
stays in GitHub's history. Inferred from the write order, not reproduced. Accepted as
a platform limit (owner, 2026-11-27); a fix would keep the old fingerprints until the
next start — new state, and a design of its own.

**"Plugin data damaged" right after a Reset — fixed (2026-11-28).** When a drain brings a new build of
the plugin itself, the files are staged in the plugin's folder, and the plugin reloads
itself about three seconds after the Sync — a cancelled one too, once something was
staged (read in the code). A Reset between the staging and the next start of the plugin
— pressed during that Sync, which the Reset stops first, or in those seconds; longer,
if the reload is skipped — wipes `.runtime/`, the repository record with it, but not
the staged files, which live outside it. The reload then installs them, and the start
records their baselines without checking that a repository is recorded. Sync state
without a repository is "Plugin data damaged" (§6.8): the person meets that window
right after a Reset and has to reset once more; no file is lost, and no kill is needed.
Reproduced on a seeded disk (2026-11-27): after the start the baseline of `main.js` is
written and no repository is recorded. Fixed (owner, 2026-11-27): a Reset throws the
staged build away — "if we restore everything, we do it totally". Both Resets remove
it after writing their marker (§6.7), and the start that finishes a Reset cut off
removes it before the bootloader runs (§6.4, step 1), so no part of it is installed;
our pending reload skips itself — only the reload a drain asked for, after staging: a
build the start-up sweep installed itself leaves nothing staged and is still reloaded.
The removal tries every file even after a failure, so a pair stays whole only if the
disk refuses to remove both of its halves; that start then installs that pair — and,
if other files' pairs are gone, only part of the build. Accepted without a guard
(owner, 2026-11-28): whatever makes a removal fail — a read-only disk, no write right
in the plugin's folder, a disk error, a file another program holds open on Windows —
stops the bootloader's rename of the same file in the same folder too, so the build
stays staged and harms nothing. Only a refusal that holds both halves of one pair at
once and is gone a few milliseconds later, at the rename, would install it (reasoned
from how the file systems work, not tested). The plugin stays on the old
build; the next Sync with a repository that holds another one decides by the version
rule (chapter 4): a newer version in the repository is staged and the older build never
reaches the repository; with the same version the clock decides, as for any plugin
(tested: `drain.test.ts`, "SELF after a Reset").

**The conflict editor's write on [Continue], over 256 KiB — accepted, left as it is.** After an
interrupted session, [Continue] writes the restored side back the rename way when the
file is over 256 KiB. A kill between moving the new file in and removing the backup
makes the next start put the old file back (§6.3). A reload of the plugin does not cut
this write: a write in flight finishes whole (§6.7). Nothing is lost: the editor's
session, with the person's edits, is removed only after the write returns, so the next
opening offers [Continue] again (read in the code, not run). The cost is one more
press of [Continue] after such a kill. The `.gitignore` editor's save, where nothing
would have asked again, is finished instead (§6.3). Accepted (owner, 2026-11-28): only
the `.gitignore` editor's save is finished after a stop.

**A lost conflict ledger next to a surviving journal.** After a power loss, the
journal can keep a conflict's flag while the ledger reads empty. The conflict then
degrades to an untracked (synthetic) copy: the copy stays in the vault with the other
device's version, the conflict branch is joined into `main`, and the person's next
edit of the file goes to `main` as an ordinary change. Nothing is lost from the vault,
and the other version is in the copy and in GitHub's history — but `main` no longer
holds it while the person decides. Accepted (owner, 2026-11-23); pinned in
`drain-conflicts.test.ts` ("ACCEPTED LIMIT H12").

**An edit made to a conflict copy after a disk error inside its replacement**, before
the next Sync: the redo writes the fresh copy over it (§5.5). Accepted (owner,
2026-11-25); pinned in `drain-conflicts.test.ts` ("ACCEPTED LIMIT H13").

**A damaged remote content in the sync store is not replaced.** It is detected on
every read and costs a download each time. Removing it on detection was rejected: a read that races
a write would remove a good content that exists only on this device (owner,
2026-11-24).

**The plugin's own update on a phone.** Obsidian never moves a file over an existing
one — not on the phone, and not on the computer either: its rename checks the target
first and refuses (read from its 1.14.5 code). Through Obsidian, then, installing the
new `main.js` removes the old one first (a copy of it is made beforehand,
`main.ges-bak.js`). A kill between the two steps, or a failure of the move that
repeats at every attempt, leaves no `main.js`: Obsidian cannot load the plugin, so
nothing of it runs to repair this, and the plugin has to be installed again — after a
kill, renaming the copy back by hand also works. A single failed install is finished
by the same start's sweep, which checks the fingerprints; only the record of the
update is missing then, so the own files look changed once and the drain settles
them. Accepted for the phone (owner, 2026-11-24; chapter 7).

On the computer the window is closed (owner, 2026-11-30). The plugin moves the new
`main.js` over the old one with the system's own rename, which replaces a file in one
step, so `main.js` is never missing. Only the desktop app has that rename next to
Obsidian; the phone has none. Until then the code assumed the computer's rename
overwrites. The test double did, and Obsidian does not, so on a computer every
update had gone the phone's way. If the system's rename fails (on Windows, a file
another program holds open is refused), the update goes the phone's way as before.
Obsidian reads `main.js` from disk each time it loads the plugin, so a file replaced
this way is what it loads.

**Restoring a deleted branch whose answer was lost.** When the drain puts a branch
deleted on GitHub back at the anchor and the answer is lost, the retry hears "already
exists", and the drain takes that as "cannot be put back": it clears the sync state
and sends the whole vault again (§6.7). A fix that read the branch again first was
made and reverted: a branch deleted on GitHub was deleted on purpose, and any failure
there is met by a full resend (owner, 2026-11-25).

**A start with editors open.** When the plugin is enabled in a running session or
reloads itself after an update, the start-up sweep may move a staged copy over a note
an open tab shows (§6.4). How Obsidian's editor reacts has not been checked on a
device. Accepted (owner, 2026-11-27); the check on a device is an item of the manual
test checklist (`docs/MANUAL-TEST-CHECKLIST.md`, section 8).

**The start-up sweep beside an older copy's drain — closed** (owner, 2026-11-27).
When the plugin was restarted while a Sync wrote the vault, the new copy's sweep could
meet the old copy's rename-way write half-way and put the OLD file back, or remove the
file (both reproduced on a seeded disk); if it was the drain's last file, the next
Commit could then send the old version over the newer one on GitHub. Step 0 of §6.4
closes it: the sweep, every other step of the start and every Sync wait until the old
copy has nothing in flight, and the old copy can start no write once the new one has
begun. On real GitHub (two copies, both platforms, both Sync shapes): a reload in the
middle of a pull, of a push — before the tree, before the commit, after GitHub moved
the branch with the answer lost — and of a Commit; the vault equals GitHub and every
change is there exactly once (§6.7).

**A Reset cut off by a power loss** can end as "Plugin data damaged" (§6.8): one
more Reset.

## 6.10 Which part keeps which promise

| Promise (§0.7) | Kept by |
|---|---|
| **I1** — no local change is lost silently | Apart from replaying the progress log, the Commit never moves a baseline to a new version, so an interrupted Commit's changes are found again (§6.5); a batch leaves the queue only after its push is confirmed and the journal is saved (§6.6); the conflict-branch name is saved with the journal as it is on disk, never the half-done batch (§6.6); a failed in-place write never leaves a cut-off note without its good copy (§6.3). Limits: §6.9 (a disk error before the next start; power loss). |
| **I2** — no remote change is overwritten silently | Rule A keeps a progress line from claiming a write the disk lost (§6.8); a staged copy is installed only with a matching fingerprint (§6.3); the ledger is saved before the journal (§6.6); "Plugin data damaged" refuses to guess the repository (§6.8). Limits: §6.9 (power loss; a lost ledger). |
| **I3** — synchronization settles | Every stop leaves a state the next drain continues or repeats (§6.6); the user-reachable files are whole at start (§6.4). |
| **I4** — a batch is all-or-nothing for the drain | A batch enters the queue by one rename and is taken only with its marker down; a batch a Commit did not finish is repaired or discarded before a drain sees it (§6.3, §6.5). |
| **I5** — the bookkeeping stays consistent | The order at a batch's end and at the drain's end (§6.6); the start-up order (§6.4); one queue for the baselines (§1.7.2) and a conditional refresh of sizes and dates (§6.5). |
| **I6** — nothing retries forever | Retries have limits (§6.7); a damaged content is detected on every read instead of retried (§6.9). |
| **I7** — a crash after any batch is harmless | §6.4–§6.8 as a whole. |

---

## 6.11 Implementation notes

### 6.11.1 Where the code is

| Part | Code |
|---|---|
| The crash-safe write, both ways; the start-up sweep; putting store files back | `src/sync2/atomic-write.ts` (`atomicWriteFile`, `AtomicWriteRecovery`, `restoreMissingFromBackup`) |
| The start-up order | `src/main.ts` (`onload`, `initSync2`) |
| An interrupted Reset; the two Resets | `src/sync2/reset.ts`, `src/settings/reset-choice.ts`, `src/main.ts` |
| The plugin's own update | `src/sync2/plugin-update-bootloader.ts`, `src/sync2/self-update-applied.ts`, `src/sync2/vault-file-reader.ts` |
| Two alternating copies | `src/sync2/hot-metadata.ts`, `src/sync2/drain-journal.ts` |
| The progress log and rule A | `src/sync2/vault-step-progress.ts` |
| The recheck list | `src/sync2/recheck-paths.ts` |
| The sync store | `src/sync2/sync-store.ts` |
| Batches: writing, folding, claiming, repairing | `src/sync2/batch-writer.ts`, `src/sync2/get-batch.ts` |
| The order at a batch's end and the drain's end; the conflict-branch name | `src/sync2/drain.ts` |
| The conflict-copy replacement and its recovery | `src/sync2/sibling-tx.ts` |
| Two plugin copies: the place, the lock, the start-up wait, the reload queue | `src/sync2/live-drains.ts`, `src/main.ts` (`onload`'s first lines, `onunload`, `runQueuedAfterReload`) |
| "Plugin data damaged" | `src/sync2/sync2-manager.ts` (`isDataDamaged`, `reconcileRemoteIdentity`), `src/errors.ts`, `src/ui/plugin-data-damaged-modal.ts` |
| The zero-byte guard | `src/sync2/sync2-manager.ts` |

### 6.11.2 Names in the code and in this chapter

| This chapter | Code |
|---|---|
| crash-safe write | `atomicWriteFile` |
| the rename way / the in-place way | rename strategy / modify-in-place (`MODIFY_IN_PLACE_MAX_BYTES` = 256 KiB) |
| staged copy, backup, marker | `<stem>.ges-tmp<ext>`, `<stem>.ges-bak<ext>`, `.<name>.ges-tmp.` |
| the start-up sweep | `AtomicWriteRecovery.sweep` |
| the count of running drains | `drainsInFlight` (a `globalThis` value under `Symbol.for("git-easy-sync.drains-in-flight")`) |
| crash-safe writes in flight | `atomicWritesInFlight` (`Symbol.for("git-easy-sync.atomic-writes-in-flight")`) |
| a Commit's batch writes in flight | `batchWritesInFlight` (`Symbol.for("git-easy-sync.batch-writes-in-flight")`) — `BatchWriter.writeBatch` / `consolidateIntoTail` |
| the current-copy place; a retired copy | `claimCurrentCopy` / `retireThisCopy` (`Symbol.for("git-easy-sync.current-copy")`); `RetiredCopyError` |
| the start-up wait | `untilPreviousCopyStopped` |
| the reload queue | `queueForAfterReload` / `takeQueuedForAfterReload` (`Symbol.for("git-easy-sync.after-reload")`) |
| progress log | `.runtime/vault-step-progress.jsonl` |
| recheck list | `.runtime/.recheck-paths` (and `.recheck-paths.rewriting`) |
| a batch's markers | `.attempted-commit` (a Commit writes it), `.attempted` (a drain claimed it) |
| a batch leaving the queue in one step | `takeBatchOutOfQueue` (`get-batch.ts`): renamed to `push-queue-staging/<id>.removed/`, removed there |
| Reset markers | `.reset-in-progress`, `.reset-keep-settings-in-progress` (in the plugin's folder, outside `.runtime/`) |
| (a) process stop / (b) power loss | the same letters in code comments and tests |
| H1–H18, Q4 | the defect labels of the review that produced this chapter, used in code comments, tests and commit messages |

### 6.11.3 Tests

- **Seeded disks.** `tests/sync2/power-loss-seeded.test.ts` builds the disk a power
  loss or a kill would leave — a torn staged copy, a progress line next to a backup,
  a failed self-update, a note cut off mid-write — and runs the real sweep and replay
  on it, on the desktop and the phone adapter. `tests/sync2/startup-recovery-order.test.ts`
  pins the start-up order, including the case where the swapped order puts an old
  build back. `tests/integration-fixture-order.test.ts` checks that the integration
  fixture starts the plugin in the same order as `main.ts`.
- **Every write point.** The Commit's batch write and fold are stopped at each write
  in turn, also when the batch ends empty and leaves the queue (`batch-writer.test.ts`);
  the drain's batch with a clean edit and the first
  conflict at each request to GitHub (`drain-conflicts.test.ts`, the H1 cells).
- **A batch that leaves the queue while a drain waits** (§6.3). `get-batch.test.ts`
  takes the batch away at each point where the drain resumes — after its first wait,
  between its look and its claim, after its second wait — on an adapter shaped like
  Obsidian's (a write into a folder that is gone throws, and so does removing one)
  and on the mock's lenient one, and pins that a discarded batch leaves the queue by
  one rename, on both platforms. `batch-writer.test.ts` empties a new batch and a fold,
  with and without a staging folder, and pins that the marker is never taken down in
  place; `sync2-manager.test.ts` pins that nothing then waits to be sent. The test
  double refuses what Obsidian refuses since 2026-11-30, so the integration fixture runs
  on the same rules.
- **Real GitHub.** `tests/integration/scenarios/sync2/crash-safety/crash-safety.test.ts`
  runs seven cases on the desktop and the phone shape: a failed in-place write during
  a pull, a kill inside it, a torn staged copy, a kill inside the canonical rewrite,
  the old note back beside a progress line for the new one, a real Cancel followed by
  edits, and a replacement killed in the middle. Its fixture writes short notes in
  place as Obsidian does and starts the plugin as `main.ts` does. Each case was seen
  failing without its fix.
- **Two copies of the plugin** (§6.7). `tests/sync2/plugin-copies.test.ts` builds two
  copies from two module graphs over one shared global object (as Obsidian evaluates
  `main.js` afresh per copy): the lock, the write that finishes whole, the start-up
  wait and its console line. `tests/sync2/plugin-copies-engine-lock.test.ts` calls 28
  of the engine's write operations from a retired copy (refused, disk unchanged) and
  pins that every write function it lists starts with the check.
  `tests/main-reload-queue.test.ts` runs `main.ts`'s real entry points: each of the
  seven ways to start a Commit or Sync is queued during our own reload, the queue
  collapses to one Commit and one drain, it is released when the reload does not
  happen, it crosses the three copies of a real self-update, and a copy turned off in
  the window fires nothing. `tests/worker/worker-client.test.ts` pins that a stopped
  worker client refuses every call. On real GitHub,
  `tests/integration/scenarios/sync2/crash-safety/two-copies.test.ts`: reloads in the
  middle of a pull, a push (three points) and a Commit, on both platforms and both
  Sync shapes.
- **A Reset and a staged build of the plugin** (§6.7, §6.9).
  `tests/sync2/reset-staged-build.test.ts` stages a build with the drain's own code,
  shows the bootloader would install it, and then that after either Reset nothing is
  installed and no baseline is written; the order (after the marker, before the wipe)
  and a removal that fails midway are pinned. `tests/main-interrupted-reset.test.ts`
  runs `main.ts`'s real start over a Reset cut off with the whole build staged and with
  half of it. `tests/main-reload-queue.test.ts` pins that our planned reload skips
  itself when nothing is staged any more, and that the reload after the start-up sweep
  installed the build itself still happens.
- **Not tested.** Rows marked "none (inferred)" in §6.5 and §6.6; the power-loss
  limits of §6.9 beyond the progress-log variant; the start with editors open (§6.4),
  which needs a device; a stop between the two steps of the phone's own-update
  install. The device checks are in `MANUAL-TEST-CHECKLIST.md`.

### 6.11.4 Design decisions

**Repair at start, not at the next Sync** (owner, 2026-11-24). Repairs used to wait
for the next drain, which left files the person can open — a conflict copy half
replaced, above all — in an unfinished state for hours or days. Now everything the
person can reach is made whole at start; only `.runtime/` waits. The rejected
alternative, keeping repairs at the drain, needed no start-up work but could show the
person an unfinished state at any time.

**Check content, not write order, against power loss** (owner, 2026-11-23). Neither
platform lets the plugin force a write onto storage (§6.1), and reading a file back right
after writing it proves nothing against a power loss: the read comes from the same
memory cache. (The read-back after a failed in-place write, §6.3, checks a write while
the plugin keeps running — nothing more.) The alternative — trust the
order of writes — holds only for (a). The fingerprints in the markers, the checks of
replayed lines and the refusal of "Plugin data damaged" all follow from this.

**Write short notes in place, up to 256 KiB.** Moving a new file over an open note
closes its tab; Obsidian's own in-place write keeps the cursor. Above 256 KiB that write
freezes the screen (measured on a device: 28 seconds for a 693 KB file), so a larger
file takes the rename way, and a tab showing it is closed before the move and reopened
after it with the cursor kept. The price is the staged copy and
marker, and the residual case of a note cut short with its staged copy lost (§6.9).

**After a failed in-place write, write again and read back** (owner, 2026-11-24).
Moving the staged copy over the note was rejected: on a phone that move first removes
the note, and a second failure there left no note at all during the session — which
the next Commit would have recorded as a deletion.

**Rule A** (owner, 2026-11-23): rejected alternatives were the blind replay (it let a
power loss undo another device's change) and the strict replay (it turned an edit
after a Cancel into a conflict); §6.8.

**A damaged batch loses single entries, not the whole batch.** Batches are slices of
time; dropping a whole batch for one bad entry would also throw away intact versions.

**Every skip in the vault phase un-tracks the file and puts it on the recheck list.** A
file the vault phase leaves untouched must not get a baseline from the drain's end —
that baseline would claim a version the vault does not hold. Every such skip takes the
file out of the tracked files and adds it to the recheck list; new code that skips a
file must do the same.

**Never remove a conflict copy that does not match its mark** (owner, 2026-11-24): a
torn copy cannot be told from an edited one, and losing an edit is worse than keeping
a torn copy that the next drain rewrites.

**Count running drains outside the plugin instance** (2026-11-24). Obsidian calls a
plugin's unload without waiting for it, so after a reload the old instance's drain
can still be running while the new instance starts. A count on the plugin instance
would read zero; a process-wide value sees the old drain, and a killed process
starts from zero, as it should. It was read in one place only; since 2026-11-27 it is
one of the two things the new copy's start waits for (§6.7).

**Wait for the old copy, and lock it out — one mechanism, not a guard per step**
(owner, 2026-11-27). The guard against two drains was a field of ONE copy's manager
and could not see the other copy; what protected the window was a five-second pause
before the automatic Sync (a guess, not a wait) and the drain count read by one
recovery. The owner's words: "if something hangs in our folders without our consent,
it is a catastrophe". Hence a wait with no time limit at the very start, a lock that
refuses every write of the retired copy, and an unload that stops everything before
its one await. A file marker was considered and not taken: it answers "did a drain
die mid-run" (the batch's `.attempted` already does), not "is one alive right now" —
a killed process would leave it behind.

**Refuse instead of adopting the Settings fields** (owner, 2026-11-23). With the
repository record lost and sync state left, the plugin once took the Settings fields
as the repository; with another branch named there, the vault lost files (probed). Any
guess is worse than one more Reset.

**Settle a self-update before the sweep.** The sweep decides a file with a backup by
its baseline; the self-update's baseline must therefore be written first, or a power
loss could put the old build back. Moving the settle after the sweep was considered
for another reason (a baseline file read before it was put back) and rejected for
this one; putting store files back first (§6.4, step 4) solved that instead.

**Let the platform choose the branch.** Where a phone refuses to move a file over an
existing one — the recheck list, the plugin's own update — the code tries the move
first and falls back to "remove, then move" only when the move is refused. There is no
platform check: one code path, and the platform's answer decides which branch runs.

**No "batch done" marker.** The design planned a marker between the journal save and
the removal of the batch folder, so that a restart could skip a batch it had already
finished. It was not built: it is an optimisation, not a condition of correctness. A
stop there costs one repeat of the batch with its reads from GitHub, which then finds
nothing to send (§6.6).

**Removed rather than kept "just in case"** (owner, 2026-11-25): a hook that ran
between the two halves of the crash-safe write and that no caller used; an option to
keep the self-update backup that nothing set; a self-update path without a
fingerprint; the acceptance of an empty marker. No legacy states are supported.
