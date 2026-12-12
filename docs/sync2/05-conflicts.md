# 5. Conflicts

Part of the SYNC2 reference ([overview](../SYNC2.md)). This chapter assumes the
overview — §0.4 above all — and chapter 1 ([Data Model](./01-data-model.md)), whose
records it uses: the conflict ledger, the drain journal, the anchor, baselines and
the sync store. Chapter 4 ([The Drain](./04-drain.md)) decides *that* a file is a
conflict (§4.3) and sends its local version to the conflict branch (§4.9, §4.10);
this chapter explains what happens from there until the conflict ends.

How to read it:

- §5.1 says what the conflict machinery has to achieve.
- §5.2 follows one conflict from birth to end, with the example of chapter 1. If
  you read only one section, read that one.
- §5.3–§5.7 go through the parts: the conflict branch, the conflict copies, how a
  copy is replaced safely, when a conflict is still *in force* and how the person
  resolves it with files, and copies the engine did not make (*synthetic* copies).
- §5.8 covers errors and limits; §5.9 shows which part keeps which of the promises
  I1–I7.
- §5.10 holds implementation notes — code locations, names, and the design
  decisions with their reasons. It can be skipped on a first reading.

---

## 5.1 What conflicts have to achieve

A conflict is the one situation the engine cannot settle on its own: two devices
changed the same file, the changes cannot be combined (the rules of §4.3), and only
the person knows which version, or which mix of them, is right. Everything in this
chapter serves four requirements that follow from §0.4:

- **Nothing is lost while the person decides.** The other device's version is in
  the vault as a conflict copy; this device's version stays in the person's file and
  is also kept on GitHub, in the device's private conflict branch, together with
  every further version a Commit records while the conflict is open. The exceptions
  are narrow and deliberate (§5.8): a copy removed because the other side deleted the
  file is kept only in the Deleted bin, whose restore view is not built yet, and only
  until the next successful Sync; and an edit
  typed into a copy while the drain is updating it can be replaced.
- **The disagreement stays on this device.** `main` keeps the other device's version
  until the person decides; no half-decided state reaches other devices, and the
  copy itself is never synchronized.
- **Deciding needs nothing but files.** Deleting, renaming or editing files is the
  whole interface (§5.6). The engine reads the result from the disk; it never asks.
- **The rest of the vault keeps syncing.** A conflict holds back its own file, not
  the other files of its batch and not the other batches. The one exception is a
  conflict in a `.gitignore`, which decides what a Commit records at all and stops
  the Commit until it is resolved (§5.7).

What makes this hard is time. A person may leave a conflict open for a week. During
that week the other device keeps sending new versions, this device keeps editing,
drains are interrupted, the plugin is restarted, and the person may resolve the
conflict at any moment — including in the middle of a drain. The conflict therefore
needs its own durable record (the ledger, §1.5.6) and rules that hold whatever order
these events come in.

## 5.2 The life of one conflict

The example continues chapter 1 (§1.4, steps 4–6). Ann's laptop holds **L** in
`ideas.md`; her phone sent **P**; both edited the same sentence.

**Birth.** The laptop's drain decides `ideas.md` with base **B** (the version both
devices last agreed on), local **L** and remote **P**. Both changed, and the
line-by-line merge fails because they changed the same lines (the last row of the
decision table, §4.3). The drain:

1. sends **L** to the laptop's conflict branch, in a commit made right after the
   batch's commit on `main` (§4.9); the branch is created now if this is the
   device's first open conflict (§5.3);
2. records the conflict in the ledger: the version on the branch (**L**) and, for
   now, an empty list of copies;
3. marks the file "in conflict" in the drain journal, so the rest of this drain
   never sends `ideas.md` to `main`;
4. in the *vault phase* — the drain's last step, which writes the vault (§4.11) —
   writes the copy
   `ideas.conflict-from-phone-2026-11-05T10-31-07Z.md` holding **P** next to Ann's
   file, and adds it to the ledger entry.

Ann's file is not touched. The baseline of `ideas.md` becomes **P** — that is what
`main` holds; the disagreement lives in the ledger, not in the baseline.

**Open.** Ann keeps writing. The Commit compares `ideas.md` not with its baseline
but with the version on the conflict branch (§5.6), so an untouched **L** is not
recorded again, and an edit **L2** is recorded once. The drain sends **L2** to the
conflict branch, never to `main`, and the ledger's branch version becomes **L2**.
The copy is left as it is.

**A new version from the phone.** Meanwhile the phone sends **P2**. The laptop's
drain does not add a second copy for it: it carries the phone's change into the
existing copy (§5.4), so the copy holds **P2** and keeps any edit Ann made in it.
Only if that is impossible — Ann edited the copy on the same lines — does a second
copy appear next to the first.

**Resolution.** Ann deletes the copy: her version wins. From that moment the
conflict is no longer in force (§5.6). Her next Commit compares `ideas.md` with its
baseline again (**L2 ≠ P2**: an ordinary change) and records it; the drain sees the
copy is gone, removes the ledger entry, and sends **L2** to `main` like any other
change.

**End.** With no conflict left on the laptop, the drain joins the conflict branch to
`main` with a merge commit that changes no files and deletes the branch. This step
is called *finalize* (§4.10).
Every version Ann wrote while deciding — **L**, **L2** — stays in `main`'s history.

**The ending without a decision.** Had the phone *deleted* `ideas.md` instead of
sending **P2**, nothing would have been left to choose: the phone withdrew its
version, and "edited here, deleted there" is always settled for the edit (§4.3). The
drain closes the conflict on its own, removes the copy through the same path
as any file deleted on GitHub — which first puts it in the plugin's Deleted bin —
and leaves Ann's file alone. Her next Sync sends it back to `main` (§5.4, "A
deletion on GitHub").

## 5.3 The conflict branch

**One per device.** Each device that has open conflicts owns one branch, named

```
git-easy-sync-conflicts-<device label>-<YYYYMMDDhhmmss>-<mmm>
```

(the device label is the device's name, which the person gives it in the setting
*Device label*, §0.1; UTC time, milliseconds last; in the label every character other than a letter, a
digit, `-` or `_` becomes `_`, `-` and `_` are trimmed from both ends, and an empty
result becomes `unknown` — "My Phone" gives `My_Phone`). The time in the name keeps two devices
with the same label apart. One branch serves all the device's conflicts at once;
it is never read or merged by another device.

**Created when first needed.** The name is chosen the first time the drain has to
ask whether a version is already on the branch (below), and it is written into the
drain journal *before* the first request that touches the branch, so a kill can
never leave a branch whose name the device does not know. (After a power loss
that save can be lost while the branch exists — chapter 6, §6.1.) Between drains the name is
kept in the anchor record (§1.5.1). A drain with nothing for the branch never chooses
a name, so an empty Sync costs no extra request for it. A new branch starts at the head of `main` the drain already
holds (§4.9): it shares `main`'s history, which GitHub needs to compare the two.

**One commit per batch.** All conflicted files of a batch go to the branch in one
commit, `Conflict at <local time> (<device label>)`, made right after the batch's
commit on `main` and dated *now* (when it was sent). Each commit's file list is the
branch's previous file list plus this batch's versions — the branch is not moved
onto newer `main` commits. A deletion on this side (Ann deleted the file the phone
changed) is sent as a deletion entry; on a branch that does not exist yet it is not
sent at all, because there is nothing to delete.

**Checked before every push.** Before sending a version to the branch, the drain
asks whether it is already there: first the ledger (the version the device last
sent), and only if the ledger does not confirm it, GitHub (the file's fingerprint on
the branch). So a drain that is redone after a crash does not send the same version
twice. The branch's head is never saved: the drain reads it from GitHub when it first
needs it and again before every push. If GitHub refuses a push (422 — which should not happen on a branch no one
else writes), the drain re-reads the head and tries again, three times in all; then
it stops without saving, and the batch is redone by the next drain (§4.9).

**Joined to `main` at the end** by finalize, when the ledger has no conflicts left
(§4.10). Only finalize deletes the branch; within a drain, only finalize forgets its
name (outside a drain, see "Branches left behind").

**If the branch disappears.** If someone deletes the branch on GitHub, the device
keeps its name. The next version sent to it re-creates the branch under the same
name, starting at the current head of `main`; the versions that lived only on the
deleted branch are gone with it. If nothing more is sent, finalize finds the branch
missing and simply forgets the name.

**Branches left behind.** Reset, a change of repository or branch in the settings,
and the recovery that sends the whole vault again (§4.7) forget the branch name
without deleting the branch. The branch stays on GitHub with the person's versions
on it, never merged. The plugin never lists or deletes conflict branches it does not
know: a branch on GitHub may be another device's open conflict, and deleting it
would destroy work. So every Reset with an open conflict leaves one more branch, and
that is accepted: Reset is an emergency step, and what it promises is that no data
is lost, not that the repository stays tidy. The person may delete such branches when
they no longer need them.

## 5.4 Conflict copies

**What a copy is.** A conflict copy holds the other side's version of a file, next
to the file itself:

```
<folder>/<name>.conflict-from-<device label>-<YYYY-MM-DDThh-mm-ssZ>.<extension>
```

The device label is the one that sent the version (`unknown` for a commit not made
by this plugin), made safe for a file name on every platform — the characters
Windows forbids in a name (`" < > : | ? * \`) and those that break Obsidian's links
(`# ^ [ ]`) become look-alike Unicode characters, then `(` `)` become `[` `]`, so "Mac (work)" gives `Mac [work]`. The time is the date of the last commit that changed the file — for
this plugin's commits, the moment the other device's Commit recorded the version
(chapter 3) — in UTC, to the second, never the moment the copy was written. A commit
with no date gives a 1970 name.
A name that starts with a dot has no extension in this sense (`.gitignore` gets
`.gitignore.conflict-from-…`). The copy's name is never stored: everything that
needs it computes it from the file's path, the label and the time.

**Never synchronized.** A file with a copy's name is never recorded by the Commit,
pulled or pushed. The rule is built into the engine and repeated in the managed root
`.gitignore` (chapter 2, §2.5). Edits made in a copy therefore exist only in this vault.

**What the ledger keeps per copy.** Three things:

- its identity — the label and the time, which give its name;
- its *origin* — the version of `main` the copy was last made from; the next new
  version from GitHub is merged against it (below);
- a measurement of the file as it is on disk — fingerprint, size, modification
  time — refreshed whenever the size or the time changes, so the copy is not read
  again while nobody touched it.

The copy's own content is not kept anywhere else. While a conflict lives, the sync
store keeps the branch version and each copy's origin (chapter 1, §1.7.5), so the
drain does not download them again; the copy's current content is not kept — it may
contain the person's edits and lives only in the vault.

**How a copy is born.** In three places, all in the drain:

- **after a conflict in a batch** — the vault phase writes the first copy of a file
  the batch put in conflict (§5.2);
- **in the vault phase itself** — the drain compares a received version with the
  live vault file and finds a conflict the queue did not carry (§4.11). Nothing was
  sent to the branch yet, so the ledger's branch version starts as the received
  version. The person's file differs from it, so the next Commit records the file as
  it is, and the drain sends it to the branch — creating the branch if finalize had
  just joined and deleted the previous one in the same drain;
- **when a newer version cannot be carried into an existing copy** — below.

Every copy is written through one function that first tells the ledger the name is
coming, then writes the file atomically. That order matters for the clean-up of
synthetic copies (§5.7). A new copy does not write over a file that is already
under its name: a conflict's first copy keeps such a file when the name carries a
real commit date (it is then normally the same version's copy, §5.8, Reset; under a
1970 name the file is written over), and a second copy keeps it always (§5.8,
accepted limits). Only the replacement of a copy (§5.5) writes over a file under the
new name — normally there is none, and when the new name equals the old one the new
file is the old copy merged with the new version.

A copy goes next to the person's file, in the same folder, and that folder may be
gone. This happens when the person deleted or renamed it on this
device while another device changed a note inside. Obsidian makes no folder for a
write, so the drain makes the folder again first. Otherwise the copy's write would
fail, and so would every Sync after it, since each one would try the same write again.
The folder that comes back holds only the copy. Its `.gitkeep` goes back to GitHub
with the next Commit, so the folder is there on the other devices too. The other
device's version of the note keeps it there anyway, until the person resolves the
conflict and removes the folder.

**A newer version from GitHub.** While a conflict is open, every version the other
side sends replaces what the drain knows of the remote side of the file (the
*remote half* of its tracked record, §4.2); its content is downloaded only in the
vault phase, when the copy is updated. There the drain takes
the newest copy as it is on disk — with any edits the person made in it — and merges
the new version into it, using the copy's origin as the common ancestor:

| Result of that merge | What happens |
|---|---|
| the copy is unchanged by it (the copy already holds that version) | nothing is written; the origin moves to the new version |
| a new content (the copy was untouched and simply becomes the new version, or the person's edits and the new changes combine) | the copy is **replaced**: the new file, with the new version's label and time in its name, takes its place (§5.5) |
| the person edited the copy, and the merge fails (same lines edited, a binary file, a file over the merge size limit) | a **second copy** is added holding the new version as received; the first stays, with the person's edits (unless the second copy's name is already taken — §5.8) |

An untouched copy is never merged: it equals its origin, so it simply becomes the new
version, whatever its type or size. A binary copy therefore gains a second copy only
if the person changed it. The vault phase makes at most one update to a file's
copies per drain. The newest copy (the last in the ledger's list) is always the one
new versions are merged into; older copies are left alone.

The origin is the other side's version, not this device's: merging against this
device's version (the branch version) would show the other device's repeated edits
of the same line as a clash every time and add a copy each round. If the origin's
content can no longer be found (neither in the sync store nor on GitHub — history
rewritten), only an edited copy needs it; then the drain merges against the branch
version instead, which may add a copy but never leaves the copy stuck at an old
version.

**A deletion on GitHub.** If the other side deletes the file while it is in
conflict, its version is withdrawn, and the conflict closes in the vault phase of
that drain, whatever the copies contain:

- every copy is removed through the ordinary path for files deleted on GitHub, which
  first puts it in the plugin's Deleted bin. The bin keeps the bytes of a copy the
  person wrote into until the next successful Sync, when it forgets everything
  older; the view that lists and restores them is not built yet (planned), so for
  now they can be taken back only by hand from the plugin's store. Putting it in the
  bin is best-effort: if that fails, the log
  says so and the copy is removed anyway. A copy directly in the settings folder
  (a copy of `<configDir>/.gitignore`) is never removed by a deletion from GitHub
  (chapter 2, §2.8); it stays as a synthetic copy (§5.7);
- the ledger entry is removed at once, and the log says "Conflict resolved
  automatically", with the reason `remote-deleted`;
- the person's file is not touched. With the file gone from `main` its baseline is
  dropped, so the next Commit records the file as new, and the drain sends it back to
  `main`; finalize then joins the branch.

When a Sync starts with a Commit (the default setting *Sync starts with commit*),
that Commit belongs to the next Sync: the conflict closes in the vault phase, after
this Sync's Commit has already run. A file
renamed on the other device looks to GitHub like a deletion plus a new file, so the
result is both files: the person's version under the old name, the other side's
under the new one.

**A managed `.gitignore` in conflict.** Two of the plugin's managed `.gitignore`
files — the root one and the one in the settings folder — carry a line with the
version of the plugin that wrote them (§2.5). When a copy of one
is written, the person's file is given the copy's version lines, so the version line
never shows up as a difference between the two.

## 5.5 Replacing a copy safely

Replacing a copy removes the old one, possibly with the person's edits in it, after
writing a new one. A crash in the middle must therefore never leave the ledger
pointing at a file that is not there, or a file the ledger does not know. Writing the
first copy and adding a second need no such care — their names are fixed, and a
drain that is redone simply writes them again. Removing copies when the other side
deleted the file (§5.4) needs none either: each removal can be repeated, and the
ledger is saved right after.

A replacement is a small transaction of five steps:

1. write a *mark* file (`.runtime/.sibling-tx-mark`) that names the old and the new
   copy, with a fresh random id;
2. write the new copy;
3. update the ledger — the new copy takes the old one's place in the list — and save
   it **now**, together with the id, which says "this replacement is committed";
4. remove the old copy (if it is already gone, that is fine);
5. remove the mark.

The copies are files the person sees and can edit, so a mark is looked for **at the
plugin's start**, right after the recovery of interrupted writes and before anything
shows or cleans conflicts (chapter 6) — not only by the next drain,
which could leave the copies half-replaced for hours. The drain still looks first
thing, for a replacement cut off without a restart — only a disk error inside one of
its writes can do that: the transaction makes no network request and has no point where
a Cancel stops it, so in normal operation it always runs to the end. At start the
look is skipped while an older instance of the plugin is still stopping its drain
after a reload: Obsidian does not wait for a plugin's unload, and that drain's mark
may be live. The checks run in this order:

- **The ledger no longer has the conflict** (the person resolved it in between):
  remove the new file only if it still matches the mark — then it is the
  transaction's own — and leave the old one, which is now an ordinary synthetic copy
  (§5.7).
- **The new copy is complete** (its size, then its fingerprint, match the mark):
  forward — finish step 3 if the saved id says it did not happen, remove the old copy
  if it still matches the mark and does not share the new copy's file name, remove the
  mark.
- **The new copy is missing or does not match:** backward — if step 3 was saved, put
  the old copy back into the ledger; if the old copy is no longer usable either, drop
  the last element of the list instead (older copies stay and keep the conflict open);
  never touch the old one. What is lost is one update of the copy, never data: the
  same drain finds the new version again (the anchor did not move) and writes the copy
  anew.

**A copy that does not match its mark is never removed by the recovery**: a torn copy cannot be told from one the person edited. But it keeps its
name, and the next drain repeats the replacement and writes the fresh copy under that
same name — so a torn copy is mended there, and an edit made to that copy after a disk
error inside the replacement, before the next Sync, is overwritten. Accepted: it takes a disk error and an edit of the conflict copy itself; after a
kill the recovery runs at start, before the person can open anything.

Neither platform lets the plugin force a file onto storage (no `fsync` in Obsidian
Mobile's file layer, none called by Obsidian on the desktop), so the transaction does not rely on write order surviving a
power loss. It relies on checking: every step can be detected afterwards by reading
the files, as long as the mark survives, and every step can be repeated. A power loss
can keep a later step and lose an earlier one — the mark's removal, say, but not the
ledger's save — and then nothing is left to check (chapter 6, §6.1). What stays outside this guarantee is a
plain local write or removal that fails in the middle of a replacement for a reason
of its own (another program holding the file); the transaction contains no network
request.

## 5.6 When is a conflict in force, and how the person ends it

**The rule.** A conflict the ledger records (a *tracked* conflict) is *in force*
while at least one of its copies exists on disk and differs from the person's file.
A copy that is gone, or that is byte-for-byte equal to the person's file, has nothing
left to say. Every part of the plugin applies this rule. It is written more than once
in the code — per copy, for the drain and the conflict editors, and in the *conflict
model*, a picture of all conflicts that the Commit, the conflict counter, the
conflict panel (the Diff Panel's list of conflicts, chapter 1, §1.5.1) and the check
before a Sync (§5.8) read (§5.10). One case is read
differently on purpose: a conflict whose first copy is not written yet holds the
person's file back from the Commit, but the counter does not show it until the copy
appears. If the person's file is gone and a copy exists, the
conflict is still in force: the person deleted their version, the other side changed
it, and that is a disagreement only the person can settle (§4.3: a local deletion
against a remote edit is always a conflict).

**What the Commit compares a file in conflict with.** Normally the Commit asks "does
the file differ from its baseline?" (chapter 3). For a file whose conflict is in
force, the question becomes "does it differ from the version on the conflict branch?"
— otherwise every Commit would record the unchanged file again, because it always
differs from the baseline (`main`'s version). The order is: the newest version
already queued for the file, else the branch version while the conflict is in force,
else the baseline. A conflict whose first copy is not written yet counts as in force.
Once it is no longer in force, the file is compared with its baseline again, so the
person's decision is recorded by the very next Commit and reaches `main` in the same
Sync.

**Resolving with files.**

| The person | Means | What follows |
|---|---|---|
| deletes the copy | "my version wins" | the Commit records the person's file; the drain removes the ledger entry and sends the file to `main` |
| renames the copy over their file | "the other version wins" | an untouched copy equals `main`'s version, so nothing is sent; an edited copy is sent as an ordinary change. The drain removes the entry |
| edits their file until it equals the copy, or the copy until it equals their file | "this is the result" | the drain removes the copy and the entry; the result goes to `main` |
| merges in the conflict editor and leaves it with the ← arrow | as above | the editor writes the result; when both sides end up identical it removes the copy itself |
| deletes their file and the copy | "the file goes" | the deletion goes to `main` |
| deletes only their file | — | still in force: the copy holds the other side's edit |

A file with two copies stays in conflict until every copy is gone or equal.

**Where the engine notices.** Two places, and neither writes anything outside a drain:

- **The conflict model** is recomputed whenever a file that belongs to a conflict
  changes (Obsidian reports it — except for files and folders whose names start
  with a dot, for which it sends no events), after each drain, when the conflict panel opens,
  when a conflict editor closes, and before every Commit. The counter, the panel and
  the Commit see a resolution at once.
- **The drain** applies it to the records: at its start, again each time GitHub
  refuses a batch and the drain starts that batch over (§4.8), and once more at the
  end — the *closing pass*. A copy that is gone leaves the list; a
  copy equal to the person's file is removed from disk and from the list; of two
  copies with the same content only one stays (below). An entry is removed only when
  this pass empties its list — an entry whose first copy is not written yet keeps its
  empty list and stays.

When the drain removes the last entry, finalize joins the branch in the same drain if
the start of the drain noticed it, or in the next drain if only the end did (finalize
runs between the batches and the vault phase).

**Duplicates.** Two copies of one file with the same content are one copy too many.
The one that stays is decided by a fixed order — a tracked copy before a synthetic
one, then the newer time in the name, then the name itself — the same order the
synthetic clean-up uses (§5.7), so the two can never remove opposite files.

**Only the drain writes the ledger** among the parts that work with conflicts — and
the plugin's start, which finishes or undoes a copy replacement the drain left
unfinished (§5.5). The conflict panel, the editors and the Commit only read it
together with the disk. (Outside conflict work, both Resets delete the ledger, and
the recovery that resends the whole vault empties it — chapter 1, §1.5.6.)

**What the person sees.** A conflict editor whose conflict was resolved outside it —
the copy deleted or made equal in the file tree — closes silently, without asking,
and its unsaved work is dropped; so does the editor of a copy the drain replaced
with a newer version (§5.4), whose new copy then appears in the conflict panel.

**Conflicts follow paths, not files.** If the person moves a file and its copy to
another folder, the conflict at the old path ends (its copy is gone) and the move
reaches `main` as an ordinary change; at the new path the pair is an untracked
(synthetic) conflict, still resolvable the same way.

## 5.7 Copies the engine did not make

A *synthetic* copy is a file with a copy's name that the ledger does not track (a
*tracked* copy is one the drain wrote and the ledger lists). They appear when the
ledger is lost or reset, when the person moves a file with its copy, when the plugin
proposes rules for an old `.gitignore` (it borrows the copy naming, with the device
label `Old gitignore files`, chapter 2, §2.10), or when the person makes one by hand.

Synthetic copies are listed in the conflict panel with their own mark and resolved
the same way, with files. They are not counted by the conflict counter, do not hold
back the person's file, do not keep finalize waiting, and do not trigger the question
before a Sync: only a tracked conflict holds a version back from `main`, so only a
tracked conflict leaves other devices waiting for a decision. One exception: a copy
of a `.gitignore` (tracked, or synthetic in the vault's top folder) that differs from
its file stops every Commit, every Sync and every "Pull … push stored commits" until
the person decides — the rules decide what a Commit records at all (chapter 2, §2.10). A run
the person started shows a window that names the files and offers to open the
conflict panel; an automatic run stops quietly, with a line in the log. Until the
person decides, their own rules apply, never the copy's.

**Three places remove copy files, and only these:**

1. **The drain** — tracked copies, and synthetic copies *next to a tracked
   conflict*, when they are equal to the person's file or a duplicate (§5.6); the
   old copy of a replacement and the new one of an undone replacement (§5.5); every
   copy of a file the other side deleted (§5.4);
2. **the conflict editor** — when the person leaves it with both sides identical, it
   removes the copy of that file;
3. **the synthetic clean-up** — synthetic copies that are equal to their file or
   duplicates, wherever it can see them: in Obsidian's list of the vault's files, and
   in the folders starting with a dot that the person chose to sync. Obsidian's list
   also holds what a link to outside the vault leads to; on a computer a copy that is a
   link, or behind one, is not the vault's — the clean-up never removes it, and the
   conflict panel does not list it (chapter 2, §2.3). It runs at plugin start, each time the conflict panel
   is focused, and on Ctrl/Cmd+R in the panel — next to a running drain, never
   waiting for it.

The clean-up is safe beside a drain for two reasons. It checks each verdict on disk
again right before removing a file, with the same order of survivors as the drain.
And it removes a file only if the file is untracked at that very moment — a check
that includes copies the drain has *announced* but not yet written, because every
copy the drain writes is *announced* to the ledger first (§5.4). A copy that vanishes while someone
else is looking at it counts as gone, never as an error.

The same holds for the moment of removal itself, and for the conflict editor's saved
session of a copy. Obsidian refuses to remove a file or a folder
that is no longer there; it does not answer "already gone". The drain may remove a
copy that the editor removed a moment earlier. The editor's session folder may be
wiped at the same time by the editor's own exit, by the closing of tabs whose copy
vanished, and by the drain when it replaces a copy. So each of these removals first
looks, and on a refusal looks again: what is gone counts as removed, and only a
removal that fails while the thing is still there is an error. Otherwise the
second remover's refusal would stop the Sync, and in the editor, after "Save under
another name", the person would see "Failed to save" though everything had been saved.

## 5.8 Errors, limits and accepted risks

**Network, token, rate limit, Cancel.** Any of these during conflict work in the
vault phase stops the whole drain; the journal survives, and the next drain repeats
the phase (§4.12). Nothing is skipped for a network reason.

**A version GitHub cannot deliver.** When GitHub confirms that a version the drain
needs is gone (not a network failure — the content is missing from the repository):

- for a conflict whose first copy is not written yet, the conflict is **cancelled**:
  the ledger entry is removed and saved at once, the person is told (*The conflict in
  "…" was cancelled — the other version is no longer in the repository. Your local
  file is unchanged. Details are in the log.*), and the file is asked about again by
  the next drain (§4.5), which may find a healthy conflict;
- for a conflict that already has a copy, the update of the copy is skipped, the
  records stay, and the file is asked about again.

The question is asked again even though the conflict already put the file among the
drain's tracked files (§4.5): a path in conflict whose record carries no new version
from GitHub is asked about directly, and the answer is filled in exactly as a new
version would be, with its label and time. An answer "not in `main`" counts as a
deletion and closes the conflict (§5.4). A file whose update keeps failing is asked
about on every Sync.

**A copy deleted while the drain is updating it.** If the person deletes the copy
between the drain's start and the moment it reads the copy, the update is skipped, the
file is asked about again, and the same drain's closing pass removes the conflict
(§5.6: the copy is gone — "my version wins"). The person's file is then an ordinary
change against a baseline that is still the older remote version, so the next drain
decides it with the ordinary rules against the version the person never saw: a clean
merge if they changed different lines, a new conflict with a new copy if the same.

**Lost ledger.** A ledger that cannot be read counts as empty (chapter 1, §1.5.6).
Every copy becomes synthetic; the Commit compares the person's file with its baseline
again, so their version goes to `main` as an ordinary change, and finalize joins the
branch if its name survived in the anchor record. The branch version cannot be
recovered without the ledger.

**Reset, a change of repository or branch, and the full resend.** These empty the
ledger on purpose, and the copies stay as synthetic. Unlike a lost ledger, they also
clear the baselines and the branch name, so the next drain starts as on a new device:
every file outside the settings folder that differs from the repository becomes a new
conflict with a new tracked copy (in the settings folder the rules of §4.3 decide
without conflicts), and the old branch is left on GitHub (§5.3). A conflict that was open
before comes back for the same version from GitHub, so its new copy has the name of
the copy still in the vault — perhaps one the person wrote into. That file is kept as
the copy, not overwritten: a name with a real commit date names that version (the
exception is two versions from one device within the same second, below), so the
file already is its copy, with the person's edits. The copy and its edits are then as
before the reset; the ledger entry and the conflict branch start anew. A name without a known commit date (1970) proves nothing, and
that copy is written as usual.

**The first Sync of a vault that existed before.** With no baselines, every file
outside the settings folder that differs between the vault and the repository is a
conflict (§4.3: no common base and two different versions). There is no cap: each one costs a few requests (the commit
date of the other version, an upload to the branch, a download for the copy). From
then on, every Sync the person starts shows a list of the open conflicts before it
runs (*Sync anyway* / *Resolve* / *Cancel*); an automatic Sync takes the *Sync
anyway* road, because stopping would stop all syncing for a few files.

**Accepted limits.** Three narrow cases are accepted on purpose (§5.10.4):

- **An edit made in a copy while the drain is updating it.** Between reading the copy
  and replacing it, the drain does not look again, so such an edit is replaced. The
  conflict editor never writes a half-done merge into the copy — it works on its own
  autosave and writes only when the person leaves it — and a newer version from
  GitHub wins over an open editor session anyway (an open editor of a replaced copy
  closes, and the new copy appears in the panel). Editing a copy as a plain note
  during a Sync is the person's own risk.
- **An edit made to a copy after a disk error in the middle of its replacement**,
  before the next Sync: the redo of the replacement writes the fresh copy under the
  same name over it (§5.5). After a kill the recovery runs at start, before the
  person can open anything, and never removes a copy that does not match its mark.
- **Two versions from the same device within the same second** would give two
  copies with the same name. The copy that is already there is kept, with the
  person's edits, and the second version is not written into a copy: the person
  does not see it in the vault (it is in `main` and its history), and the conflict
  stays open as before. Whatever the person then decides goes to `main` over that
  unseen version, which stays in the history. The next
  version from GitHub is handled as usual: merged into the copy, or added as a second
  copy if it changes the same lines.

## 5.9 Which part keeps which promise

| Promise (§0.7) | Kept by |
|---|---|
| **I1** — no local change is lost silently | Every version of a file in conflict goes to the conflict branch (§5.3); the branch is joined into `main`'s history, never dropped (§4.10); the person's file is never written by conflict work, except the version lines of a managed `.gitignore` (§5.4); a copy removed by a deletion on GitHub goes through the Deleted bin (§5.4). |
| **I2** — no remote change is overwritten silently | A file in conflict never goes to `main` until the person decides (§5.6); every new version from GitHub reaches the copy or a second copy (§5.4), except a second version from one device within the same second, which stays only in `main` and its history (§5.8); a skipped update is asked about again (§5.8). |
| **I3** — synchronization settles | A resolution is noticed by the next Commit and drain (§5.6); finalize follows when no conflict is left (§4.10); a deletion on GitHub closes a conflict without the person (§5.4). |
| **I5** — the bookkeeping stays consistent | Only the drain writes the ledger, apart from the start-up recovery of an unfinished replacement (§5.6, §5.5); the replacement transaction keeps ledger and files in step (§5.5); every copy is announced before it is written (§5.4, §5.7). |
| **I7** — a crash after any batch is harmless | The branch name is saved before the branch is touched (§5.3); a replacement cut off in the middle is completed or undone (§5.5); chapter 6. |

---

## 5.10 Implementation notes

### 5.10.1 Where the code is

| Part | Code |
|---|---|
| Birth, branch push, copy updates, the deletion rule | `drainOnce` in `src/sync2/drain.ts`: STEP1 (birth in a batch), STEP2 (a file already in conflict), STEP3 (copies, in the Vault-step), `ensureConflictBranch`, `shouldPushToConflictBranch`, the conflict-branch push loop, FINALIZE |
| Branch name | `buildConflictBranchName`, `CONFLICT_BRANCH_PREFIX` in `src/sync2/conflict-branch.ts` |
| Branch commits | `pushCommitToBranch` in `src/github/client.ts` (`root` for a new branch) |
| Copy names and files | `src/sync2/conflict-siblings.ts`: `buildSiblingFilePath`, `parseSiblingFilename`, `saveConflictSiblingFile`, `readSiblingFileFromVault`, `findConflictSiblingFilesInVault`, `survivorOf` comes from `conflict-model.ts` |
| The ledger | `ConflictStoreV2` in `src/sync2/conflict-store-v2.ts` (`.runtime/conflicts.json`; `announceCopy`, `removeIfUntracked`, `isTrackedCopy`) |
| Applying resolutions | `processConflicts` in `src/sync2/process-conflicts.ts` |
| Replacement transaction | `SiblingTx` in `src/sync2/sibling-tx.ts` (`runReplaceTransaction`, `recoverIfNeeded`) |
| "In force" | per copy: `copyMatchesBase`, `copyAtPathMatchesBase`, `baseFacts` in `src/sync2/conflict-live.ts`; the picture: `buildConflictModel` in `src/sync2/conflict-model.ts`, held by `ConflictAnalyzer` (`src/sync2/conflict-analyzer.ts`; `conflictBaseShaFor` for the Commit) |
| Change events | `ConflictWatcher` in `src/sync2/conflict-watcher.ts` (only invalidates the model) |
| Synthetic copies | finders and `cleanSyntheticConflicts` in `src/sync2/synthetic-conflicts.ts`; the panel's lists in `src/diff2/synthetic-detector.ts` (`findAllConflicts`, `pendingConflictSummary`, `findGitignoreDisputes`) |
| Check before a Sync | `confirmTrackedConflicts` in `src/main.ts`; `PreSyncConflictModal` in `src/sync2/views/pre-sync-conflict-modal.ts` |

### 5.10.2 Names in the code and in this chapter

| This chapter | Code |
|---|---|
| conflict copy | *sibling* (`siblings` in the ledger entry) |
| the person's file | the *base* file (`basePath`) |
| branch version | `conflictBase` |
| origin | `originSha` |
| copy's name time | `timeLabel` (its file's modification time is `mtime`) |
| "in conflict" mark | `isManualConflict` on the tracked file |
| birth in a batch / file already in conflict / copy work | STEP1 / STEP2 / STEP3 |
| replacement transaction, mark | `runReplaceTransaction`, `.sibling-tx-mark`, `lastSiblingTxGuid` |
| applying resolutions | `processConflicts` (rules 2.1–2.4 in its comments) |
| the record placeholder for an idle conflict — the tracked record the drain makes, at its start and after each 422 restart, for every ledger entry it does not track yet. It is marked "in conflict" and holds no version. While GitHub brings nothing new for the file (the conflict is idle), its remote half stays empty, and the wrap-up writes no baseline from it | the seeded tracked record with an empty remote half |

### 5.10.3 Relation to PSEUDO-MERGE-MODE

`docs/PSEUDO-MERGE-MODE.md` describes the model in the abstract and stays a separate
document. Its mechanics are not the code's; where the two disagree, this chapter and
the code are the reference.

### 5.10.4 Design decisions

**Why copies and a private branch, not markers or dialogs.** See §0.4: markers break
notes and mean nothing for binary files; dialogs interrupt and get dismissed; a
blocked Sync stops every other file. A copy is a file the person can open in any
tool, and the branch keeps their versions safe without exposing them to other
devices.

**Why the branch name is saved before the branch is touched, and its head never.**
After a crash the device must know which branch holds its versions, so the name goes
to disk first. A stored head can disagree with GitHub; reading it each time cannot.

**Why the name is chosen lazily.** Choosing it at the start of every drain would
cost several requests on every empty Sync (measured: 2 s instead of 0.5 s) and make
finalize run for a branch that does not exist.

**Why the branch keeps its own file list.** Each commit builds on the branch's
previous commit, so the branch is a plain history of what this device sent while in
conflict. Moving it onto newer `main` commits would mix in other devices' changes and
change nothing for the merge, which takes `main`'s file list anyway (§4.10).

**Why a new version is merged into the copy, and why against the origin.** A copy
per arriving version would bury the person in copies of one disagreement. Merging
into the newest copy keeps one copy unless the person's own edits in it clash with
the new version. The common ancestor is the version the copy was made from: with
this device's version as the ancestor, every repeated edit of the same line on the
other device would clash again and add another copy. Any
device's new version is merged; a second copy appears only when the merge fails.

**Why the copy's content is measured on disk, not taken from its record.** With the
recorded fingerprint, a copy the person edited would look unchanged, and a merge or a
duplicate check could lose the edit; a copy made equal to the person's file by hand
would not be recognized either.

**Why only the replacement is a transaction, and why the new copy decides the
direction.** Only the replacement removes something. The direction depends on the one
fact that can be checked reliably after a crash — whether the new file is complete —
and not on file times. Restoring a missing old copy into the list would point at
nothing and make the conflict look resolved; dropping it keeps the older copies and
the conflict.

**Why only the drain writes the ledger.** If the panel, the editors and the Commit
applied resolutions and saved the ledger themselves, a separate Commit and drain
would race. Reading the disk through one rule gives everyone the same answer.
The start-up recovery of an unfinished replacement (§5.5) is the one exception: it
completes the drain's own transaction, before anything shows or reads conflicts.

**Why conflicts follow paths.** A record that followed a moved file would need a
transactional rename with its own recovery. Treating a move like a deletion plus a
new pair keeps everything resolvable with the same file operations.

**Why a deletion on GitHub closes the conflict, even with an edited copy.**
The other side's version was withdrawn, so there is nothing to
choose between; this device's version wins, as for any file edited here and deleted
there. An edited copy goes to the Deleted bin like any file removed by a deletion
from GitHub, and the bin keeps it until the next successful Sync — its short
retention is by design. The bin's restore view is not built yet (planned); the
decision does not depend on it.

**Why the re-ask covers files in conflict.** Without it, a copy whose update
was skipped once would stay at an old version for good, because the conflict's own
record makes the drain believe the file has already been asked about.

**Why the accepted limits of §5.8 are not guarded.** The
conflict editor never writes into the copy while the person works, and a newer
version wins over an open editor anyway. A guard would need repeated
merges or retries for a case that ordinary use does not reach. The same holds for an
edit made to a copy after a disk error in the middle of its replacement.

**Why a new copy does not write over an existing one.** A copy's name
is the file, the device and the second of the commit. After Reset, a change of
repository or branch, or the full resend, the same conflict comes back for the same
version under the same name — the copy in the vault is that version's copy, with the
person's edits, and it stays (with a real commit date only; a 1970 name proves
nothing). Two versions from one device within one second also share a name; writing
the second copy over the first would let the closing pass remove "the duplicate" —
the same file — and the next drain close the conflict as "my version wins", silently
losing the edit. Keeping the existing copy costs only the
sight of that second version.

**Why Reset does not touch copies.** The files stay as they are and come back as
synthetic conflicts, which the person resolves the usual way; nothing more is needed.

**Why every conflict decision is logged as a warning.** Birth, an updated copy, an
unchanged copy, a second copy and an automatic close are all written to the log as
warnings in plain words: without them the log cannot tell why a copy
stayed, and the warning filter of the log viewer must show them.

**Why the plugin never prunes conflict branches.** Finding "abandoned" branches would
mean guessing which device is retired. A wrong guess deletes someone's open work; a
left-over branch costs nothing.
