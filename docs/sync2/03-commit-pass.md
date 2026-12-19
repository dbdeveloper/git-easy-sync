# 3. The Commit Pass: Finding and Recording Changes

Part of the SYNC2 reference ([overview](../SYNC2.md)). This chapter assumes the
overview and chapter 1 ([Data Model](./01-data-model.md)): it uses the records
described there — baselines, the queue with its batches and their markers, the sync
store, the progress log and the conflict ledger — without explaining them again.
Which files are synchronized at all is the subject of chapter 2 ([Scope](./02-scope.md));
this chapter uses its rules and points to them. What
a stop in the middle of a Commit leaves on disk, and how the next start repairs it, is
chapter 6's (§6.3, §6.5); this chapter points there instead of repeating it.

The overview describes the Commit in one paragraph (§0.5): it looks at the vault,
finds what changed since the last Commit, and records those changes as batches in a
queue on the device, without the network. This chapter explains how, and why it is
built that way.

How to read it:

- §3.1 says what a Commit has to achieve and what makes that hard.
- §3.2 gives the shape of one Commit, step by step, for both commands. If you read
  only one section, read that one.
- §3.3 is the rule that decides whether one file changed.
- §3.4 is the scan: how the vault is listed, compared and read, and how deletions
  are found.
- §3.5 and §3.6 cover what a Commit does to names and content before it records
  them.
- §3.7 and §3.8 describe batches: what one holds, and how one is written.
- §3.9 is how a Commit and a drain work on the same queue at the same time.
- §3.10 covers running one Commit at a time and stopping one; §3.11 what the person
  is told.
- §3.12 lists errors, limits and accepted risks; §3.13 shows which part keeps which
  of the promises I1–I7.
- §3.14 holds implementation notes — code locations, tests, and the design decisions
  with their reasons. It can be skipped on a first reading.

---

## 3.1 What a Commit has to achieve

The Commit is the only part of synchronization the person waits for. When Ann
presses Sync, the moment she can keep typing is the moment the Commit has recorded
her change; the drain then sends it in the background (§0.5). A Commit sends nothing
to GitHub. Its whole job is to turn the person's edits into batches in the queue —
quickly, and without getting in the way of the editing. So it has to be:

- **Fast.** It reads only the files that may have changed. In a vault of thousands
  of notes where one note changed, a Commit reads that note and looks only at the
  size and time of the others. Its heavy work — computing fingerprints — runs in a
  background thread where it can, so the editor stays responsive.
- **Complete.** Every edit, new file, deletion and rename since the last Commit is
  found, including one made while the plugin was switched off or by another program.
  That is why the Commit walks the vault each time instead of listening for edit
  events (§0.5).
- **Faithful.** A batch records exactly what a file held at one moment: the bytes
  stored in the sync store are the bytes whose fingerprint the batch names, even if
  the person keeps typing.
- **Local.** A Commit makes at most two kinds of request to GitHub, and both protect
  data rather than send it: on a device's first Commit or Sync, and on the first
  after a Reset, it asks whether the repository exists (§3.2); and it fetches the
  last synced version of a note that suddenly became empty if the sync store does not
  have it (§3.6).

Finding changes is the Commit's job alone. The drain never looks through the vault
for changes: it sends what the batches hold (chapter 4, §4.2).

Four facts make this harder than it sounds:

1. **The vault changes while it is read.** The person types; Obsidian rewrites its
   own settings files; a file listed a moment ago can be gone when it is read.
2. **The queue may already hold the file.** Batches wait in the queue until a drain
   sends them — for hours, if the device is offline. "Changed" therefore has to mean
   "changed since the last Commit", not "since the last sync", or every Commit would
   record the same edit again.
3. **A drain may run at the same moment.** The drain takes batches from the front of
   the queue while a Commit adds them at the end. Neither may wait long for the
   other, and neither may act on the other's half-written work.
4. **A Commit can stop at any moment** — a kill, a dead battery, a Reset, the plugin
   reloaded. The next Commit must find again whatever this one did not finish
   recording.

The answer to the last fact is a rule chapter 1 states (§1.5.2): **a Commit never
moves a baseline to a new version.** So a change it was recording stays a difference
between the vault and the baselines until a drain has settled it with GitHub, and the
next Commit finds it again (chapter 6, §6.5).

## 3.2 The shape of a Commit

A Commit is a fixed sequence of steps, and their order is part of what makes it safe
beside a drain and after an interrupted one. This section gives the sequence; the
sections after it go into the steps.

### Two commands

The person has two ways to record changes without sending them:

- **Commit all changed files** — the full Commit. It also runs from the [Commit]
  ribbon button and the status-bar menu, and as the first half of every Sync while
  *Sync starts with commit* is on (the default): the Sync button, the Sync command,
  the interval timer and the start-up sync. The status-bar menu's Sync always commits
  first, whatever the setting says.
- **Commit active file** — records the file in front of the person, and nothing else.

Nothing else commits. *Pull from repo and push stored commits* runs a drain only, and
so do the Sync button, the Sync command, the timer and the start-up sync while *Sync
starts with commit* is off.

### Before a Commit starts

The plugin checks a few things before it hands the Commit to the engine; this is
where the person may be asked something. The engine's own check in step 1 below only
refuses, as a second line.

- **The plugin's own update.** After a Sync brings a new build of this plugin, the
  plugin reloads itself a few seconds later. A Commit asked in that window is not
  started but remembered, and the new build runs it (chapter 6, §6.7).
- **The repository.** When the plugin's data is damaged, a window says so; when the
  person changed the owner, repository or branch in Settings, a window asks what to
  do (chapter 1, §1.5.1). The Commit does not run meanwhile. Commit active file also
  stops with "Sync plugin not configured" while the token, owner, repository or branch
  is empty; the full Commit has no such check.
- **The `.gitignore` rules.** After an upgrade, the plugin once looks through the
  vault for `.gitignore` files in subfolders — which it does not obey — and offers
  their rules for the vault's top `.gitignore`. While that one-time analysis runs, a
  Commit the person started waits: quietly for three seconds, then in a window whose
  [Back] cancels it. It runs when the analysis ends without a proposal, and not when
  the analysis makes one. An automatic run waits too, with no window, and goes on or
  stops the same way (chapter 2, §2.10). A `.gitignore` in
  conflict (chapter 5, §5.7) stops every Commit until it is resolved. In both cases the
  rules that decide what may travel are about to change.

Unlike a Sync started by hand, a Commit does not first ask about open conflicts
(chapter 5): it records changes on this device and sends nothing.

### One full Commit, step by step

```
 1. Repository  check the repository record (below)
 2. Rules       restore the plugin's managed .gitignore blocks
 3. Replay      put an interrupted drain's progress log into the baselines —
                unless a drain is running right now
 4. Conflicts   refresh the picture of open conflicts from the disk (chapter 5)
 5. Queue       index what the queue already holds, path by path (§3.3)
 6. Scan        list the vault; make forbidden names safe (§3.5); classify every
                file by its size and time; find deletions; read and fingerprint
                the rest (§3.3, §3.4)
 7. .gitkeep    put an empty .gitkeep into the folders that need one, and add
                them to the changes (§3.6)
 8. Guard       put back a note that suddenly became empty (§3.6)
 9. Write       turn the changes into batches of at most 100 files (§3.7, §3.8)
10. Report      the queue's length for the status bar; "Committed N files" or
                "Nothing to commit" (§3.11)
```

Two words from chapter 2. The plugin keeps rules of its own in a few `.gitignore`
files — at the root of the vault, in Obsidian's settings folder, in its plugins folder
and in its own folder — that keep its records, Obsidian's per-device files and
plugins' secrets out of the repository; *restoring* them writes those rules back as
the plugin defines them, if they were edited or removed (§2.5). And git keeps no empty
folders, so the plugin puts an empty file, `.gitkeep`, into every ordinary folder —
one whose name, and whose parents' names, do not start with a dot — so that an
emptied folder still exists on every device (§2.11).

When steps 6 and 7 find nothing, the Commit ends there with "Nothing to commit".

The order matters in three places:

- **The repository is checked before the replay.** A progress log is written against
  one repository. If the record of that repository is lost while the log survives —
  the case chapter 1 calls "Plugin data damaged" (§1.5.1) — step 1 refuses, and the
  log is never replayed into baselines it may not belong to.
- **The rules are restored before the scan.** They decide what a Commit records, and
  a file the restore rewrote is recorded by the same Commit.
- **The progress log is replayed before the scan.** An interrupted drain had already
  settled some files with GitHub; without the replay those files would read as the
  person's own edits (chapter 1, §1.5.5). A Commit does not replay while a drain runs
  — that drain is appending to the same log and replays it at its own start — and a
  drain that starts during a Commit's replay waits for it.

If the rules cannot be restored, the Commit stops with an error and records nothing,
and a Sync that starts with a Commit stops with it. The rules decide which files may
travel; recording files chosen by rules the plugin could not put in place could
publish a file the person meant to keep private. A drain on its own logs the same
failure and goes on, because it only sends what a Commit already chose.

### Step 1: the repository

The engine always works with the repository the device has recorded, never with the
Settings fields (chapter 1, §1.5.1). Step 1 answers in one of four ways:

- **A repository is recorded** — the everyday case. No request is made.
- **Nothing is recorded and no sync state is on disk** — a new device, or the first
  Commit or Sync after a Reset. GitHub is asked once whether the repository exists,
  and the repository is recorded only when GitHub confirms it.
- **Nothing is recorded but sync state is on disk** — the Commit is refused as
  "Plugin data damaged" (chapter 1, §1.5.1).
- **A different repository than the recorded one** — refused, nothing changed. The
  plugin hands the engine the recorded repository, so this can only come from a
  defect in the plugin itself; the engine refuses rather than switch.

A Commit that cannot get its answer does not wait or retry: it ends at once, having
recorded nothing, and the next Commit asks again. Inside a Sync this check has
already run before the Commit, with the Sync's retries, and the Commit's step 1 then
finds the repository recorded. What the person reads in each case is in §3.11.

### The one-file command

Commit active file runs the same steps, with these differences:

- **It first asks whether the file is synchronized at all** — before step 1, so
  under the rules as they were before step 2 restored them. If the file is not,
  nothing else happens, and the person reads why: "File is in git-ignore list" when a
  `.gitignore` rule excludes it (asked first, so a rule wins over a link), "File is
  behind a link - not synced" when a folder above it is a link, "File is a link - not
  synced" when the file itself is one (chapter 2, §2.3).
- **Its forbidden-name rename (§3.5) concerns only this file.**
- **It writes no `.gitkeep` files, and finds no deletion except of this file.**

It decides "changed?" exactly as the full Commit does (§3.3). What it does not see
is everything else — deletions and renames of other files, a pasted image, a file
changed outside the editor, a new folder's `.gitkeep` — which waits for the next full
Commit or a Sync that starts with commit, as the README's list of commands says. After
a note is renamed in Obsidian, Commit active file records the new name as a new file;
the old name's deletion follows with the next full Commit, and until then GitHub holds
both names (inferred from the code).

## 3.3 Is this file changed?

This is the central decision of the Commit. It has to record each edit exactly once,
never miss one, and read as few files as possible.

### What a file is compared with

"Changed" means "different from the last version this device recorded", not
"different from GitHub". A file is compared with, in this order:

1. **the newest version the queue holds for it**, if any batch holds the file. A
   queued deletion counts as a version: "deleted";
2. otherwise, **while a conflict on the file is in force, the version on the conflict
   branch** (chapter 5, §5.6);
3. otherwise, **its baseline** — the version this device and GitHub last agreed on.

A file whose fingerprint equals this reference is unchanged; anything else is a
change. A file with no baseline and nothing queued is new, and a new file is a change
— unless a conflict on it is in force and it equals its conflict-branch version.

**Why the queue comes first.** Batches wait. If the reference were the baseline,
every Commit made while the device is offline would record the same edit again, and
GitHub would receive a pile of identical commits. With the newest queued version as
the reference, an edit is recorded once. The same rule records a revert: Ann adds a
word (version **v2**), commits, then removes the word again — the file is back at
**v1**, its baseline — and commits. The file differs from **v2**, the queued version,
so the revert is recorded and GitHub receives both steps; compared with the baseline
it would look unchanged, and GitHub would keep **v2**. It must be the *newest* queued
version: after **v1 → v2 → v3 → v1** the last step has to be recorded too.

**Why a queued deletion is a version.** Ann deletes a note, commits, then puts it back
with exactly its old content. The file differs from "deleted", so it is recorded
again. If a queued deletion counted as "nothing queued", the Commit would fall back to
the baseline, find the file equal, and the drain would then send the deletion of a
note that is in the vault.

**Why the conflict branch.** While a conflict is open, the baseline is `main`'s
version — the other device's — and the person's file differs from it by nature.
Compared with the baseline, the untouched file would be recorded on every Commit;
compared with what this device already sent to its conflict branch, it is recorded
only when the person edits it. Once the person resolves the conflict, the file is
compared with its baseline again, so the decision reaches `main` in the same Sync.
Whether a conflict is in force comes from the ledger together with the disk (chapter
5, §5.6): an entry whose list of copies is still empty — the first copy not written
yet — counts as in force; a listed copy gone from disk means the person deleted it.
Step 4 refreshes that picture at the start of every Commit. A file whose conflict is
in force is read on every Commit: its size and time are never refreshed (below).

**The queue index.** Step 5 reads the queue once into an index in memory: for each
path, the entry of the newest batch that holds it, so a look-up costs no disk read. A
batch whose metafile cannot be read adds nothing. A change it holds may then be
recorded once more, which costs nothing; and a file reverted to its baseline is not
recorded, which is also right, because the repair discards that unreadable batch
(§3.9) and GitHub keeps the baseline the vault holds.

### The shortcut: equal size and time

Reading every file on every Commit would make a Commit of a 20 000-file vault as slow
as reading the whole vault. So one shortcut is trusted: **a file whose size and
modification time are both exactly those its baseline records, and for which the
queue holds nothing, is unchanged and is not read.** Each condition is needed:

- **Size and time together.** A rewrite within the same tick of the clock with a
  different length would pass a test of the time alone.
- **Nothing queued for the file.** The baseline records the last version agreed with
  GitHub, not the last one recorded. When the queue holds a newer version or a
  deletion, a file put back with its old date — moved back out of the trash, restored
  by a backup tool that keeps dates — matches its baseline exactly, yet differs from
  what the queue holds.
- **Exactly equal, never "older than".** Times are never compared by order: clocks
  differ between devices, and copying a file can set its time anywhere.

This is the only place where a time stands in for content (chapter 1, §1.3). A file
whose content changed while its size and time stayed exactly those of its baseline is
missed until one of them changes.

A different size proves the file changed, yet the Commit reads it anyway: it needs
the bytes to store the new version (§3.4). Skipping the read on a different size is
done only where the bytes are not needed — in the repair of a batch (§3.9).

### After a drain

The drain records each new baseline — for a file it wrote and for a file it sent —
with a modification time of zero (chapter 1, §1.7.2): a time read at the drain's end
could belong to an edit the person made after the version was recorded, and would hide
that edit. So the next Commit reads each such file once, finds it equal to its
baseline, and records its real size and time; from then on the shortcut holds again.
This is the ordinary path of a file whose time moved, not a phase of its own.

The size and time are refreshed only when the file equals both its baseline and
whatever the queue holds, never for a file whose conflict is in force. The refreshes
are collected during the scan and written at its end, each only if the baseline still
records the version the scan compared with: a drain running beside the Commit may have
recorded a newer one meanwhile (chapter 1, §1.7.2).

A drain running beside the Commit also writes files whose new baselines come only at
its end. The Commit records such a file as a change — one spare batch entry, which the
next drain finds equal to GitHub and sends nothing for (inferred from the code; chapter
6, §6.6 has the same entry after an interrupted drain).

The Commit never uses the drain journal to decide what changed — it is partial and
not a record of what was sent; what an interrupted drain settled is in the progress
log (§3.2). It loads the journal only to see, in step 1, whether sync state is on disk.

## 3.4 The scan

The scan is the part of a Commit that looks at every file. It has two stages so that
the expensive one, reading, is done only for the files that need it, and so that the
Commit knows its amount of work before that stage starts.

### Listing the vault

The full Commit lists two sources:

- **Obsidian's file list.** It is held in memory, so listing is quick. It contains no
  path with a part that starts with a dot.
- **The dot-paths the person opted into.** Files and folders whose names start with a
  dot are not synchronized unless a rule in the vault's top `.gitignore` names them
  (§2.3). Such named files are looked up one by one, and such folders walked.

Whether each listed file is synchronized is answered by chapter 2's rules (§2.2), one file at
a time: the `.gitignore` rules, the setting *Sync configs*, which decides whether
Obsidian's settings folder syncs at all, the setting *Sync plugins data.json*, which
decides whether other plugins' `data.json` files do, and fixed rules for the plugin's
own folder.

The set of opted-in dot-paths and the two settings are read when the scan starts and
kept to its end (Commit active file reads them once for its first check and again for
the file). Each Commit and each drain has its own, so one starting meanwhile, or a
setting changed meanwhile, does not change its answers: a changed setting itself
counts from the next Commit or drain. Otherwise *Sync configs* turned back on during a scan would
make the files of Obsidian's settings folder look deleted: the listing skipped that
folder, and the check of the baselines would judge its files synchronized. A Commit
whose set is narrower than that of a drain that ran meanwhile still forgets what the
drain recorded for the newly covered files — listed in §3.12. The `.gitignore` rules
are read at each question, so a change made during the scan counts for the files
judged after it. That includes the managed rules the settings tab rewrites when a
setting changes: turning *Sync configs* off during a scan takes the settings folder's
files judged after it out at once (read from the code). That is harmless: what the
rules cover is listed anyway, and a file they take out is forgotten, not recorded as
deleted.

When the walk of an opted-in dot-folder fails half-way, nothing is concluded about the
files it did not reach — none taken for deleted, none forgotten — and the next Commit
looks again. Files the partial walk did list are treated as usual.

The listed files are sorted by the baseline file their baseline lives in (chapter 1,
§1.7.2), so the classification below reads each of the 64 baseline files once instead
of once per note. The deletion pass reads them again, and so does the `.gitkeep` step
when it has folders to look at.

Right after listing, names a platform cannot hold are made safe (§3.5). If any file
was renamed, the vault is listed once more, so that the new names are the ones
recorded.

### Stage 1: classify, without reading

Each listed file goes through these questions, in order:

1. A `.gitkeep` in an ordinary folder is skipped; the `.gitkeep` step handles it.
2. A file that is not synchronized is noted as "seen, excluded".
3. A file over 40 000 000 bytes is left out and reported (§3.6). It counts as seen,
   so it is not taken for deleted either.
4. A file with a baseline that passes the shortcut (§3.3) is unchanged.
5. Every other file — new, with a moved size or time, or with something queued — is
   planned to be read, unless, on a computer, it is a link or lies behind one: then it
   is *held* — noted as seen, its baseline kept, nothing recorded (chapter 2, §2.3). Only
   these files are asked — and the files of step 3 — so an unchanged vault costs no
   question to the disk.

Then the deletions are found, still without reading anything. So before the first
file is read, the Commit knows how many files it will read, how many bytes they hold
and how many deletions it will record; the progress counter of §3.11 needs that.

### Deletions

A deleted file leaves nothing to list, so deletions are found from the baselines.
Every baseline whose path was not seen as synchronized is looked at, except a
`.gitkeep` in an ordinary folder:

- **the file is on disk but now excluded** → its baseline is forgotten, silently: a
  file that leaves the synchronized set is not deleted on GitHub (§2.9); when it
  comes back, the next Commit records it as new (§3.12);
- **under an opted-in dot-folder whose walk did not finish** → nothing is concluded;
- **the file is gone, and its path is now excluded** → forgotten, silently;
- **the file is gone because a link now stands where it was, or above it** — a dead one
  included → *held*: no deletion, the baseline kept (chapter 2, §2.3);
- **on a computer, the file is not proven missing** — it is there after all (a link's
  target came back while the Commit ran, or Obsidian's index has not listed it yet), or
  the listings contradict each other (a folder listed as a folder that then cannot be
  listed: a drive that came and went) → nothing is concluded; the next Commit looks
  again;
- **the file is gone** → its **deletion is recorded**, unless its last recorded state
  already is a deletion: the queue's newest entry for it is a deletion, or, with
  nothing queued, its conflict branch already records the deletion.

On a computer the last three questions are answered from listings taken after the
walk, never from what an earlier step of the same Commit listed: a link's target can go
away or come back at any moment — a drive unplugged or plugged back in. A file the walk
did not see is taken for deleted only when those listings prove it missing: down from
the vault root, each folder on its way listed as a folder by the one above it until one
is not there, or no file at its path in its folder — and no link on the way. A phone has
no links, and there the walk's answer stands.

The last exception matters because a baseline stays until a drain has sent the
deletion. Without it, every Commit made before the next drain — offline, or with
*Sync starts with commit* off — would record the same deletion again.

A new file has no baseline, so this walk never meets it. When its addition waits in
the queue and the person deletes the file before a drain has sent it, the Commit
finds it among the queue's paths and records its deletion too. The next drain takes
both in order, so after that Sync the file is not on GitHub (tested on real GitHub).
With *Consolidate commits* on (§3.8), when the addition is still in the last batch and
the fold succeeds, the deletion replaces it there, and nothing of the file is sent.

Deletions are recorded after the additions and modifications.

### Stage 2: read, fingerprint, store

Each planned file is read, brought into the form a Commit records (§3.6),
fingerprinted, and compared with its reference (§3.3). A file that differs is a
change, and its bytes are stored in the sync store right then, while the Commit still
holds them; the change carries their fingerprint and length to the batch writer (§3.8). That
is what makes a batch faithful: the bytes stored are the bytes fingerprinted, with no
second read for the file to change under. Unchanged files are never stored. A file
that still owes its canonical form is not stored here either (§3.6).

Fingerprints of files of 100 KiB or more are computed in a background thread, with the
bytes moved there and back rather than copied; smaller ones on the editor's thread,
where moving them would cost more than the work. Files are read one at a time: one
file in memory is what a phone can afford.

**A file that vanished** between listing and reading is skipped — not an error. On a
phone, Obsidian briefly removes its own settings files while it rewrites them. The
file already counts as seen, so this Commit records no deletion; the next one does,
if it is really gone. Any other read error stops the Commit.

**A skip never touches a baseline**, so whatever a Commit leaves out, the next Commit
looks at again. At the end of the scan the refreshes of size and time are written.

**A scan that is stopped** (§3.10) stops between two files. What it had done stays:
files it renamed keep their safe names, baselines of files that left the synchronized
set are forgotten, and versions it stored are in the sync store with nothing naming
them, for the next sweep to remove. The refreshes are not written. Read from the code.

## 3.5 Names a platform cannot hold

Some characters are allowed in a file name on one platform and refused on another:
`" < > : | ? * \` by Windows and by Obsidian on Android, and `# ^ [ ]` by Obsidian
everywhere, because they are part of its link syntax. A note named `Plan: today?.md`
made on a Mac cannot exist under that name on an Android phone. So before a file is
recorded, each such character is replaced by a look-alike Unicode character (`:` by
`꞉`, `?` by `？`, …) and the file is renamed in the vault. GitHub only receives the
safe name.

**Both commands do it, and only for files that sync.** A file `.gitignore` keeps out
of sync never travels, and renaming it would only make Obsidian rewrite the links to
it. The full Commit renames inside the scan, right after listing, every synchronized
file whose path needs it, synchronized dot-paths included, and then lists the vault
once more (§3.4). Commit active file renames its one file.

A file in Obsidian's file list is renamed through Obsidian's own rename, which also
rewrites the links to it in other notes. A dot-path is renamed plainly: Obsidian does
not list it, and nothing links to it.

**A safe name that is already taken** gets the first free number in brackets before
the extension — `Plan꞉ today？ (2).md` — and a warning in the log.

**A forbidden character in a folder's name.** The safe path then lies in a folder
that does not exist yet: `Q?/a.md` becomes `Q？/a.md`. Obsidian's rename makes no
folder (read from its 1.14.5 code), so the Commit creates the safe folder first, part
by part, and then moves the file. Only files that sync move, one at a time as the
Commit meets them; a file `.gitignore` keeps out of sync stays in the old folder,
under the rule that names it. Then each enclosing folder whose path holds a forbidden
character is removed, from the bottom up, if it is there and completely empty —
hidden files and links included: for `Q?/B/a.md`, first `Q?/B`, then `Q?`. A folder that still
holds anything stays. Commit active file moves only its own file; the rest of the
folder follows with the next full Commit.

**The other direction.** A forbidden name can also arrive from GitHub, made with git
or on GitHub's web page. The drain writes the file under its safe name and keeps the
forbidden name in the baseline, so the next Commit records the deletion of the old
name and the addition of the new one, and GitHub receives the rename (chapter 4).

## 3.6 What exactly is recorded

### Canonical text

The same note can reach a device with different line endings or a byte-order mark,
depending on the editor or platform that last wrote it — the same text with other
bytes, which every fingerprint reads as an edit. The setting *Auto-canonicalize text
files* (off by default) brings text into one form on disk and in the repository: line
endings LF, no byte-order mark, a final newline if the file is not empty. It applies
to text files, by extension, outside Obsidian's settings folder, and only to bytes
that are valid UTF-8: a `.csv` saved in an old Windows code page is recorded byte for
byte, never through a decoding that would damage it. The drain writes received files
in the same form (chapter 4, §4.11).

The scan and the batch writer use the same transformation and the same setting, so
the fingerprint the scan proved is the one the batch names.

**A file not yet canonical on disk is a change**, even when its canonical form equals
its reference, because the canonical form belongs on disk too. The scan never
rewrites a file's content. Such a file goes to the writer without a fingerprint, and
the writer rewrites it with the crash-safe write (chapter 6, §6.3) — in place for a
note of up to 256 KiB that is in Obsidian's file list, so an open tab keeps its cursor
— logs a warning, and records the canonical bytes. The batch records the file's time
as it was before that rewrite, the time of the person's edit — except after a fold
that backs off at the 100-file limit (§3.8): the fold has already rewritten the file,
and the new batch written next records the rewrite's time (read from the code).

When the drain writes a received text file in canonical form while GitHub holds it in
another form, the baseline still names GitHub's version. The next Commit records the
canonical version once; that one commit brings GitHub's copy into the same form. The
drain accepts both forms as the version it wrote, so this never becomes a conflict
(chapter 4, §4.11).

### A note that suddenly became empty

A lost write — a power loss, a phone's storage failing — can leave a note of zero
bytes, which recorded as an edit would empty the note on every device. So before the
batches are written, every change that makes a file empty is checked. The guard
looks at the version the Commit compared the file with (§3.3): the newest one in the
queue, else the conflict branch's while a conflict is in force, else the baseline.
When that version is not empty and the file is not a `.gitkeep`, the Commit puts it
back instead of recording the change: from the sync store if it is there (its
fingerprint checked), else from GitHub — one more request. It writes the version with
the crash-safe write, drops the change, logs a warning, and tells the person:
`"ideas.md" suddenly became empty — restored its last committed version.` If neither
source can give the version — offline, say — the empty file is recorded as the
change, and only a warning is logged; an older version is never put back instead.

The guard cannot tell a lost write from a person emptying a note on purpose. A note
never recorded and a note last recorded empty pass through. To empty a note on
purpose, delete it and Commit, then create the empty note: the version the Commit
compares it with is then "deleted", and nothing is put back.

### Files too large for GitHub

GitHub's API refuses a file of 40 MiB or more (measured; §0.8). A file over
40 000 000 bytes — just under that — is therefore left out by its size, before it is
read; reading a 200 MB video on every Commit would cost half a minute each time. It
counts as seen, so a file that grew past the limit is not taken for deleted, and
GitHub keeps its last version. The size is checked after the `.gitignore` rules, so
adding the file to `.gitignore` ends the matter. Commit active file does the same for
its file. What the person is told is in §3.11.

### Special files

- **Conflict copies are never recorded:** their names put them out of sync, in both
  directions (chapter 5, §5.4).
- **`.gitkeep` files in ordinary folders** are not the scan's. Folder events, the
  start-up scan and the drain add folders to a list of folders to look at again; the
  full Commit's `.gitkeep` step goes through that list, decides which folders need a
  `.gitkeep` (§2.11), writes an empty one where it is missing — only if the folder
  is still there; otherwise the folder stays on the list — and adds the results as
  ordinary additions, updates and deletions. A Commit that fails at any point after
  this, even after some of its batches were written, or that is stopped between two
  batches, puts the list back as it was. A `.gitkeep` is always recorded empty: text
  put into one is cut away with a warning. Commit active file has no `.gitkeep` step.
- **`.gitignore` files** are ordinary files to the scan. A restore in step 2 that
  rewrites one moves its time, so the scan reads it.
- **A plugin update held back** for an older Obsidian (chapter 7) makes that plugin's
  files invisible to the Commit, as to the drain.

## 3.7 Batches

A batch is the unit the drain sends as one commit and the unit a stop can cost. This
section says what one holds; §3.8 how one is written.

### What a batch holds

Chapter 1 describes the batch (§1.5.3): a folder in the queue whose metafile lists up
to 100 files with path, fingerprint, size and time, plus the moment of the Commit; the
content is in the sync store. This chapter adds three details:

- The size is the length of the bytes recorded — the canonical bytes, if the file was
  canonicalized — never of the raw file. The repair compares a vault file's size with
  it (§3.9).
- A deletion has no fingerprint, size or time; it carries the fingerprint of the
  file's last content if the Deleted bin kept a copy.
- What a drain has already uploaded for a batch is kept in a file of its own, because
  the repair may rewrite the metafile (chapter 6, §6.3).

### Order and date

A batch's name, its *id*, is the moment of the Commit in UTC to the millisecond — 17
digits, so sorting the names sorts the batches in time. The queue's order is the
order of the ids: the drain sends the oldest first, and the Commit's "newest version
in the queue" and the last batch a fold looks at (§3.8) are the highest id.

**An id is never below the last one in the queue.** If the device's clock moved back
while batches wait, a new batch still gets an id one millisecond above the last.
Otherwise it would sort before older batches, the drain would send the newer version
first, and the older batch would then write over it on GitHub.

The moment the batch records is the device's clock, unchanged by that correction. It
becomes the GitHub commit's date, in the message — `Sync at 2026-11-05
10:31:07.123+02:00 (laptop)` — and as git's author and committer date. GitHub thus
shows when the change was recorded, not when it was sent, perhaps days later; the
newest-edit rule of Obsidian's settings folder (chapter 4, §4.3) and the time in a
conflict copy's name (chapter 5, §5.4) use this moment too. A batch that later Commits
were folded into keeps its id and moment, so its commit carries the first one's date.

### At most 100 files

A Commit with more changes writes several batches, 100 files each, the last one
holding the rest. A batch is one GitHub commit, and small batches keep the work a stop
costs small and give the progress display its steps. They free no space in the sync
store while a drain runs: the drain journal names every version the drain has sent
until the drain ends, so the sweep keeps them until then, after a stop too (chapter 1,
§1.5.3). The price: the first Sync of a 20 000-file vault makes 200 commits.

### Content in the sync store

Until a drain has sent it, the sync store's copy of a recorded version is the only
one: that is why it is a store and not a cache (chapter 1, §1.5.3). The Commit writes
each new version under its fingerprint, and does not write a version that is already
there. A version is written straight to its name: a copy cut short by a power loss is
caught when the drain first reads it and checks its fingerprint (chapter 6, §6.3).

The sync store is cleaned by a sweep that keeps what some record names. A version the
Commit has stored but no batch names yet is protected by a pin — a mark in memory —
until the Commit ends, however it ends (chapter 1, §1.5.3; the details in §3.14.1).
The Commit itself never sweeps: sweeps run at the start of every drain, at its end
when it ends normally, at the plugin's start and when a History tab closes.

## 3.8 Writing a batch

The writer's job is to put a batch into the queue so that a drain can never take it
half-written, and so that a stop at any point leaves something the next start can
repair.

### A new batch, step by step

1. **The entries.** A change that arrives with a fingerprint — stage 2 proved and
   stored it — becomes an entry with no read. A deletion becomes an entry as in §3.7.
   A change without a fingerprint — a note that owes its canonical form, a `.gitkeep`
   — is read now, rewritten in the vault if needed, and fingerprinted; if its file is
   gone by then, it is left out with a warning, and the next Commit records the
   deletion. There is one entry per path; a later change of a path replaces an earlier
   one.
2. **No entry, no batch.**
3. **The folder is made outside the queue**, in `push-queue-staging/<id>/`, with the
   Commit's marker `.attempted-commit` already in it, and moved into the queue with
   one rename. A drain therefore never sees a batch without its marker (§3.9).
4. **The metafile**, written whole with a plain write; the marker covers it.
5. **The Deleted bin lets go** of the deletions the metafile now names: from now on
   the queue keeps those copies from the sweep. The sweep reads the bin's records
   before the queue (chapter 6, §6.3), so in this order it always sees at least one of
   the two.
6. **The contents.** Each version an entry names is made sure to be in the store. A
   version stage 2 stored is there, and nothing is read. Any other — a change that
   arrived without a fingerprint — is read a second time, brought into canonical form
   without a rewrite, and stored only if it still has the recorded fingerprint. If the
   person edited the file between the two reads, storing its new bytes under the old
   fingerprint would corrupt the store; the entry is dropped instead, the metafile
   rewritten with the crash-safe write, and the next Commit records the file.
7. **The marker comes down.** The batch is complete, and a drain may take it.

The metafile comes before the contents, so a stop at any point leaves a list of what
should be there for the repair to check (chapter 6, §6.5). The writer handles one file
at a time.

### What is counted

"Committed N files" counts what made it into a batch, deletions and `.gitkeep` files
included; the log's "committed" line lists exactly those paths. A change without a
fingerprint that was gone at step 1, or dropped at step 6, is not counted. A change
proven in stage 2 is recorded even if its file vanished right afterwards; the next
Commit records the deletion. When nothing made it into a batch, the person reads
"Nothing to commit".

### Taking a batch out of the queue

A batch sometimes has to leave the queue before a drain sends it: when every entry
of a new batch was dropped at step 6 (a deletion is never dropped), or when the
repair discards a batch it cannot read (§3.9). The drain removes a batch it has sent
the same way. A batch leaves the queue in one step:

1. the staging folder is made, if it is missing;
2. a leftover `push-queue-staging/<id>.removed/` from an earlier stop is removed, if
   it is there;
3. the batch folder, its markers still in it, is renamed to that name — from this
   moment the queue no longer holds it;
4. the folder is removed there. If that fails, the next start's repair removes it.

A batch is never taken apart where it stands. Obsidian's removal of a folder on the
computer goes entry by entry (read from its 1.14.5 code), and a drain waiting on the
batch could see the marker gone while the folder still stood, take the batch, and lose
it under its own mark. A drain whose batch left the queue while it waited takes the
next one (§3.9).

### Folding into the last batch

The setting *Consolidate commits into one (if possible)* is off by default: each
Commit with changes makes its own batches, and each becomes its own commit, so every
commit the person caused stays in the repository (§0.4). When it is on, a Commit
first tries to *fold* all its changes into the last batch in the queue, so a run of
Commits made offline becomes one commit.

- **Only the last batch, and only while no drain has taken it** (the marker sequence
  is in §3.9). If a drain has taken it, or the folder vanished, the Commit writes new
  batches instead.
- **All or nothing.** If the fold would grow the batch past 100 files, or the batch's
  metafile cannot be read, the Commit takes its marker down and writes new batches.
  It never repairs a damaged batch itself; that is the repair's job (§3.9).
- **A path the batch already holds is replaced in place**, with the new entry and its
  new time; new paths are added at the end.
- **The metafile is rewritten with the crash-safe write**, so a stop inside leaves a
  whole old or whole new metafile for the repair to put back (chapter 6, §6.5).
- Then, as for a new batch, the Deleted bin lets go, the contents are made sure, and
  the marker comes down. If the fold leaves the batch with nothing in it, the batch is
  taken out of the queue as above.

A fold has one limit of its own: an entry dropped at step 6 may have replaced the
entry of the same file that an earlier Commit recorded and counted. That file then
leaves the queue with it until the next Commit records it as it then is (§3.12).

### Folders the Commit relies on

A write that meets a missing folder would fail the whole Commit. Obsidian makes no
folder for a write and refuses to remove what is not there (read from its 1.14.5 code
on the computer; the phone is treated alike, inferred). So the Commit makes or checks
every folder it writes into: the sync store's folder and the
statistics file's folder are made before the first write; the queue and staging
folders before a new batch; the staging folder before a batch is taken out; the safe
folder of a renamed file before the rename (§3.5). It never makes a `.gitkeep`'s
folder (§3.6), and it removes a marker on the last batch only if it is there. A last
batch that vanished before the Commit's marker could be written sends the Commit to
new batches (§3.9).

## 3.9 The Commit beside the drain

The person must be able to commit while a drain runs — a drain on a slow phone
connection can take minutes — and a Commit must never wait for the network. So the
two run side by side, and neither holds a lock while it waits for the other.

### Where they meet

This is the complete list of what a Commit and a drain share:

- **The queue**, at three moments: a batch being born, the last batch when it is also
  the first one (a fold against the drain taking it), and a batch that leaves the
  queue while the drain waits on it. The markers below decide each.
- **The sync store**: one lock, held while one version is stored or removed, and the
  Commit's pins, which the drain's sweep respects (§3.7).
- **The baselines**: one store whose operations run strictly one after another
  (chapter 1, §1.7.2), and the Commit's conditional refresh (§3.3).
- **The progress log**: no replay while a drain runs; a drain that starts during a
  replay waits for it (§3.2).
- **The `.gitignore` rules**, read as they are at each question by both (§3.4).
- **`.gitkeep` files a drain is removing at that moment**: the Commit's `.gitkeep`
  step leaves those folders for the next Commit.
- **The cancel signal**: cancelling a drain also stops the Commit's fingerprints in
  the background thread (§3.10).

None of these is held across a network request, and only the markers outlive a
restart.

### Two markers

Each batch folder can hold two marker files (chapter 1, §1.5.7):

- `.attempted-commit` — a Commit is writing this batch, new or folded into. It comes
  down when the write ends.
- `.attempted` — a drain has taken (*claimed*) this batch. It is never taken down; it
  leaves with the batch. A drain that crashed leaves it behind: the next drain claims
  the same batch again, and a Commit treats the batch as claimed and writes a new one
  instead of folding — the cost is one fold, not a batch. The start-up repair of
  unfinished batches (below) does not touch it.

A drain takes the oldest batch like this:

1. If the batch has `.attempted-commit`, wait until it goes, looking every 300 ms,
   with a warning in the log after 5 seconds. After 30 seconds, give up and take
   nothing from the queue this time; the next drain tries again. If the batch left
   the queue meanwhile, start again with the next batch.
2. Write `.attempted`. If the folder is gone, start again with the next batch.
3. Look again for `.attempted-commit`. If a Commit raised it between steps 1 and 2,
   wait as in step 1.
4. Read the metafile. If it cannot be read, the batch goes to the repair (below).

A Commit folds like this:

1. Write `.attempted-commit` on the last batch. If the folder is gone, write new
   batches instead.
2. Look for `.attempted`. If it is there, take the own marker down and write new
   batches instead.
3. Fold (§3.8), and take the marker down.

Each side writes its own marker before it looks for the other's, so they can never
both go ahead: at least one sees the other's marker. The drain waits but never skips
to a later batch, which would send a newer version before an older one. The Commit
never waits: it touches only a batch it is creating and the last batch while no drain
has claimed it. Only the Commit adds batches. A new batch enters the queue with its
marker already up (§3.8), so the drain never sees one half-made.

A drain never writes its marker into a batch folder that is gone: Obsidian refuses
that write on the computer (read from its 1.14.5 code), and almost certainly on the
phone (inferred, not tried on a device).

Together, these rules make the drain take whole batches (I4): a batch is either not
in the queue, or in it with the Commit's marker up — and then the drain waits — or in
it and complete.

### A Commit that fails while writing a batch

A new batch is in the queue from step 3 of §3.8 on, and a fold raises its marker on
the last batch first. Only a failure after that leaves a batch with the Commit's
marker up: a write error — a full disk, an input/output error — or the cancel signal
stopping a fingerprint, during the writer's second read of a new batch or anywhere in
a fold. A failure in the scan, or while the entries of a new batch are built, leaves
no batch behind (read from the code).

After any failed Commit, the same Commit runs the start-up repair at once (chapter 6,
§6.4, step 7), before it reports the error:

- a metafile caught in the middle of its crash-safe rewrite is put back whole;
- a metafile that cannot be read means nothing in the folder can be trusted: the batch
  is taken out of the queue (§3.8), with a warning;
- each version the metafile names that is missing from the store is copied again from
  the vault, if the file there still has the recorded size and then the recorded
  fingerprint — a different size proves the copy impossible without reading the file;
  an entry that cannot be repaired is dropped;
- the marker comes down.

During a session the repair removes from the staging folder only a new batch the
failed Commit left there, never a batch a drain is taking out at that moment. Without
the repair, every drain would wait 30 seconds on that batch, and take nothing behind
it, until the next start. A repair can leave a batch with no entries; the drain makes
no commit for it and removes it (read from the code). What every stop leaves on disk
is in chapter 6, §6.5.

## 3.10 One Commit at a time, and stopping one

### One Commit at a time

Two Commits at once would scan the same vault, record the same changes twice and
fold into the same batch. So only one runs. A request that arrives while one runs — a
second click, the timer, the Commit inside a Sync — does not start a second one: it
rings a *bell* and returns at once. When the running Commit ends, it runs once more if
the bell rang, however often it rang. The bell is cleared before each run, so a
request during the run is never lost. If the requests asked for different things —
one file and another, or one file and all files — the extra run is a full Commit. An
error ends the Commit; it never restarts itself (I6).

When a Sync's Commit only rings the bell of a standalone Commit — one started on its own,
not as part of a Sync (§3.11) — that is running, the
Sync goes on to its drain at once. The drain takes the batches that are complete,
waits on one being written (§3.9), and takes batches that become complete while it
runs; an edit the extra run records after the drain has finished waits for the next
Sync (read from the code).

A standalone Commit may run while a drain runs; §3.9 is what makes that safe. A Sync
and a drain on its own exclude each other: one guard, checked and set in one step. A
second Sync request is "busy": a person who clicked sees the window described below,
and an automatic run skips quietly. There is no pause between a Sync's Commit and its
drain: the markers, not a delay, keep the drain from taking a batch being written.

### Stopping a Commit

The person has no Cancel for a Commit started on its own. A Commit stops only for
these reasons, and ends as "cancelled", not "failed" — nothing is shown as an error,
and whatever it did not record, the next Commit finds:

- **Cancel of a Sync in its commit part.** A second click on Sync while a Sync runs
  opens a window with [Cancel sync] and [Keep going]. [Cancel sync] stops the scan
  before its next file and the writing before the fold and before its next new batch,
  and the Sync ends cancelled without starting its drain. The *Cancel sync* command and the Settings
  button *Stop sync* act only on a running drain.
- **A Reset.** While a Reset runs, no Commit starts, a running scan stops before its
  next file, a bell rung before the Reset is not run, and a Sync in its commit part
  does not go on to its drain. The Reset wipes `.runtime/` only when no Commit is in
  progress (chapter 6, §6.7).
- **The plugin turned off, reloaded or updated.** Obsidian starts the new instance of
  the plugin without waiting for the old one to stop (chapter 6, §6.7). The old
  instance's scan stops before its next file, and its writes are refused. The new
  instance's start waits until a batch write of the old one has ended, however it
  ends, so that its start-up repair finds the marker that write may have left.
- **The cancel signal.** Cancelling a running drain — from the window above, the
  command or the Settings button — also stops every fingerprint of 100 KiB or more
  being computed in the background thread at that moment, a standalone Commit's
  included, in its scan or in its writer. That Commit ends as cancelled; only a stop
  during the writer's second read or in a fold leaves a batch for the repair (§3.9).

Commit active file has no stop inside its scan — it reads one file — and stops before
writing its batch. With *Consolidate commits* on, the same stop check runs before the
fold: a stop that arrives after the scan leaves the last batch as it was.

## 3.11 What the person sees

Chapter 9 describes the notice as a whole; this is the Commit's part. The person
should see that the click registered and, for a long Commit, that it is moving —
without lines that only blink.

**One notice, in sections.** A Sync shows one notice, with the Commit's line above the
drain's lines.

**A line only when it will be read.** Each of the Commit's lines appears at the start
of its phase, and only if that phase is forecast to take longer than 1.5 seconds —
about the time it takes to read it. The forecast comes from measurements of earlier
Commits (§3.14.1).

- **At the start**: "Committing…", if listing the dot-folders took longer than that
  last time.
- **After stage 1**: "Checking N of M files", where M is the number of files to read
  plus the number of deletions (§3.4). It appears if reading, fingerprinting and
  storing those files is forecast to take more than 1.5 seconds, or if one of those
  three has never been measured. N grows by one for each file read, whatever the
  outcome, and by the deletions as the batches are written, so it ends at M.
- **With no measurements at all** — the first Commit after installing the plugin or
  after a Reset — "Checking all files…" appears at once, unless Obsidian's file list
  holds fewer than 50 files; such a Commit is over in milliseconds. After stage 1 the
  counter replaces it only for more than 500 files or more than 100 MiB; otherwise
  "Checking all files…" stays until the result.
- **Commit active file** shows no line until its result.

**The result.**

- A Commit started on its own ends with "Committed N files" (N as counted in §3.8)
  for a second, or "Nothing to commit" — even when older batches still wait: it speaks
  for this Commit only.
- Inside a Sync there is no "Committed N files": the Sync's summary says what was
  sent. "Nothing to commit" appears only when the queue is empty too, and stays (at
  most 10 seconds) until the drain's summary or counters replace it. With batches
  queued it is not shown: "Nothing to commit" next to "Sync done — 5 sent" would
  contradict it.
- A Sync shows its own progress only if it is still running two seconds after the
  click. A standalone Commit never starts that clock, so a drain started right after
  it keeps its own short delay.
- The status bar's `↑ N` — the batches waiting to be sent — is updated after every
  Commit that found changes.

**When a Commit cannot run or fails:**

| Case | A Commit started on its own (either command) | Inside a Sync |
|---|---|---|
| A first Commit, no network | "Commit waits for GitHub: initial commit" | "Sync failed: network error" |
| A repository GitHub does not know | "Commit waits for GitHub: unknown repo. See Settings for details" | "Sync failed - unknown repo. See Settings for details" |
| Plugin data damaged | "Plugin data damaged. Please open Settings and press [Reset] to recreate all needed data." | the same |
| Any other failure | "Commit failed:" with the error | "Sync failed - see Settings" (network and request-limit failures have their own words, chapter 4, §4.12) |

Commit active file also says "No active file to commit", "File is in git-ignore
list" (§3.2) and "Sync plugin not configured".

**Files too large for GitHub** (§3.6) are named in a notice, one per file — `File "…"
is too large for the repo (… MB, max 40 MB). Add it to .gitignore (Settings).` — on
every Commit or Sync the person starts, and at the start-up sync. While a periodic
Sync — one the interval timer starts — runs, no Commit shows them: the quiet holds for the whole periodic Sync, its
drain included, and for any standalone Commit during it; a periodic Sync that starts
during a Commit silences the rest of that Commit's notices. The log names each file
once per session.

**In the log**, every Commit that finishes writes one line with where its time went;
a failed or cancelled one writes none. A Commit that recorded anything writes one more
line listing each change by kind and path.

## 3.12 Errors, limits and accepted risks

A Commit ends in one of these ways (the words are in §3.11):

| End | Cause |
|---|---|
| recorded | At least one change made it into a batch. |
| nothing | No change, or every change was left out or dropped (§3.8). |
| cancelled | Cancel of a Sync in its commit part, a Reset, the plugin turned off or reloaded, the cancel signal (§3.10). |
| waits for GitHub | A first Commit that could not get the repository confirmed (§3.2). |
| refused | Plugin data damaged; a different repository than the recorded one (§3.2). |
| failed | A write error, a read error other than a vanished file, the rules not restored (§3.2). The repair of §3.9 has run; a Sync whose Commit failed does not start its drain. |

Limits and accepted risks:

- **Commit active file records only its file** (§3.2), and a rename leaves both names
  on GitHub until the next full Commit.
- **A fold can take an earlier Commit's file out of the queue** (§3.8). The earlier
  version never reaches GitHub; nothing in the vault is lost.
- **A full disk has no design of its own.** It is a write error like any other. In the
  scan or while the entries of a new batch are built, the Commit fails before any
  batch exists. Later, the repair of §3.9 runs — but its copy from the vault writes into the
  store as well and can fail on the same full disk. That failure is only logged; the
  marker stays up, and every drain waits 30 seconds on that batch and takes nothing
  from the queue until a later failed Commit or the next start repairs it. Inferred
  from the code; not tested with a full disk.
- **A note cut off by a failing disk** while the plugin runs is recorded as an edit by
  a Commit made before the next start repairs it (chapter 6, §6.9).
- **Emptying a note on purpose needs a Sync in between** (§3.6).
- **A change that keeps a file's size and time exactly** is missed until one of them
  moves (§3.3).
- **Rules that cannot be restored stop every Commit** (§3.2). Read from the code; the
  only test of this failure pins the drain's side.
- **Too-large notices are silenced during a periodic Sync** (§3.11), also for a
  Commit the person started.
- **Commit dates follow the device's clock.** After the clock moved back, the queue's
  order stays right (§3.7), but the dates GitHub shows can run backwards (inferred). A
  folded batch carries its first Commit's date.
- **A Commit with a narrower set than a drain's that ran during its scan** (§3.4). A
  drain that started after the person opted a dot-folder in records the files it pulls
  there; a Commit that started before forgets those records, since by its own set the
  files are not synchronized. Nothing is recorded as deleted. The next Commit records
  the files as new and sends their unchanged content once more; if another device
  changed one before that, the drain finds two versions and no common base — a
  conflict, never a loss (chapter 4, §4.3, row 5; inferred from the code — the test on
  real GitHub covers only the unchanged case).
- **A file that leaves the synchronized set and comes back has no baseline** (§3.4)
  — a `.gitignore` rule added and removed again, say. The next Commit records it as
  new and sends its unchanged content once more; if another device changed it in
  between, the drain finds two versions and no common base — a conflict, never a loss
  (chapter 4, §4.3, row 5; inferred from the code — the integration test I10 on real
  GitHub, `settings-lifecycle/I10-sync-configs-on-mid-commit`, covers only the unchanged case). Inside the settings folder — *Sync configs*
  turned off and on again — there is no conflict: with no base, the repository's
  version wins (chapter 4, §4.3, "Obsidian's settings folder"), and the local version
  is replaced, with a warning in the log. The baseline goes only with a Commit that
  runs while the file is outside the set; with no Commit in between, the file keeps it
  and a local edit is simply sent. The integration test I11 on real GitHub,
  `settings-lifecycle/I11-sync-configs-back-on-repository-wins`, runs both cases for
  the settings folder.
- **A stopped scan leaves small traces** (§3.4), which the next scan and sweep clear.
- **The counter has three cosmetic gaps.** A fold does not advance it by the
  deletions it records. The extra run after a bell does not repeat the opening line.
  And a second request that only rings the bell still reports a start and an end to
  the notice: it resets the counter's state and takes the running Commit's counter
  line down, so later "Checking N of M files" updates are not shown until the result
  line (read from the code). Appearance only.

## 3.13 Which part keeps which promise

| Promise (§0.7) | Kept by |
|---|---|
| **I1** — no local change is lost silently | The Commit never moves a baseline to a new version, so what it did not record is found again (§3.1); the newest queued version is the reference, so a revert is recorded (§3.3); deletions are found from the baselines and the queue (§3.4); the bytes stored are the bytes fingerprinted (§3.4); a dropped entry or an emptied batch is recorded by the next Commit (§3.8); a failed batch write is repaired at once (§3.9). Limits: a fold's dropped entry, a full disk (§3.12). |
| **I2** — no remote change is overwritten silently | The Commit sends nothing. Its ids keep the queue in the order of recording, so an older batch never follows a newer one onto GitHub (§3.7); a queued deletion is a version, so a note put back is not deleted (§3.3); the refresh never writes an older baseline over a drain's (§3.3); an empty note is put back instead of sent (§3.6). |
| **I3** — synchronization settles | An edit and a deletion are recorded once, not on every Commit (§3.3, §3.4); after a drain each touched file is read once and then trusted again (§3.3) — a file whose conflict is in force is read on every Commit; every skip is looked at again (§3.4). |
| **I4** — a batch is all-or-nothing for the drain | A batch enters the queue with its marker up and is released only when complete; the drain waits on a marked batch and never skips; a batch leaves the queue in one step (§3.8, §3.9). |
| **I5** — the bookkeeping stays consistent | The repository is checked before the replay; the replay runs before the scan and never beside a drain (§3.2); the refresh of size and time is conditional (§3.3). |
| **I6** — nothing retries forever | A Commit never restarts itself after an error, and a bell adds one run however often it rang (§3.10); a first Commit asks GitHub once (§3.2); the drain gives up on a marker after 30 seconds (§3.9). |
| **I7** — a crash after any batch is harmless | Each write of a Commit is crash-safe, covered by the batch's marker, or harmless when cut short: a store copy is checked by its fingerprint before use, a damaged statistics file reads as "no measurements", an empty `.gitkeep` is written again. Chapter 6, §6.5 goes through every stop. |

---

## 3.14 Implementation notes

### 3.14.1 Where the code is

| Part | Code |
|---|---|
| The commands, the checks before a Commit, the notices | `src/main.ts`: `commit()`, `commitFile()`, `connectionGate`, `gitignoreGate` (`ANALYSIS_QUIET_MS` = 3000), `queuedForReload`; `reportCommitStarted`, `reportCommitPlan`, `reportCommitChecked`, `reportCommitDone`, `reportNothingToCommit`, `reportTooLarge` (`tooLargeQuiet`), the `onZeroByteRestored` notice; constants `COMMIT_FORECAST_MS` (1500), `NO_STATS_COUNTER_MIN_FILES` (500), `NO_STATS_COUNTER_MIN_BYTES` (100 MiB), `NO_STATS_LINE_MIN_VISIBLE_FILES` (50), `NOTHING_TO_COMMIT_IN_SYNC_MS` (10 000). Texts: `src/sync-progress-model.ts` (`commitWaitsNoticeText`, `syncFailedNoticeText`, `checkingNoticeText`, `commitDoneNoticeText`) |
| One Commit at a time; the steps | `src/sync2/sync2-manager.ts`: `commitOnly`, `commitFile`, `runCommitPass`, `runCommitPassInner` (the bell), `doOneCommitPass`, `commitWithGitkeeps`, `replayProgressLog`, `reconcileRemoteIdentity`, `confirmRepository`, `hasRepoState`, `holdForReset`, `commitShouldStop`, `claimSync`, `fireQueueDepth`, `logCommitTiming` |
| Forbidden names | `sanitizeOne`, `removeEmptiedFolders` (manager); `sanitizeFilename`, `needsSanitization`, `freeNameFor` (`src/sync2/cross-platform.ts`); `ensureParentDir` (`src/sync2/vault-file-reader.ts`) |
| The scan | `ChangeDetector` (`src/sync2/change-detector.ts`): `findChanges` → `scan` → `enumerate`, `renameForbiddenNames`, `planFor`, `checkOne`, `changeForGone`, `deletionAlreadyRecorded`, `hashCandidate`, `storeProven`, `readBinaryOrSkip`; `beginScan` / `endScan` (one opted-in set and the two settings per operation, `ScanScope`); one file: `findChangeForPath` → `changeForPath`; `MAX_SYNC_FILE_BYTES` (40 000 000) |
| The references | the queue: `buildQueueShaIndex` (`src/sync2/queue-sha-index.ts`), served by the manager's `peekLatestPathSha` and `queuedPaths`; the conflict branch: `ConflictAnalyzer.conflictBaseShaFor` (`src/sync2/conflict-analyzer.ts`) |
| Refresh of size and time | `FileBaselinesStore.refreshStatsIfUnchanged` (`src/sync2/file-baselines.ts`) |
| Canonical form | `canonicalizeForPath`, `shouldCanonicalize` (`src/sync2/text-normalize.ts`). The detector and the writer must be given the same setting getter (`main.ts` passes one); their defaults when none is given differ — off in the detector, on in the writer — and only tests rely on them |
| Fingerprints | `WorkerClient.hashGitBlob` (`src/worker/worker-client.ts`, `SHA_WORKER_THRESHOLD` = 100 KiB; `cancelCpuJobs` on the cancel signal); SHA-1 in WebAssembly in `src/worker/cpu-worker.ts` |
| Empty-note guard | `applyZeroByteRestoreGuard` (manager), the version from `lastRecordedSha` (detector) |
| `.gitkeep` step | `gitkeepPhase`, `ordinaryGitkeepRecords` (manager), `planGitkeeps` (`src/sync2/gitkeep-plan.ts`), `FolderJournal` |
| Writing batches | `BatchWriter` (`src/sync2/batch-writer.ts`): `writeBatch` → `writeNewBatch`, `consolidateIntoTail` → `foldIntoTail`, `buildEntries`, `snapshotEntry`, `readCanonicalBytes`, `writeBlobs`, `releaseHandedOff`, `allocateUniqueId`; `MAX_BATCH_ENTRIES` (100); ids in `src/sync2/timestamp-id.ts`; the format in `src/sync2/batch-metafile.ts` |
| Claim, repair, taking out | `BatchClaimer` (`src/sync2/get-batch.ts`): `getBatch`, `waitForCommitMarker` (300 ms / 5 s / 30 s), `recoverStaleCommitClaims` (`duringSession` for the repair after a failed Commit), `repairDir`, `restoreMetaFromStaging`; `takeBatchOutOfQueue` |
| The sync store | `SyncStore` (`src/sync2/sync-store.ts`): `retain`, `releaseOwner`, `PIN_OWNER_COMMIT`, `saveBlobToSyncStore` |
| Two instances of the plugin | `src/sync2/live-drains.ts`: `enterBatchWrite` / `leaveBatchWrite`, `isRetiredCopy`, `refuseIfRetired`, `untilPreviousCopyStopped` |
| Statistics | `CommitStats` (`src/sync2/commit-stats.ts`) |
| Commit message | `formatSyncMessage` (`src/sync2/commit-message.ts`), built by the drain from the batch's `createdAt` |

**Pins and the store's lock.** Every version the Commit stores or reuses goes through
`retain(owner, sha, produce)`: under the store's one lock it pins the version for its
owner (`commit`), and writes it only if it is missing. The sweep lists the store,
collects every reference, then removes unreferenced versions one at a time under the
same lock, skipping pinned ones; a pin released while a sweep runs keeps protecting
until that sweep ends. The Commit releases its pins (`releaseOwner`) when each pass
ends, however it ends. Chapter 6, §6.3 has the sweep's order of sources.

**The forecast.** `commit-stats.json` keeps, for reading, fingerprinting and writing
into the store, the largest and the smallest file ever timed; the line through the two
points gives a fixed cost per file and a cost per byte. It also keeps the last
dot-folder listing (entries and time), rewritten when either moves by more than a
fifth. Every timed read, fingerprint and store write records — the drain's store
writes included — but the file is written only after a Commit pass, so the drain's
measurements wait in memory for the next Commit. Plain write; a damaged file reads as
"no measurements"; a Reset deletes it.

**The timing line** (`Sync2 commit pass timing`) is written where a pass ends with
nothing to commit and where it ends after writing; a failed or cancelled pass writes
none. Its phases: `identityMs`, `enforceMs`, `conflictsMs` (the replay included),
`sanitizeMs` (the one-file command's rename; the full Commit renames inside
`detectMs`), `queueIndexMs`, `detectMs`, `gitkeepMs` (when there were folders to look
at), and — only when there were changes — `zeroByteGuardMs` and `writeBatchesMs`. A
full Commit adds the scan's breakdown and the statistics summary.

### 3.14.2 Names in the code and in this chapter

| This chapter | Code |
|---|---|
| a Commit; the full Commit; Commit active file | a commit pass; `commitOnly()`; `commitFile(path)` (commands `commit-all`, `commit-file`) |
| the bell | `restartCommit`, `bellTarget` |
| the reference | `queuedSha ?? conflictRef`, `queuedSha ?? baselineSha` in `checkOne` |
| a queued deletion as a version | `DELETED_SHA_HASH`, answered by the queue index |
| the shortcut | the stat short-circuit, in `planFor` |
| stage 1; the deletions; stage 2 | pass 1; pass 2; the check |
| a change without a fingerprint | a sha-less `FileChange` |
| folding; *Consolidate commits* | consolidation; setting `consolidateCommits`, manager dep `accumulateOfflineSyncs` |
| the list of folders to look at again | the folder journal (`FolderJournal`) |
| the empty-note guard | the zero-byte guard |
| an instance of the plugin; old / new | a plugin copy; retired / current |
| taking a batch out of the queue | `takeBatchOutOfQueue`, to `push-queue-staging/<id>.removed/` |
| labels in comments, tests and commit messages | R3a — one Commit at a time, the bell (§3.10); R3b — the two markers (§3.9); §40 — the queue as the reference (§3.3); §26 — the conflict branch as the reference (§3.3); H6 — the repair after a failed batch write (§3.9); H7 — the conditional refresh (§3.3); H15 b — the Reset's hold (§3.10) |

### 3.14.3 Tests

- **"Changed?"** `tests/sync2/change-detector.test.ts`: the shortcut, the queue and the
  conflict branch as references, "the stat shortcut and the queue", "a deletion
  already in the queue" (also a new file committed and then deleted, and two Commits
  over the real queue keeping the Deleted-bin reference), "Commit current file decides
  like the full Commit", the conditional refresh, a vanished file, an unfinished walk,
  the plan before any read, the size limit, storing at fingerprinting; "scope belongs
  to the OPERATION" (each operation's own set, a drain starting mid-scan with a wider
  one); "the two settings belong to the OPERATION too" (*Sync configs* turned back on
  mid-scan, each setting kept both ways, no scope reading the setting of the moment).
  `tests/sync2/queue-sha-index.test.ts`: the newest batch wins; a queued deletion
  answers "deleted".
- **Both commands side by side.** `tests/sync2/commit-commands-paired.test.ts` runs
  both commands through the whole manager over sixteen scenarios — edits, deletions,
  new files, reverts, queued deletions, a file in conflict, a forbidden name, an
  excluded file, canonical text, an emptied note — and requires the same queue in both
  and the expected answer. Its second part checks which version the empty-note guard
  puts back: a queued edit, a note only in the queue, the conflict branch's, and none
  after a recorded deletion.
- **Batches.** `tests/sync2/batch-writer.test.ts`: the write order, a drain claiming
  while a batch is born, the phone's rename, "what the writer really recorded", an
  emptied batch taken out in one step, the clock moved back, folding, canonical text
  and its crash-safe rewrite on both platforms, and a batch write stopped at every disk
  operation and repaired to a claimable queue — the pin of the repair after a failed
  batch write. `tests/sync2/commit-transfer.test.ts` runs the scan and the writer
  against the real background thread.
- **The Commit beside the drain.** `tests/sync2/get-batch.test.ts`: the drain waits and
  never skips, both markers up at once, the 30-second ceiling, the repair, the
  in-session repair leaving a batch being taken out alone, and a batch that leaves the
  queue at each point where the drain waits — in two adapter shapes, one as strict as
  Obsidian and one lenient. The one-step discard runs on both platforms. The shared
  test double refuses what Obsidian refuses.
- **The manager.** `tests/sync2/sync2-manager.test.ts`: the order of the steps, the
  bell, the Reset's hold (also before a fold), Cancel in a Sync's commit part, a retired
  instance stopping a standalone Commit, the Sync/drain guard, "'Committed N files'
  counts what was really written", the 100-file slices, the empty-note guard, the
  `.gitkeep` step, the repository check, forbidden names, the drain keeping its own
  dot-path set when a Commit starts during it and the *Sync configs* it started with.
- **Notices.** `tests/main-sync-notice.test.ts`, `tests/main-sync-failed-notice.test.ts`
  (both commands use the same words), `tests/main-too-large.test.ts`,
  `tests/sync2/commit-stats.test.ts`. **Two instances:**
  `tests/sync2/plugin-copies.test.ts` (the start waits for an old batch write and fold).
- **Real GitHub** (`tests/integration/scenarios/sync2/`): `accumulate/L1`, `L4`, `L5`
  (a new file deleted before it was sent), `L6` (a fold while the drain takes its sent
  batch out); `edges/F-special-chars-and-content`, `edges/F-forbidden-folder-name`;
  `corruption/zero-byte-restore` (also a queued edit and a note only in the queue);
  `gitignore/dot-scope-per-operation` (drains pulling an opt-in and its file during a
  Commit's scan); `settings-lifecycle/I10-sync-configs-on-mid-commit` (*Sync configs*
  turned back on, as the settings tab does it, between a Commit's listing and its
  check of the baselines; a drain alone then sends);
  `settings-lifecycle/I11-sync-configs-back-on-repository-wins` (a settings file
  changed while *Sync configs* was off: the repository's version wins when a Commit
  ran meanwhile, the edit is sent when none did); `normalization/`;
  `crash-safety/two-copies` (a
  reload in the middle of a Commit). The suite also runs with every Sync split into a
  Commit and a drain on its own.
- **Not tested.** A full disk; rules that cannot be restored stopping a Commit; the drain's write into a vanished
  batch folder on a real phone.

### 3.14.4 Design decisions

Each entry names a decision and its reason.

**The newest queued version is the reference while the queue holds the file.** A
device that cannot send keeps its edits in the queue; compared with the baseline, it
would record the same edit on every Sync and miss a revert to the baseline. The
reference does not depend on the direction of the clock.

**The shortcut is not trusted while the queue holds the file.** Otherwise a file put
back with its old date would be missed until one Sync later. The look-up costs nothing
measurable on 20 000 unchanged files.

**A version is stored when it is fingerprinted, so a file whose size changed is still
read.** A changed file has to be read to be stored, so its size saves no read; the
writer stores exactly the bytes the scan fingerprinted, and the file is read once.

**Pins, and a lock per removal.** A file deletion waits for one removal at most:
1–15 ms at the 99th percentile, measured.

**The conflict branch is the reference while the conflict is in force.** Compared
with the baseline — `main`'s version — the untouched file would be recorded on every
Commit. Once the conflict is resolved, the baseline is the reference again, so the
decision reaches `main` in the same Sync (§3.3).

**The Commit replays the progress log before its scan.** Otherwise the files an
interrupted drain had already settled with GitHub would be recorded as the person's
own edits (§3.2).

**A deletion already queued is not recorded again; a new file's deletion is found
from the queue.** Otherwise each Commit before the next drain would write one more
batch for the same deletion — with *Consolidate commits* on, also dropping the
Deleted-bin reference — and a new file's deletion would reach GitHub one Sync after
its addition.

**Commit active file decides like the full Commit, with the same words; it writes no
`.gitkeep`.** Deciding differently, it would miss reverts, record untouched files in
conflict and queue deletions again.

**At most 100 files per batch; no separate first sync.** A stop never leaves one
enormous commit to redo: a first Sync is a Commit with no baselines and a drain with no
anchor (chapter 4, §4.5), 200 commits for 20 000 files. The limit is independent of
the drain's 1 MB limit for content inside the file list.

**Markers; a batch made outside the queue; only the Commit adds batches.** Each side
writes before it reads — the idea of Peterson's two-flag lock — so the Commit never
waits, not even while a drain is on the network. A batch's folder is made outside the
queue with its marker already in it and enters the queue with one rename, so a drain
never sees a batch without its marker (§3.8). The drain adds no batches of its own, not even
for conflict resolutions, which keeps the marker argument whole (chapter 5).

**A batch leaves the queue in one step; a waiting drain takes the next one.** The
queue never holds a half-emptied batch, nor an empty one that would show `↑ 1` until
the next Sync, and a drain whose batch was discarded goes on with the next one.

**"Committed N files" counts what was written; an id is never below the queue's last
while the date stays the clock.** The count is what made it into a batch, so a
change that was dropped is never counted (§3.8). The id keeps the queue in order when
the clock goes back; the date still shows when the change was recorded (§3.7).

**The Commit's moment is git's author and committer date**, as in the commit message.
With the moment of sending, a device that synced later would win the newest-edit rule.

**Crash-safe metafile rewrites; a plain write for a new metafile.** A rewrite in place
truncates first, so a stop inside it would lose every Commit folded into the batch; a
new metafile is covered by its marker.

**The repair after a failed batch write runs at once, and the refresh of size and time
is conditional.** Otherwise every drain would wait 30 seconds until the next start,
and the refresh could write over a baseline a drain had just recorded.

**A Reset holds the Commit; there is no Cancel for a Commit.** A Commit that went on
after a Reset's wipe would write into the fresh `.runtime/`. Stopping a quick, local
Commit is not a task for the person.

**A stop is checked before the fold too.** Otherwise a stop that arrives after the
scan would let the fold write into the last batch.

**An old instance stops its standalone Commit; the new one waits for its batch
write.** Through the instance lock, not the drain's Cancel, which the Settings button
calls. Otherwise the old scan would run on until its first refused write, and a batch
write refused after the new instance's repair would leave a marker up until the next
start.

**Forbidden names: a number for a taken name, on both commands; only files that sync,
synchronized dot-paths included; file by file out of a forbidden folder.** Excluded
files keep their names, so no links are rewritten for nothing. A dot-path is renamed
here because the receiving device would rename it one round later anyway. A folder is
not renamed whole, which would carry excluded files out from under their rule.

**Rules that cannot be restored stop a Commit**: a Commit chooses its files by them; a
drain on its own chooses nothing.

**Lines by forecast**, from two measurements per action. A file that can only cost a
line needs no crash-safe write. **"Nothing to commit" per call, held up to 10 seconds
inside a Sync**; **one notice**, because two stacked notices jump; **the Commit does
not start the Sync's progress clock**: otherwise a short Commit would leave it
running, and the next drain would skip its 700 ms delay.

**The empty-note guard at Commit time.** It acts before an empty version is in any
batch. **It puts back the version the Commit compares with.** With the baseline alone
it would put GitHub's older text back over an edit waiting in the queue — the edit
would be sent, then the next Commit would record the older text — let a note that
exists only in the queue through empty, and bring a deleted note's text back when an
empty note is made in its place before the deletion is sent. The notice says "its last
committed version" because the version put back may be a committed edit that has not
reached GitHub yet.

**A file too large is decided by its size.** It is never read: a 204 MB video costs a
phone 32 seconds a pass. The periodic Sync shows no notice for it (§3.11).

**Fingerprints in a background thread, one file at a time.** About 1.2 seconds of
frozen editor are removed on a real vault, for about 0.1 seconds of cost. One thread,
because a phone's memory does not stretch (§0.2).

**One transform for scan and writer; a crash-safe rewrite of the note.** The writer
trusts the scan's fingerprint, so both read a file the same way; a text-mode read would
damage a `.csv` in a Windows code page. A plain rewrite of the note would lose unsent
edits when killed.

**The scan ordered by baseline file.** Unordered, the six cached baseline files would
be re-read thousands of times per Commit.

**One opted-in set per operation.** Each Commit and each drain reads the set when it
starts and keeps it to its end. With one set for the whole plugin, an operation that
started later would change it for the other: a set that widened between a scan's
listing and its baseline pass would make a file the scan never listed look deleted,
and a Commit starting during a drain would change what the drain's discovery
(chapter 4, §4.5) keeps.

**The two settings are kept per operation too.** *Sync configs* and *Sync plugins
data.json* are read when an operation starts and kept to its end. Read at each
question, *Sync configs* turned back on between a Commit's listing and its check of the
baselines would make every file of the settings folder with a baseline look deleted,
and a drain would send the deletions to GitHub (the integration test I10 runs this on
real GitHub). The
`.gitignore` rules are read at each question: they only take files out.
