# 4. The Drain: Receiving, Merging and Sending

Part of the SYNC2 reference ([overview](../SYNC2.md)). This chapter assumes the
overview and chapter 1 ([Data Model](./01-data-model.md)): it uses the records
described there — baselines, the queue and the sync store, the anchor, the drain
journal, the progress log and the conflict ledger — without explaining them again.

The overview describes the drain in one paragraph (§0.5): it asks GitHub what
other devices have sent, then goes through the queue batch by batch, merges where
both sides changed a file, sends each batch as one commit, and touches the vault
last. This chapter explains how, and why it is built that way.

How to read it:

- §4.1 says what a drain has to achieve and what makes that hard.
- §4.2 gives the shape of a whole drain, phase by phase. If you read only one
  section, read that one.
- §4.3 is the rule that decides one file: given base, local and remote, which
  version is the result.
- §4.4 explains the *rolling base*, the idea that lets one drain send many
  batches that edit the same file.
- §4.5–§4.11 go through the phases in order: finding remote changes, checking
  before sending, sending, what happens when another device sends first, the
  conflict branch, writing the vault, and the final bookkeeping.
- §4.12 covers errors, limits and Cancel; §4.13 shows which phase keeps which of
  the promises I1–I7.
- §4.14 holds implementation notes — code locations, constants and the design
  decisions with their reasons. It can be skipped on a first
  reading.

Conflicts appear here only as far as the drain decides that one exists and where
it sends the file. What a conflict copy is, how the conflict branch lives and how
a conflict ends are the subject of chapter 5.

---

## 4.1 What a drain has to achieve

A drain starts with a queue of batches the Commit recorded on this device, and a
repository that other devices may have changed since this device last synced. It
must end with:

- every batch either on GitHub, as its own commit, or turned into a visible
  conflict (I1);
- every change another device sent either in the vault or turned into a visible
  conflict — never overwritten (I2);
- the vault holding the final version of every file it received;
- the records of chapter 1 describing that new state: baselines, the anchor, the
  conflict ledger, an empty queue.

Four facts about the world make this harder than it sounds:

1. **GitHub accepts a commit only on top of the current head.** The drain moves
   `main` with an ordinary, non-forced update. If another device has moved `main`
   in the meantime, GitHub refuses the update (HTTP status 422, *Unprocessable
   Entity*). The drain never forces: forcing is exactly how another device's work
   would be overwritten.
2. **GitHub's answers can be slightly out of date.** A read of the head made just
   after a push can still return the head from before the push. Such a stale answer
   would make the drain see its own commit as somebody else's change.
3. **The drain can stop at any moment** — Cancel, a lost network, the system
   killing Obsidian, a dead battery (§0.6). The next drain must continue from where
   the last one stopped, without repeating a commit and without losing one.
4. **The person keeps editing.** A drain on a slow phone connection can run for
   minutes. The file the drain is about to write may have changed since the Commit
   recorded it.

Every design choice in this chapter answers one of these four.

## 4.2 The shape of a drain

A drain is one pass through six phases:

```
 1. Prepare        finish replacing a conflict copy if an earlier drain was cut off
                   in the middle (chapter 5), replay the progress log, clean the
                   sync store
 2. Discover       load the conflict ledger and the drain journal; read the head
                   of main; install plugin updates that were held back (chapter 7);
                   if the head moved since the anchor, ask GitHub which files
                   changed (§4.5)
 3. Batches        for each batch in the queue, oldest first:
                     check each file against the head (§4.6), decide it (§4.3),
                     build one commit and move main to it (§4.7);
                     files in conflict go to the conflict branch instead (§4.9)
 4. Finalize       if no conflict is left, join the conflict branch to main (§4.10)
 5. Vault          for every file the drain touched: read the vault file, decide
                   it once more, write, delete, or place a conflict copy (§4.11)
 6. Wrap up        baselines, conflict ledger, anchor; delete the journal;
                   clean the sync store (§4.11)
```

If GitHub refuses a push in phase 3 because another device moved `main`, the drain
goes back to phase 2, rereads what changed, and redoes the batch (§4.8).

Two ideas hold the phases together.

**The drain keeps one working record per file, for the whole drain.** For every
file it has had to think about — because a batch mentions it, or because GitHub
reports a change to it — the drain keeps a *tracked file*: the file's **base** (the
version it treats as agreed), its **remote** (the version it believes is on GitHub
now), and whether the file is in conflict. The tracked files survive from batch to
batch and across the restarts of §4.8, and they are what the drain journal of
chapter 1 saves. They hold no content of their own, only fingerprints. The *local*
version is not kept in them: it comes from the batch being processed, or, in phase
5, from the vault.

**Received files are written last.** Only after the last batch does the drain know
the final version of each file — a file may be changed by three batches and two
remote commits in one drain — and only then, in phase 5, does it write what it
received. Two things follow. The person can edit any file while the drain runs: the
batches are decided from what the Commit recorded, and each file is read fresh in
phase 5. And an interrupted drain has not left half-merged files behind: the vault
has the old version or the final one — or, after a kill in the middle of a write, a
note cut off whose complete new version the plugin puts in place at its next start
(chapter 6, §6.3; a power loss has limits, §6.9).

Before phase 5 the drain writes to the vault only to finish or install something
that is already decided: a conflict-copy replacement an earlier drain started
(phase 1) and plugin updates that were held back (phase 2, chapter 7). It reads
single vault files before phase 5 in three places, each described where it happens:
a version missing from the sync store is taken from the vault if the file still has
it (§4.7), a plugin's `manifest.json` is read for its version (§4.3), and a file is
checked for a version an interrupted drain had already written (§4.5).

One drain may send many batches; the batches are processed strictly one after
another, and inside a batch the files are processed one after another. That is not
only a memory limit (one file in memory at a time is what lets a phone handle large
attachments). Each batch depends on the previous one: batch 2 is merged against
what batch 1 sent (§4.4), so batch 2 cannot begin before batch 1 is on GitHub.

Between batches the drain does not ask GitHub for the head again. After each push
it already knows the head: it is the commit it has just made. If another device
pushes in between, the next push is refused with 422, and §4.8 takes over. This
keeps the cost of a drain at a few requests per batch, and it makes a refusal to
move `main` a trustworthy signal: it always means "someone else moved `main`".
(GitHub uses the same status, 422, for a few other refusals; §4.7 and §4.8 say how
each is told apart.)

## 4.3 Deciding one file

At the centre of the drain is one rule, applied to one file at a time: given the
file's base, local and remote versions, which version is the result? In the code
this function is called `_diff3`. It is used in two places: in phase 3, where the
local version comes from a batch, and in phase 5, where it comes from the vault.

Versions are compared by **blob SHA** — the fingerprint git gives a file's content
(chapter 1, §1.3). Two versions with the same fingerprint are the same version;
content is read only when two different versions have to be merged. A deleted file
has a fingerprint too: a special value that no real content can have, so "deleted
on both sides" is simply "equal".

The rule has four possible answers: *this version* (one of the three, or a newly
merged one), *conflict*, *ask the plugin's version* (only for a plugin's code, see
below), or a failure the drain must handle (the network is down, a version GitHub
should have is missing).

### The rule for ordinary files

The rules are tried in this order:

| # | Situation | Result |
|---|---|---|
| 1 | Local and remote are the same version (including both deleted) | That version. |
| 2 | Neither side has a version | The base. |
| 3 | **No base**, only one side has the file | That side. |
| 4 | No base, one side deleted it | The other side. |
| 5 | **No base**, both sides have it, and the versions differ | **Conflict.** |
| 6 | Local equals the base, remote differs | Remote: a clean receive. |
| 7 | Remote equals the base, local differs | Local: a clean send. |
| 8 | Local changed it, remote deleted it | Local: an edit beats a deletion. |
| 9 | Local deleted it, remote changed it | **Conflict.** |
| 10 | Both changed it, and either version is larger than the auto-merge limit | **Conflict.** |
| 11 | Both changed it | A **three-way merge** of the text; a conflict if the edits touch the same line or neighbouring lines, or if the file is not text. |

Some explanations:

- **"No version" is not "deleted".** The drain sometimes knows nothing new about one
  side — for example, GitHub did not report a change to the file. That side is then
  given no version, and the rule reads it as "unchanged since the base". A deletion
  is always given explicitly. Rows 6 and 7 apply in both cases: "remote equals the
  base" covers a remote with no version as well — and so does "local equals the
  base", which happens when the plugin normalized a file the drain itself had written
  and the next Commit recorded exactly the agreed version again.
- **Rows 6 and 7 return the other side byte for byte.** They never pass it through
  the merge, even though the merge of an unchanged side would give "the same" text.
  The merge rebuilds line endings, and the same text with different line endings has
  a different fingerprint. Everything in the engine is keyed on fingerprints, so a
  needless change of fingerprint would be read as an edit.
- **Rows 8 and 9 are deliberately not symmetrical.** If this device edited a file
  that another device deleted, the edit is kept and sent: nothing is lost, and the
  other device gets the file back. If this device deleted a file that another device
  edited, the drain cannot keep the deletion without throwing that edit away, so it
  is a conflict. In both cases an edit is never discarded silently.
- **Row 5 is a feature, not a defect.** Two versions with no common base really did
  diverge: nothing says which is newer. This happens on a device's first sync with a
  repository that already holds files, or after a device's baselines are lost.
  Choosing a winner by date would silently discard the other version. In practice the
  cost is small: on a first sync almost every file is identical on both sides and
  ends at row 1.
- **Rows 3 and 4 without a base.** Row 3 means one side has the file and the other
  knows nothing of it — a new file on one device. A local *deletion* does not count as
  "having the file": a deletion with no base and no remote version is a deletion of a
  file nobody has, and nothing is sent (GitHub refuses to delete a path its tree —
  the commit's list of files, §4.7 — lacks). Row 4 means one side has it and the
  other reports it deleted: for example, this device created a note, while another
  device created and then deleted a note with the same name before syncing. Both
  rows keep the side that has the file.
- **Row 10** reads the setting *Max size of auto-merged files* (2048 KB by default;
  0 turns merging off for every file). A merge of large text can take a long time on
  a phone; above the limit, two-sided changes become conflicts. The size of the
  remote version is sometimes not known yet; the drain then asks GitHub for it — one
  small request, made only for a file that both sides really changed.
- **Row 11, "text".** A file is merged only if its extension is on the plugin's list
  of text extensions (Markdown, plain text, JSON, CSS and similar; `TEXT_EXTENSIONS`
  in `src/utils.ts`) *and* all three versions are valid UTF-8 text. Images, PDFs and
  other binary files always become conflicts here. The merge itself runs in a
  background thread with a time limit; a merge that runs out of time is a conflict
  too.
  Its result keeps the line-ending style of the local version, so a file written with
  LF on this device does not come back with CRLF because another device uses it.
  The merged version is a new version: it is stored in the sync store under its own
  fingerprint and sent like any other.

### Obsidian's settings folder (configDir)

Files inside configDir — whatever folder Obsidian is set to use, not literally
`.obsidian` — follow a different rule, because Obsidian writes them by
itself — a window moved, a plugin toggled — and a conflict copy of `workspace.json`
would only be noise. These files **never** produce a conflict copy:

- if only one side changed the file — including deleting it — that side wins;
- if one side deleted the file and the other side changed it, the file is kept: the
  changed version wins;
- if there is no base and the two versions differ, **the repository wins**: a new
  device's default settings must not overwrite the settings all other devices
  already share;
- if both sides changed it, the **newer edit** wins. "Newer" compares the time of
  the local edit — the file's modification time as the Commit recorded it, or, in
  phase 5, as the vault reports it — with the time of the remote commit (the date
  the other device's Commit recorded, §4.7). Discovery (§4.5) does not report that date, so
  the drain asks GitHub for it — one request, made only when the decision depends on
  it, in phase 3 and in phase 5 alike. When either time is still unknown, the remote
  wins.

This is the only place in the engine where times decide anything (chapter 1,
"Why modification times are never evidence").

Two kinds of files inside configDir are exceptions:

- **A plugin's code** — `main.js`, `manifest.json` and `styles.css` of a plugin.
  When both sides changed them (a deletion counts as a change here), the rule
  answers *ask the plugin's version*: the drain reads the version number from the
  plugin's `manifest.json` in the vault and from the one on GitHub, and the higher
  version wins; with equal or unreadable versions, the newer edit wins as above. Merging a plugin's code line by line would produce a plugin that
  crashes. Chapter 7 covers plugins in full.
- **`.gitignore` files that people write** — the one directly in configDir and those
  of other plugins — follow the rules for ordinary files, so a rule the person added
  on one device is merged, not silently replaced.

### Two smaller special cases

- **`.gitkeep` files** (the empty files that keep an empty folder on GitHub,
  chapter 2, §2.11): if one side deleted one that both sides had (it has a base), the
  deletion wins. Its content means
  nothing, so a "change" to it can never matter more than a deletion.
- **The `.gitignore` files the plugin manages** — the one at the root of the vault
  and the one directly in configDir (chapter 2, §2.5) — carry a line with the plugin's
  version. Two copies that differ only in that line are not a conflict: the copy
  with the higher version wins. When they differ in more than that, they are merged
  without the version lines, and the result gets the higher version. A device
  running an older build of the plugin does not get a conflict copy over a version
  number. (The `.gitignore` in the plugin's own folder is rewritten by the plugin
  and follows the configDir rule.)

## 4.4 The rolling base

A drain often sends several batches that touch the same file. By default every
Commit with changes makes its own batches (§0.4), so a person who edits a note,
syncs without a network, edits it again and syncs again has two batches for that
note in the queue. The question is what the *base* of the second batch is.

The natural answer is wrong. It seems natural to use the file's baseline — the
version this device last agreed on with GitHub — as the base of every batch. But the
device was offline: both batches were recorded after the same last sync, so they
have the same baseline. Suppose the person changed one line from **v1** to **v2**,
then from **v2** to **v3**:

- batch 1: base **v1**, local **v2** → sent; GitHub now has **v2**;
- batch 2: base **v1** (the same baseline), local **v3**, remote **v2** (what batch
  1 just sent). Both sides "changed" the same line relative to **v1**: a conflict —
  the person in conflict with their own earlier edit.

The drain therefore uses a **rolling base**. After deciding a file in a batch, it
updates that file's tracked record: the **base** becomes the batch's local version,
and the **remote** becomes the version it just sent (the local version itself, or a
merge of it with what was on GitHub). The next batch that
mentions the file starts from there:

- batch 1: base **v1**, local **v2**, remote **v1** → send **v2**. Now base **v2**,
  remote **v2**.
- batch 2: base **v2**, local **v3**, remote **v2** → a clean send of **v3**.

The rule is the same when another device changed the file. Suppose GitHub already
holds **r1**, a version another device sent, which changed a different paragraph:

- batch 1: base **v1**, local **v2**, remote **r1** → both changed it; the merge gives
  **m1** (both edits). The drain sends **m1**. Now base **v2**, remote **m1**.
- batch 2: base **v2**, local **v3**, remote **m1** → the merge adds the step from
  **v2** to **v3** to **m1**, giving **m2**, which already contains the other device's
  paragraph.

The base is always the local version of the previous batch; the remote is always
what is on GitHub now. That is the true history of the file's content, which is
exactly what a three-way merge needs.

The rolling base has a second consequence: **no batch is decided before it is
reached.** The drain never works out in advance what batch 5 will send while it is
still sending batch 2. Each batch is decided against the head it will be pushed on,
at the moment it is pushed. An interruption therefore never leaves behind a plan for
batches that were never sent — there is nothing precomputed that could be half
written.

## 4.5 Finding what changed on GitHub

The remote side is found once, at the start (and again after each 422 restart,
§4.8). It is called *discovery*. The drain reads the head of `main`; if the head is
the anchor — the commit the last completed drain ended on — nothing has changed
remotely and no comparison is needed. If there is no head, the drain first finds out
why (§4.7, "No head of main"). Otherwise it asks which files changed between the
anchor and the head.

### Two ways to ask

GitHub can answer that question in two ways, and the drain uses both:

- **The comparison** of two commits (`GET /compare/{anchor}...{head}`) lists the
  files that changed between them, with their new fingerprints and a status
  (added, modified, removed, renamed). It is one small request, and it is what the
  drain uses normally. A renamed file appears as a deletion of the old path and a
  change of the new one, and each half is judged on its own: a note moved into a path
  this device does not synchronize (a rule, a setting, a link) is deleted here under
  its old name, and its new name is not received. A name whose type changed — a file
  became a link, or a link a file — appears twice, removed and added, in an order
  GitHub does not promise; the name exists at the head, so the drain takes the entry
  that is not a deletion, once, wherever it stands. The same holds for a moved note
  whose old name something new took.
- **The full file list** of the head (`GET /git/trees/{head}?recursive=1`) gives
  every file of the repository with its fingerprint and size. The drain compares it,
  path by path, with its own baselines: a file whose fingerprint differs from its
  baseline, a file with no baseline, and a baseline with no file are the changes.

The comparison is not always usable, and in three cases the drain switches to the
full list:

1. **No anchor** — the device's first sync with this repository, or the first after
   its records were reset. There is nothing to compare from. Every file in the
   repository with no baseline is then a change, and the rules of §4.3 decide them
   all. This is how a new device joins: there is no separate "bootstrap"
   procedure, only a drain with no anchor.
2. **The anchor is no longer in the branch's history** — someone rewrote the history
   (a force push) or moved the branch back. If GitHub has already discarded the old
   commit, it answers the comparison with 404. Often it still has it for a while, and
   then it answers normally but reports the two commits as *diverged* (or the head as
   *behind* the anchor), and lists only the changes from their common ancestor to the
   head — what the rewrite removed is not in the list. So the drain uses the comparison
   only when the head is *ahead* of the anchor (or identical to it); in every other
   case it takes the full list. Only GitHub's ability to walk the history is lost; the
   drain's own baselines are still valid, so the full list against the baselines still
   gives a real base for every file, and a real three-way merge — and a file the rewrite
   removed reads as deleted on GitHub.
3. **Exactly 300 files.** The comparison lists at most 300 files and does not say
   when it has cut the list short. A list of exactly 300 is therefore treated as
   possibly cut, and the full list replaces it. Without this, a device that had been
   offline for a long time would silently miss some of the changes it was supposed
   to receive.

The full file list has a limit of its own: GitHub cuts it off at about 7 MB, and
says so. A cut list cannot be used — a file missing from it would be read as
deleted — so the drain stops with a clear message that the vault is too large. This
is the limit of roughly 20 000 files named in the overview (§0.8). There is one
harmless special case: a repository whose every file was deleted has an empty file
list, which GitHub answers with 404; the drain recognizes it and treats it as
"no files", not as an error.

Discovery works only with files that are synchronized at all (chapter 2, §2.2); changes to
other paths in the repository are ignored. The drain asks the same question about every
entry of a batch it takes from the queue, before anything reads the batch: an entry whose
path has left the set since its Commit is not sent (§4.7, "Entries left out of a batch").
The dot-paths the question covers and the settings *Sync configs* and *Sync plugins
data.json* are read when the drain starts and kept to its end, whatever a Commit
started meanwhile reads or the person changes; the `.gitignore` rules are read as they
are at each question (chapter 3, §3.4).

### Adding the answers to the tracked files

For each file discovery reports, the drain updates its tracked record:

- if the file is already tracked, its **remote** half is replaced by the new
  version, unconditionally. After a 422 restart (§4.8) discovery may run several
  times in one drain, and each time the newest answer must win;
- if it is not tracked yet, a new record is made, with the file's baseline as its
  base and the reported version as its remote.

The content of remote versions is not downloaded here. Discovery gives fingerprints;
the content is fetched only when a merge or the vault write needs it, and it is
stored in the sync store, so an interrupted drain does not fetch it again.
The time and the device of a remote change are not known yet either: the comparison
does not report them. They are fetched one file at a time, and only when they are
needed: for the newest-edit rule of configDir, and to name a conflict copy.

One case needs care. The drain journal is not saved during phase 5 (chapter 1,
§1.5.4). If a drain is interrupted in phase 5 after writing a received version **R**
into the vault, the journal it leaves behind still has the old base and **R** as the
remote. If the next drain then hears of a newer remote version, it would compare the
vault (now **R**) with the old base and see a local edit — a false conflict on a
file the drain itself wrote. So, before replacing the remote half, the drain checks
whether the vault already holds **R**; if it does, **R** becomes the tracked base.

### Asking again about skipped files

A file can be left out of a drain on purpose: in phase 5 the drain skips a file it
cannot write correctly — for example, GitHub cannot deliver the content of a
version it listed (§4.11). Once the anchor has moved past the commit that changed
that file, no later comparison will mention it again. So every skipped file is
written into a small list, the *recheck list* (`.runtime/.recheck-paths`, chapter 1, §1.5.7), and the
next drain asks GitHub about each one directly. If GitHub has the file, it is
tracked like any other change; if it does not, the question is simply dropped — a
file that is absent from the repository has not necessarily been deleted, it may
never have been sent. A file in conflict is the exception to both halves: it is
asked about even though the conflict ledger already put it among the tracked files,
because that entry carries no version from GitHub, and an absent answer counts as a
deletion, because the ledger proves the file was in the repository (what a deletion
does to a conflict: chapter 5). A request is removed from the list only when a drain
completes without skipping that file again. It costs one
request per skipped file, which is rare; asking once too often is cheaper than
missing a change.

### Asking again about what a link held

While a link holds a path (chapter 2, §2.3), discovery skips every change GitHub
reports for it, and the anchor moves past the commit that carried it: no later
comparison names that change again. So when discovery skips a change — a changed,
deleted or new file — for a path a link holds, the drain writes down the link's name:
the topmost link on the path, one line per link however many changes lie under it. A
path a `.gitignore` rule, a setting or a held plugin keeps out writes nothing: it stays
out when the link goes. The names are kept beside the anchor (`recheckLinks`, chapter 1,
§1.5.1) and written the moment a name is met, before the anchor can move.

Every drain asks the disk, for each name, whether it is still a link or behind one —
the link alone: a `.gitignore` rule may refuse the bare name of a folder and still let
the notes in it through, and that must not read as "the link is gone". While it is,
nothing is asked of GitHub. Once it is not — the link removed, the drive
back, the folder put back — the drain reads the full file list of the head: one
request, none when this drain has already read it, and the list then serves §4.6 as
well. It compares the list with the baselines under the name, and at the name itself
for a link to a file: a fingerprint that differs is a change, a baseline with no file
a deletion, a file with no baseline a new file. Each path goes through the same "is
this path synchronized?" question as any discovery answer; a path behind a deeper link
writes that link's name down in turn. What the comparison finds is added to the
tracked files exactly as discovery's answers are, and §4.3 decides it: a file
unchanged here receives GitHub's version, one edited here is merged or becomes a
conflict, one deleted here (the link removed and nothing put back) falls under rows 8
and 9, and a deletion goes through the Deleted bin.

A file list GitHub cut short stops the drain with the same message as a first sync. A
name is dropped only at the end of a completed drain, in the same write that moves the
anchor, and only if this drain compared it against a complete list and did not write
it down again; a drain that stops leaves it, and the next one asks again. When the
comparison found something, the log says `asked GitHub again about <name>: N changed,
N deleted, N new`. A phone has no links, so nothing is ever written down there, and a
vault without links never pays for any of this: an empty drain is still one request.

## 4.6 Checking each file before sending it

Discovery tells the drain what changed between the anchor and the head. Before a
batch is sent, the drain checks each of its files once more, directly against the
head it is about to push on. This second check is called *layer 2* (discovery is
layer 1).

It exists because of one failure that nothing else would notice. Suppose discovery
missed a change to a file — for any reason — and this device's batch also changes
that file. The drain would compute "remote equals the base, local differs" (row 7)
and send the local version. GitHub would accept it: the push is a normal update on
top of the current head. The other device's version would be gone from the newest
commit, with no refusal, no conflict and no message. The 422 of §4.8 does not catch
this: it detects that `main` moved *during* the drain, not that the drain's picture
of the repository is incomplete.

So for every file in the batch (except files already in conflict, held plugin files,
and entries it could not load), the drain compares what it believes is on GitHub
(the tracked remote, or the base if no remote change is known) with what really is
there at the head it will push on. If they differ, it corrects its record — the
remote half becomes the real version — and decides the file with the corrected
record. The check happens *before* the drain applies row 1 of §4.3 ("local equals
remote, nothing to send"): a wrong belief that happens to equal the local version would otherwise be
recorded as "synced" without ever being checked.

Each correction is recorded (path, expected and actual version) and returned with
the drain's result, not only logged. Some corrections are routine — for example,
after the person widens what is synchronized (chapter 2, §2.9), files appear that the
device never had baselines for. In the ordinary test scenarios the list is empty and
the tests assert that, so a discovery that starts missing changes shows up as a
failing test, not as lost data.

The check has to be cheap: it runs for every file of every batch. The drain uses
two sources, whichever is cheaper:

- **The full file list of the head**, if the drain has it for exactly this head —
  discovery may already have read it (§4.5). A commit's file list never changes, so
  the list is the answer, not a cache that could go stale. For a batch of 4 files
  or more the drain reads the list itself, once per head: one request instead of
  one per file.
- **One small request per file** otherwise: a `HEAD` request for the file's
  content at the head, which returns only the headers. GitHub puts the file's
  fingerprint in the `ETag` header and its size in `Content-Length`. An ordinary
  `GET` would also download the content of every file in the batch, which is what
  the check is meant to avoid. If the `ETag` does not look like a fingerprint, the
  drain falls back to the ordinary `GET`; an integration test checks that the two
  agree.

When GitHub moved and the batch is large, a drain can therefore make both a
comparison and a full-list read. That is accepted: discovery runs before the drain
knows the size of the batch, and the two answer different questions.

If the full list is cut short (a very large vault), the drain does not use it —
"not listed" would read as "deleted" — and checks file by file instead.

Layer 2 covers only files this device is sending. A change on GitHub to a file this
device did not touch depends on discovery alone; for such files nothing is sent, so
nothing can be overwritten.

## 4.7 Sending a batch

A batch becomes exactly one commit on `main`. Building it takes three kinds of
GitHub requests: content, a *tree* (the commit's list of files), and the commit
itself; then one more request moves `main` to the new commit.

### The file list: one tree per batch

The drain starts from the file list of the current head and adds the batch's
changes to it, one file at a time. GitHub can take the content of a text file
directly inside the request that creates a tree, so for text files no separate
upload is needed. That matters more than it seems: GitHub limits an account to
5 000 requests an hour, and a first sync of a 20 000-file vault that uploaded every
file separately would need over 20 000 requests — it would never finish. With text
sent inside the tree, a batch of 100 notes costs a handful of requests.

A text file is sent this way only when the drain has *proved* it is text: its
extension is a text extension, and its bytes, decoded as UTF-8 and encoded again,
give exactly the same bytes. A file with the right extension but a different
encoding (an old note saved in another code page, a stray byte) would otherwise be
silently changed on the way: GitHub would store a different text, and its fingerprint
would never match the baseline again, so the file would look changed forever. An
integration test compares the fingerprint GitHub computes for such a tree with the
one the drain computes locally.

Everything else — binary files, text that fails the proof, and text of 1 MB or more —
is uploaded separately first, and the tree refers to it by fingerprint. Large text is
uploaded as text, not re-encoded as base64, and GitHub's fingerprint of the upload is
checked against the drain's own; if they differ, the file is uploaded again as
base64. A deleted file is a line that removes the path from the tree. Every file is
sent as an ordinary, non-executable file.

Text held for the tree stays in memory until the tree is created. To keep memory
small, the drain creates a partial tree whenever the held text reaches 1 MB, and the
next partial tree builds on it. After the last file one final tree is always created
— without it the end of the batch would silently never reach GitHub.

**Each upload is remembered.** A batch can contain large files, and an interruption
after the tenth of twenty uploads should not mean uploading all twenty again. Each
finished upload is recorded at once, in the batch's own folder, as "this path at
this fingerprint is uploaded"; a resumed drain skips those uploads. GitHub may
eventually discard an uploaded blob that no commit uses; if that happens, creating
the tree fails with 422, and the drain forgets its upload records for the batch and
uploads again. Asking GitHub whether it still has each blob would cost a request per
file; remembering is cheaper than asking.

A batch whose final file list is identical to the head's — every change in it turned
out to be already on GitHub — makes no commit. The comparison is with the original
file list of the head, not with the last partial tree: otherwise a batch whose last
part changes nothing would be judged empty, and its earlier changes lost.

### The commit

The commit has the head as its only parent. Its message is
`Sync at <local time and offset> (<device name>)`, and the format is not a setting:
the plugin reads the message back. History takes from it which device made each
version and when, and a conflict copy is named after the device that sent the other
version (chapter 5, §5.4); a message in another format would give the device as
`unknown`. Its date is the moment the Commit
recorded the batch, not the moment of sending: a batch made offline on Monday and
sent on Wednesday is dated Monday. The commit's author is the name and email from the
settings. When those fields are empty, the plugin fills them once from the GitHub
account the token belongs to (its login and GitHub's no-reply address when the
profile hides them); until then it uses the repository owner's name.

After the commit is created, the drain moves `main` to it with a non-forced update.
If GitHub accepts, the new commit is the head, and the drain:

- notes the new head as the parent of the next batch;
- gives every file the batch sent the commit's date as its remote time. This is the
  time the newest-edit rule of §4.3 compares, so it must be a time that is stored in
  the commit itself: a drain that is interrupted and redone must see the same time
  again, which "now" would not give;
- saves its records — the conflict ledger first, then the drain journal, then a
  progress-log line for each settled file — and only then deletes the batch from the
  queue. Chapter 6 explains why in exactly this order.

If GitHub refuses with 422, §4.8 applies.

### Two special cases

- **No head of main.** When GitHub has no head for the branch, the drain asks why
  (reading the head again, then whether the repository exists) and whether this device
  has synced this branch before (it has an anchor or baselines):
  - **The repository has no commits at all** (409), and the device never synced it:
    GitHub's API for building trees and commits does not work in such a repository,
    so the drain creates the branch with the first file of its first batch through
    the simpler file API (one request, a commit with the message `Init at …`, dated
    and signed by GitHub), and the rest of the batch follows as an ordinary commit.
    This works for any branch name; the new branch becomes the repository's default.
  - **The repository exists, the branch does not, and the device never synced it** — a
    new branch for this vault, or a mistyped name. The plugin creates it only when the
    person says so: a Sync they started asks once, *"Branch "notes2" does not exist on
    GitHub. Create it from this vault?"* [Yes] [Cancel]; an automatic run only logs it.
    After [Yes] the first batch becomes a commit with no parent (the file API cannot
    create a branch in a repository that has others), and the branch is created on it.
  - **The branch was deleted on GitHub, but this device synced it:** the drain puts it
    back at the anchor (one request) and logs an error that it did; then the sync goes
    on as usual, and every device sees the history it knew.
  - **It cannot be put back** — GitHub no longer has that commit, or the repository was
    recreated empty: the plugin clears its sync state (baselines, anchor, journal,
    conflict records; the vault and the queued batches stay) and sends the whole
    vault again — within the same Sync, as a new device would: a *full resend*. A device that syncs
    while the files are still arriving may briefly see the ones not yet sent as
    deleted; it gets them back on its next sync.
  - **GitHub does not know the repository** (or the token cannot see it): "unknown
    repo", §4.12.
- **Entries left out of a batch.** A few entries are left out while the rest of the
  batch is sent — among them a file whose merge needs a version GitHub cannot
  deliver: it leaves the tracked files (no baseline is written for it), its edit
  stays in the vault, and it is asked about again (§4.5). The others: a file of 40 MB or more, an entry whose content is gone from both
  the sync store and the vault, and a plugin file whose update is held back
  (chapter 7). The batch then leaves the queue without them; whether such a file is
  sent later depends on the reason (chapters 3 and 7). One more is left out before the
  batch is read at all: an entry whose path is no longer synchronized — a switch turned
  off or a rule added after its Commit (a held plugin's entry is not counted here: it
  is skipped as held, above). Its content, its deletion or either half of a rename is
  not sent; the log says "drain: queued change not sent — the path is no
  longer synchronized" with the path, once per drain. A batch left with nothing to send
  makes no commit and leaves the queue (chapter 2, §2.9).
- **Deleting a file GitHub does not have.** A deletion is added to the file list only
  if the head has a file list to remove it from. In an empty repository a batch that
  only deletes files makes no commit and does not create the branch. A deletion of a
  path GitHub has already removed is caught earlier by row 1 of §4.3 (both sides
  deleted), so the drain does not send GitHub a removal of a path that is not there
  — GitHub refuses such a tree.
- **A file GitHub refuses as too large.** GitHub refuses a single upload of about
  40 MiB or more (chapter 8). The Commit never records such files (§0.8), but if one
  reaches the drain, that one file is left out and the rest of the batch is sent. The
  refusal is final; treating it like any other 422 would restart the batch and
  upload the same large file again, forever.

## 4.8 When another device sends first

If another device pushes while this drain is running, the next update of `main` is
refused with 422 (§4.2). The drain then treats the batch it was sending like a batch that was interrupted by a
crash, and starts it again from scratch:

1. it reloads the drain journal and the conflict ledger from disk, discarding
   everything it had worked out in memory for the refused batch — including a
   conflict born in it, whose local version never reached the conflict branch
   (that push comes after the main push that was refused);
2. it reads the head again;
3. it runs discovery again, from the anchor — the last *completed* drain — to the
   new head, so the other device's changes are added to the tracked files;
4. it processes the same batch again, which is still first in the queue.

Batches already sent in this drain are not affected: their commits are part of the
history between the anchor and the new head, and discovery reports their files with
exactly the versions the drain itself sent. Uploads already made are kept and reused
(§4.7); only the trees built for the refused attempt are thrown away, because they
were built on the old head.

**Why the whole range, and not only the refused batch's files.** Looking again only
at the files of the refused batch, then pushing the remaining batches on top of the
new head, would not be safe: those pushes would be accepted — they are ordinary
updates on top of the current head — and every file the other device had changed that
appears in a *later* batch would be silently overwritten. Rereading the whole range
from the anchor gives every remaining batch a complete picture, and layer 2 (§4.6)
checks each of their files again before sending. The rule behind it: moving the
drain's idea of "the head" forward is a claim that it knows what changed up to that
head; code that moves it without that knowledge must not open a path that sends
without checking.

**Stale head reads.** A head read made just after a push can return the head from
before the push (§4.1). After a restart that would make the drain see its own
commits as someone else's changes, and in the worst case retry against a head that
no longer exists, again and again. So every read of the head of `main` the drain makes is guarded:
if it returns a head that this device has itself already replaced within the last
ten seconds (in this drain or an earlier one since Obsidian started), the drain
waits briefly and reads again. After ten seconds the answer is
accepted — it could also mean that someone really rewrote the branch.

**At most five refusals in a row.** On a repository where other devices push
constantly, a restart could be refused again and again. After five consecutive
refusals (any accepted push resets the count) the drain stops — the person is told
that other devices kept syncing at the same time and to try again in a minute
(§4.12) — and it saves **nothing** at that point.
That is deliberate. At the moment of the fifth refusal the in-memory records describe
a batch that was decided but never accepted: by the rolling base (§4.4), each of its
files has base and remote equal to the local version. Saved, that record would make
the next drain see "local equals remote" (row 1 of §4.3) for every file of the batch,
send nothing, and remove the batch from the queue — a lost batch. Stopping without a save makes the stop indistinguishable from a crash just
before the refused batch, which the next drain already handles correctly.

A 422 when *creating a tree or a commit* — not when moving `main` — is different: it means an
upload the tree refers to is gone (§4.7), not that `main` moved. The drain forgets
its upload records and restarts the batch in the same way; the refusal counts towards
the five.

## 4.9 Files in conflict: where they go

While a batch is decided, some of its files are, or become, conflicts:

- a file that rule 5, 9, 10 or 11 of §4.3 turned into a conflict in this batch;
- a file that was already in conflict before the drain started, which the person has
  edited again.

Such a file is never sent to `main`: that would overwrite the version the other
device sent (§0.4). Its local version goes to this device's **conflict branch**
instead, as a separate commit made right after the batch's commit on `main` (if
every file of a batch is in conflict, `main` gets no commit at all — the batch's
file list did not change). The conflict branch is created the first time it is
needed, starting from the head of `main` the drain already holds (after the batch's
own commit, if there was one) — no extra read of `main`, and the branch shares
`main`'s history, which GitHub needs to compare the two. If that push fails three times, the drain stops without saving: the batch
stays in the queue, and the next drain redoes it. Its files that already reached
`main` are then found on GitHub — a file that was merged is merged again and gives
the version already there — so `main` gets no second commit, and only the
conflict-branch push is repeated.

The conflict-branch commit is built more simply than a commit on `main`: each file
is uploaded separately and listed in one tree, with no text inside the tree and no
partial trees (§4.7). Conflicts are few and rarely large, so the savings of §4.7 are
not worth a second copy of that machinery. The tracked record of the file is marked "in conflict", and from then
on the drain does not decide it with the rules of §4.3 any more; it follows the
conflict rules of chapter 5 until the person resolves it.

A conflict can also first appear in phase 5, when the drain compares a received
version with the live vault file (§4.11). Such a conflict is not pushed anywhere in
this drain; the next drain treats it as an existing conflict.

What a conflict copy contains, how the conflict branch is named, and how a conflict
ends are described in chapter 5.

## 4.10 Joining the conflict branch to main

When the last conflict on this device is resolved, the conflict branch has done its
job: everything the person wrote while deciding is on it, and the decided versions
are on `main`. The drain then joins the branch to `main` with a merge commit and
deletes the branch's name (§0.4). This step is called *finalize*. It runs once per
drain, after the last batch, and only if a conflict branch exists and the conflict
ledger is empty.

The merge commit is unusual: **its file list is `main`'s file list, unchanged.** Its
parents are the head of `main` (first) and the tip of the conflict branch; its only
effect is that the branch's commits become part of `main`'s history. GitHub's own
merge function is never used, for a good reason: at this point the branch holds only
superseded versions — the person's drafts while the conflict was open. A content
merge of the branch into `main` could only fail (and leave the drain stuck) or,
worse, succeed and bring an old draft back over the version the person finally chose.
Putting `main` first among the parents keeps the "main line" of the history — what
`git log --first-parent` shows — free of the drafts.

Finalize runs once, **after** all batches, not after each one: a merge commit moves
`main` under the batch that is pushed next, and between batches a new conflict may
still be born (§4.9), which would make the merge premature.

The merge commit is placed on top of the head the drain already knows — its last
push, or the head it read at the start — not on a head read again at that moment. A
commit another device pushed in between would otherwise sit under the merge commit
and, through the anchor (§4.11), be taken as received without its files ever
reaching this vault. If `main` has moved, GitHub refuses the merge commit, and the
merge waits for the next drain, which first receives the other device's commit.

Finalize is safe to repeat. Before merging, the drain checks whether the branch's tip
is already part of `main`'s history (a previous drain merged it and was interrupted
before deleting the name); if so, it only deletes the name. If the branch is already
gone, it only forgets the name. If GitHub refuses to move `main` to the merge commit
(422: another device pushed in that moment), the drain does not retry: it keeps the
branch and its name and leaves the merge to the next drain. The unused merge commit
is not part of any branch and does no harm.

When the merge succeeds, the merge commit becomes the head that the anchor will
record (§4.11, "Wrapping up"). The name of the conflict branch is forgotten only by
a finalize that really merged or found the branch gone — never because "there are no
conflicts right now", since a branch with the person's drafts on it must not be
orphaned.

## 4.11 Writing the vault and wrapping up

### The vault phase

After the batches and finalize, the drain goes through every tracked file once more
and brings the vault in line. For a file in conflict it places or updates the
conflict copy (chapter 5). For every other file it first asks: did anything come from
GitHub for this file? If the tracked base and remote are the same version, nothing
did — the file was only sent, the vault already has it — and the file is skipped.

Otherwise the drain reads the file **as it is in the vault now**. It does not trust
the batch: the batch may be many batches old, and the person may have edited the
file since. To avoid reading and hashing every file again, it first compares the
file's size and modification time with those in its baseline; if both match, the
file is taken to be the baseline version without reading it. Otherwise it reads the
file and computes its fingerprint. A file that has disappeared is treated as
**deleted**, not as "no version": "no version" would mean "unchanged" (§4.3) and
would silently bring the file back.

Then the file is decided once more, with the same rule (§4.3): base and remote from
the tracked record, local from the vault. The result is acted on:

- **The vault already has the result** — nothing to write.
- **A version to write** — the drain writes it (from the merge, from the sync store,
  or downloaded from GitHub), with the crash-safe write of chapter 6, so once the
  plugin's next start has finished or undone an interrupted write, the file holds the
  old content or the new. A received deletion removes the file;
  before removing, the drain keeps its last content for the Deleted bin.
- **A conflict** — the drain places a conflict copy with the remote version next to
  the file and marks the file in conflict (§4.9).

A few cases are handled on the way:

- **"Same" means the same after normalization.** The person can ask the plugin to
  normalize text files it writes (for example, to one line-ending style). The vault
  then holds a normalized copy of a remote version whose fingerprint on GitHub is
  different. Wherever the drain asks whether a local version is the remote one —
  when it checks for a version an interrupted drain wrote (§4.5), when a batch file
  has no base (phase 3), and in this phase — it accepts both the exact version and
  its normalized form; otherwise a file the drain itself wrote would look like a
  local edit, and then like a conflict.
- **Names this device cannot use.** A file name that is legal on a desktop may be
  illegal on a phone. Such a file is written under a cleaned-up name (and, if that
  name is taken, the first free name with " (2)", " (3)" …). The baseline still
  records the original name, so the next Commit sees the original as deleted and the
  new name as added: on GitHub the file is renamed, and every device agrees again.
- **Files the drain never removes.** A received deletion is not applied to the
  plugin's own folder (`<configDir>/plugins/git-easy-sync/`), to the root
  `.gitignore` and `<configDir>/.gitignore`, or to files directly inside configDir
  (chapter 2, §2.8). (The plugin also manages `<configDir>/plugins/.gitignore`, but that
  file never reaches GitHub: its first rule hides it.) The file's baseline is still
  removed, so the next Commit finds it as a new file and
  sends it back: these files protect the plugin and the vault, and are restored on
  purpose. Such a refused deletion is not reported as received, and it does not
  count as removing a plugin.
- **The plugin's own code** is never written live; a new version of it is set aside
  and installed at the next start (chapter 7). Its tracked record is dropped, so its
  baseline stays at the old version until the new one is installed.

**What can go wrong here.** If the network or the token fails while the drain needs
something from GitHub in this phase — the content to write, the size for a merge —
the whole drain stops, and the next drain repeats the whole phase. It never skips the
one file and carries on. The reason is the next step: at the end the drain records
every tracked file's remote version as its new baseline. A skipped file would get a
baseline claiming content it never received, the next Commit would read the old
content as a local edit, and send it — silently rolling the file back on every
device. The only files the drain skips are those whose content GitHub confirms it
does not have (a damaged repository), or for which the decision rule fails for a
reason other than the network (a version that should exist is missing): such a file
is removed from the tracked files, so no false baseline is written, and noted in the
recheck list (§4.5).

The overview says the drain "looks at the file again just before writing" it. It does
so twice: it reads the file at the start of its turn in this phase and decides with
what it read; then, right before writing or removing it — after any download or merge
in between — it checks the file's size and modification time again. If they changed,
the person saved the file meanwhile: the drain leaves it alone in this drain. The file
leaves the tracked files (no baseline is written for it) and is asked about again; the
edit stays, the next Commit records it, and the next drain merges it with the remote
version. What remains is the instant between that last check and the write itself.

After the last file, the drain removes folders that the sync left empty (chapter 2, §2.11).

### Wrapping up

When every tracked file has been handled, the paths this drain answered leave the
recheck list (§4.5). Then the drain records its result, in this order:

1. **Baselines.** Each tracked file's remote version becomes its baseline; a file
   deleted on GitHub loses its baseline. (Files skipped in phase 5 and the plugin's
   own code are no longer tracked, so their baselines do not change.) The progress
   log is then emptied.
2. **The conflict ledger** is checked against the vault and saved.
3. **The anchor** becomes the head the drain ended on — the last commit it pushed or,
   if it pushed nothing, the head it read at the start, or the merge commit of
   finalize — together with the name of the conflict branch, if one is still open.
   The anchor is never a commit whose changes the drain has not received.
4. **The drain journal** is deleted. Its absence tells the next drain that this one
   finished.
5. **The sync store** is cleaned: versions that nothing names any more are removed.

Step 2 must come before step 4: after the journal is deleted, the ledger is the only
record of which files are in conflict.

A baseline written here records the file's size but writes its modification time
as zero. A time read now could already belong to an edit the person made after
the write, and would hide that edit from every later Commit; a commit date could
coincide with a real file time by chance; zero can do neither (chapter 1, §1.7.2). When the baseline's version did not
change — the file was only sent, or a redone drain settles it again — the time and
size already recorded are kept, so the next Commit does not have to read those files
again.

## 4.12 Errors, limits and Cancel

A drain ends with one of these results:

| Result | Cause | What the person sees (chapter 9) |
|---|---|---|
| ok | Everything done. | The sync summary ("Sync done — N sent, M received"). |
| cancelled | The person pressed Cancel. | Nothing alarming; the next sync continues. |
| network error | A request got no answer, after retries. | "Sync failed: network error"; the sync icon turns red until a sync gets through. |
| token expired | GitHub refused the token (401, or a 403 that is not the request limit). | A message to renew the token; the sync icon is red. |
| rate limited | GitHub's request limit is used up (a 429, or a 403 whose headers say so). | "Sync failed: GitHub request limit. Try again after 11:15"; the sync icon turns red. |
| too many pushes | Five refusals in a row (§4.8). | "Sync failed: other devices are syncing. Try again in a minute"; the sync icon turns red. |
| conflict push failed | The conflict branch could not be updated three times (§4.9). | "Sync failed - see Settings". |
| unknown repo | GitHub does not know the repository, or the token cannot see it (§4.7). | "Sync failed - unknown repo. See Settings for details"; the sync icon turns red. |
| branch missing | The branch does not exist and creating it was not confirmed (§4.7). | A Sync the person started asks whether to create it; an automatic run only logs it. |

Every other error ends the drain with that error and "Sync failed - see Settings" —
for example, a repository too large for the file list (§4.5). Nothing is half-saved:
the next drain starts again from the last completed batch.

**When a sync cannot reach GitHub.** Three of these results mean the same to the
person — nothing is wrong with the vault or the settings; wait, then sync again —
and the plugin treats them alike:

- **No network.** A request that got no HTTP answer at all — the connection dropped,
  the name did not resolve, the request timed out — is recognized in one place,
  where the GitHub client hands the request to the network: whatever the platform
  reported ("Failed to fetch" on a desktop or Android, "Load failed" on an iPhone),
  it becomes a *network error* there.
- **Other devices kept syncing at the same time** — the five refusals of §4.8.
- **GitHub's request limit is used up.** GitHub says so with a 429, or with a 403
  whose headers report the limit spent (`x-ratelimit-remaining: 0`, `retry-after`);
  the same headers say when to try again. The client recognizes this for every
  request, before anything reads the status, so a spent limit is never mistaken for
  an expired token. When GitHub's own wait is short (`retry-after` of a few seconds,
  adding up to no more than half a minute), the client waits exactly that and asks
  again, and the person notices nothing; a longer, unknown or hourly wait stops the
  sync at once — asking again cannot succeed before then.

When a drain ends for one of these reasons, the plugin records the reason and the time
(and, for the limit, when it resets) in a small file, `.runtime/.sync_network_error`.
While the file is there, the sync icon is red, and hovering it says why and what to
do: "Sync failed: no network (10:31). Click to try again", "… other devices kept
syncing at the same time (10:31). Try again in a minute", or "… GitHub's request limit
is used up (10:31). Try again after 11:15". Settings shows the same with the date. A
click is an ordinary Sync. The first request of a later sync that gets an answer
removes the file, and when that sync ends the icon is normal again. Because it is a
file, the red icon and the Settings line survive a restart. An expired token
outranks all three: its own red icon and message come first, since nothing helps
until the token is replaced.

**Retries.** One layer retries, and it has a limit (I6). The GitHub client repeats
a request that got no answer or a temporary one — 5xx, 409 on a write, and 422 on
anything except moving a branch — up to six attempts, waiting 1, 2, 4, 8 and 16
seconds, about half a minute in all. The drain does not retry a network error a
second time: a second layer on top of the first would multiply the wait without a
network to minutes before the person heard anything. A refusal to move `main` (422)
is not retried by the client either: it is handled by the restart of §4.8. When the
attempts are used up, the drain stops and leaves its records for the next attempt.

**Cancel.** The drain checks for Cancel before each batch, before each file of a
batch, before sending a batch, before finalize, and before each file of the vault
phase; a Cancel also stops a request or a merge that is in progress. That stop is
one shared signal for every request to GitHub, and it is lowered again when the drain
ends, however it ends; otherwise every request outside a sync (the History list of
versions, a Commit's repository check) would be refused as "Sync cancelled". A cancelled
drain saves nothing extra: what it has already completed — batches on GitHub and their
saved records, files already written to the vault — stays, and the journal tells the
next drain to repeat the rest. Chapter 6 explains why stopping at any of these points
is safe.


## 4.13 Which phase keeps which promise

| Promise (§0.7) | Kept by |
|---|---|
| **I1** — no local change is lost silently | Every batch is either sent to `main` or, file by file, to the conflict branch (§4.7, §4.9); a batch leaves the queue only after GitHub confirmed its commit; the final tree is always created (§4.7). |
| **I2** — no remote change is overwritten silently | `main` is never forced (§4.1); a refusal rereads the whole range (§4.8); every file is checked against the head before sending (§4.6); the comparison's 300-file cut and a rewritten history are detected (§4.5); the vault is read fresh before writing (§4.11). |
| **I3** — synchronization settles | Skipped files are asked about again (§4.5); a deferred finalize is retried by the next drain (§4.10). |
| **I4** — a batch is all-or-nothing for the drain | The drain takes whole batches from the queue (chapter 3) and makes one commit per batch. |
| **I5** — the bookkeeping stays consistent | Records are saved in a fixed order after each batch (§4.7) and at the end (§4.11); a stop after five refusals saves nothing (§4.8); a skipped file leaves the tracked files (§4.11). |
| **I6** — nothing retries forever | Six client attempts per request, five refusals, three conflict-branch attempts (§4.12). |
| **I7** — a crash after any batch is harmless | Nothing is decided before it is reached (§4.4); the vault is touched last (§4.2); chapter 6. |

---

## 4.14 Implementation notes

### 4.14.1 Where the code is

The drain is one function, `drainOnce` in `src/sync2/drain.ts`. `Sync2Manager`
(`src/sync2/sync2-manager.ts`) starts it: `syncAll()` runs a Commit and then a drain,
`resumeQueue()` only a drain, `commitOnly()` only a Commit. One guard lets only one
Sync or drain run at a time; a second request is answered "busy". Before
`drainOnce`, the manager restores the managed `.gitignore` files (chapter 2, §2.5) and
checks which repository it works with. While one is recorded, that is the one — the
Settings fields are not read (chapter 1, §1.5.1: no change on the fly). With none
recorded (the first sync of a device, or the first after a Reset) it takes the fields,
but records them only after GitHub has confirmed that the repository exists — and never
when sync state is already on disk: then the record was lost, the plugin data is
damaged, and it refuses before asking GitHub (chapter 1, §1.5.1). Until
then nothing is recorded: without a network the Sync ends as a network failure (a
Commit says "Commit waits for GitHub: initial commit"), and a repository GitHub does
not know ends as "unknown repo" with a red sync icon. The same check runs at the start
of every Commit, so a Commit asks GitHub only this, and for the last synced version
of a note that suddenly became empty (chapter 6, §6.8); it never sends anything.

| Phase / part | Code |
|---|---|
| Prepare | `drainOnce`: `siblingTx.recoverIfNeeded` (also at the plugin's start, `initSync2` — chapter 5, §5.5), `replayProgress`, `sweepSyncStore` |
| Restart block (start, and after every 422) | `processConflicts` (the ledger against the vault, chapter 5) → token check → `journal.load` → `getGuardedHead` → `liftHolds` (install held plugin updates, chapter 7) → discovery (and writing down the links it skipped under) → asking again about links that are gone → folding (adding discovered changes to the tracked files) → conflict-branch name from the anchor record → `.recheck-paths` → `applyHolds` (hold back new plugin updates, chapter 7) |
| Discovery (layer 1) | `src/sync2/discovery.ts`: `getChangedFilesFromGitHubRepo`, `COMPARE_FILES_CAP = 300` |
| Asking again about what a link held | `drain.ts` (`linksWaiting`, the re-ask in the restart block, the epilogue's `recheckLinks`); the comparison `changesUnderLink` in `discovery.ts`; the link questions `ChangeDetector.heldBy` (rules, then the link: what to write down) and `ChangeDetector.linkHolding` (the link alone: is a written-down name still held?), both → `LinkCheck.holder` (`link-check.ts`); the names in `hot-metadata.ts`; tests `drain-links.test.ts`, integration `links/outside-link-reask.test.ts` |
| Layer 2 | `drain.ts`, before the short-circuit; `LAYER2_TREE_THRESHOLD = 4`; `getContentsMetadataAtRef` in `src/github/client.ts` |
| The decision rule | `_diff3` in `src/sync2/diff3.ts`; text merge `mergeBlobs` (worker); line endings `three-way-merge.ts` |
| Plugin version rule | `resolvePluginCollision` in `drain.ts` (chapter 7) |
| Queued entries left out of the set | `withoutPathsOutOfSet` in `drain.ts`, right after `claimBatch`; the question is the `isSyncable` dep (`drain-deps.ts`, bound to the drain's scope in `Sync2Manager.buildDeps`) |
| Sending | `src/sync2/tree-accumulator.ts` (`addFileToTree`, `MAX_INLINE_BYTES = 1_000_000`, `UploadedBlobs` in `<batch>/uploaded-blobs.json`); `pushCommitFromTree` in `client.ts` |
| Guarded head read | `MainHeadGuard` in `src/sync2/drain-deps.ts` (10-second window) |
| Refusal cap | `ERROR_422_CAP = 5` in `drain.ts` |
| Finalize | `drain.ts`, after the batch loop; `createMergeCommit`, `updateMainRef` |
| Vault phase | `drain.ts`, the loop over `state.trackedFiles`; writes through `VaultFileReader` (`src/sync2/vault-file-reader.ts`) |
| Wrap-up | end of `drainOnce`; baseline stats `vault-step-progress.ts` (`keepProvenStats`) |
| Network failures | classified in `GithubClient.timed` (`asTransportError`, `src/github/client.ts`); retried by the client's `retryUntil` (`src/utils.ts`); the drain's boundary `NetworkBoundary` (`src/sync2/network-boundary.ts`) only returns the error and clears the mark; the mark is written by `Sync2Manager.drain` and read by `main.ts` (`refreshNetworkErrorUI`) |

Commit messages are built in `src/sync2/commit-message.ts`: `Sync at …` for a batch,
`Conflict at …` for the conflict branch, `Merge conflict-branch at …` for finalize,
`Init at …` for the first commit into an empty repository.

### 4.14.2 Names in the code and in this chapter

| This chapter | Code |
|---|---|
| tracked file | `TrackedFile {base, remote, isManualConflict}` in `state.trackedFiles` |
| decision rule | `_diff3`; its answers `{kind: "file"}`, `"manual-conflict"`, `"plugin-dispatch"` |
| rows of §4.3 | comments in `diff3.ts`: row 1 = 2.a, row 2 = 2.b, rows 3–5 = 4.1.a–d and 4.2, rows 6–7 = 4.3–4.5.d, rows 8–9 = 4.6.a–b, row 10 = 4.7, row 11 = the merge after 4.7 (`mergeBlobs`); `.gitkeep` = 2.c; configDir = 3.a–3.b; managed `.gitignore` version lines = inside 4.2 and before the merge |
| deleted version | the `DELETED` mode and `DELETED_SHA_HASH` (40 zeros) |
| layer 2 correction | `Layer2Correction`, returned as `layer2Corrections` |
| finalize | the `FINALIZE` block |
| vault phase | the *Vault-step* |
| wrap-up | the *epilogue*, steps 1–5 |
| same after normalization | `samePulledForm` |

### 4.14.3 Design decisions

**Why the whole drain, not each batch, is the unit of work.** Writing the merged
files back into the vault after every batch would write intermediate versions, write
files the person may be editing at that moment, and on a crash leave the vault in a
state that belongs to no single point of the history. Keeping
tracked files across all batches and writing the vault once, at the end, removes all
three problems. What the vault phase needs to know is in the tracked files, and the
drain journal keeps them across a crash.

**Why the rolling base and not the baseline.** See §4.4: the baseline is the same
for every batch made offline, so a person editing the same line twice conflicts with
themselves.

**Why each batch is decided when it is reached.** A plan for every batch worked out
at the start would, after an interruption in the middle of sending, be computed
against a head that no longer holds, half of it applied. Deciding each batch when it
is reached leaves no such state.

**Why files are processed one at a time.** Processing several files of a batch in
parallel would need a limit on how many run at once and a way to share a download
two files need. Sequential processing removes both problems and keeps one file in
memory, which is what a phone can afford; between batches parallelism is impossible
anyway (§4.2).

**Why a 422 restarts the batch instead of retrying the push.** Retrying the same
commit on the new head would send a decision made against the old head. A restart
redoes the decision, and it reuses the code that handles a real crash, so there is
one recovery path, not two.

**Why the comparison and not a walk through the commits.** Reading the commits
between the anchor and the head one by one costs a request per commit and has to
reason about merge commits. The comparison is one request; its one weakness, the
silent 300-file cut, is covered by the full file list. The 300-file limit is fixed for
the API version the plugin pins in every request, so the drain does not need to
discover it at run time.

**Why the full file list is compared with the baselines.** When the comparison
cannot be used (no anchor, or the history was rewritten), it would be simpler to
treat every remote file as having no base. Then every file whose two versions differ
would be a conflict (row 5). Comparing with the device's own baselines keeps a real
base for every file the device has synced before, so a rewritten history costs
nothing more than one larger request.

**Why a very large repository stops the drain.** GitHub cuts the full file list off
at about 7 MB, and a cut list would read every missing file as deleted. The plugin is
built for vaults of up to about 20 000 files; beyond that it stops with a clear message
rather than syncing part of the vault.

**Why finalize does not read the head again.** A fresh read would let the merge
commit sit on top of whatever another device had just pushed, and the anchor would
then claim that commit as received. Using the known head costs nothing when no one
else pushed, and when someone did, GitHub's refusal turns the case into the
ordinary deferred merge.

**Why `HEAD` requests for the layer-2 check.** The documented way to get a file's
fingerprint at a commit (`GET /contents`) also returns the content (up to 1 MB,
base64-encoded, a third larger than the file), so the check would download the
whole batch. The `ETag`
of a `HEAD` request is not a documented promise, so the drain checks that it looks
like a fingerprint and falls back to `GET` otherwise; if GitHub ever changed it, the
result would be a loud failure (an unknown fingerprint), never a silent one.

**Why layer 2 is not skipped for files discovery already reported.** It would save a
request in exactly the cases where a request is cheap, and remove the check where it
matters most. Layer 2 is an independent check of a different belief: discovery
compares the repository with the baselines, layer 2 compares it with what the drain is
about to send.

**Why the remote time is the commit's stored date and not "now".** A drain that sends a
batch and is interrupted is redone; the redone drain reads the time back from the
commit. If the time had been "now", the run that finished and the run that was redone
would disagree, and the newest-edit rule could pick differently. The stored date is
the time of the edit, not of the sending, so a device that edited earlier but synced
later does not win a configDir tie by being late.

**Why a new device's settings lose to the repository.** In configDir a file with no
base on one device and a different version in the repository is most often a fresh
device's default settings. Letting them win would reset the settings every other
device shares. The person can change the setting again on the new device; it then
has a base, and the newest edit wins as usual.
