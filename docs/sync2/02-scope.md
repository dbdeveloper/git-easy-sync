# 2. Scope: What Is Synchronized

Part of the SYNC2 reference ([overview](../SYNC2.md)). This chapter assumes the
overview and chapter 1 ([Data Model](./01-data-model.md)): it uses the records
described there — baselines, the queue, the sync store, the conflict ledger — without
explaining them again. How a Commit finds and records changes is chapter 3's; how a
drain receives and sends them is chapter 4's; this chapter says which files either of
them may touch at all, and why.

A vault holds more than the notes a person writes. Obsidian keeps its settings and
every installed plugin in a folder of its own — *configDir*, usually `.obsidian/`.
Plugins keep their settings there, and some of those settings are passwords and
tokens. This plugin keeps its own GitHub token and its records in that folder too.
Other tools leave files behind whose names start with a dot, which Obsidian does not
show. Synchronizing all of that without being asked would move files the person never
sees, publish secrets, and make devices fight over files that belong to one machine.
The *scope* is the rule that decides, for every path, whether it travels.

How to read it:

- §2.1 says what the scope has to achieve.
- §2.2 is the one question every part of the engine asks — "is this path
  synchronized?" — and the order in which it is answered. If you read only one
  section, read that one.
- §2.3 covers names that start with a dot: hidden unless the person asks for them.
- §2.4 says which `.gitignore` files count, and §2.5 describes the rules the plugin
  writes into `.gitignore` files itself and keeps in place.
- §2.6 covers Obsidian's settings folder and the two per-device switches; §2.7 the
  secrets; §2.8 what a deletion from GitHub never removes.
- §2.9 is what happens when a file leaves the synchronized set and when it comes back.
- §2.10 is the `.gitignore` check before every Commit and Sync, with the one-time
  collection of older `.gitignore` files.
- §2.11 covers folders and the `.gitkeep` files that keep them.
- §2.12 lists where the plugin deliberately differs from git; §2.13 the limits and
  accepted risks, and the defects still open; §2.14 which part keeps which of the
  promises I1–I7.
- §2.15 holds implementation notes — code locations, names, tests, and the design
  decisions with their reasons. It can be skipped on a first reading.

---

## 2.1 What the scope has to achieve

The person decides what travels with a tool they may already know: **`.gitignore`**,
git's file of rules that keep paths out of a repository. A line `drafts/` keeps the
folder `drafts` out; a line that starts with `!` takes a path back in. A rule with a
slash at its start or in its middle is **anchored**: it names a path counted from
the folder its `.gitignore` sits in. A rule without one — `drafts/`, `*.log` —
matches that name at any depth. (This has nothing to do with chapter 1's anchor, the
last commit a device synchronized.) Using git's own format means that the repository
on GitHub looks right to any git client, and that a person who knows git needs to
learn nothing new.

The `.gitignore` text has two readers. Other git tools — a git client on a computer,
GitHub's web view — read only the text. This plugin's engine reads the same text,
but also keeps rules of its own that no text can change (§2.2). Where this chapter
says a rule hides a path "for git", it means for those other tools.

Plain git's rules alone are not enough for this plugin, for four reasons.

- **What the person cannot see must not travel by accident.** Obsidian hides every
  file and folder whose name starts with a dot. A sync that sent them unasked would
  move things the person has never seen — editor state, caches, credentials other
  tools left in the vault.
- **Secrets must stay home even with no rules at all.** The plugin's own settings
  hold the GitHub token. A repository clean-up that deletes every `.gitignore` must
  not make the token travel on the next Commit.
- **Some choices belong to one device.** Whether a phone shares Obsidian's settings
  with a laptop is that phone's decision. A rule in the shared `.gitignore` would
  impose one machine's choice on all of them.
- **A change of rules must never delete anything.** When a rule changes so that a
  file is no longer synchronized, an engine that compared what it may send now with
  what it sent before would see the file disappear, and would send a deletion that
  reaches every device.

From this follow the goals the rest of the chapter delivers:

1. **One question, one answer, both directions.** Whether a path is synchronized is
   decided by one function, asked by the Commit, which decides what is sent, and by
   the drain, which receives (§2.2). A file this device would never send is never
   received either.
2. **Hidden unless asked for.** A path with a segment that starts with a dot is out of
   scope until the person names it (§2.3).
3. **Few, predictable rule files.** A `.gitignore` counts in four places only (§2.4).
4. **The plugin's own rules are put back before every Commit and every drain**
   (§2.5).
5. **Per-device choices stay per-device** (§2.6), and **secrets are kept out by rules
   that do not depend on any `.gitignore`** (§2.7).
6. **Leaving the synchronized set is never a deletion** (§2.9).
7. **Cheap when no dot-folder is opted in.** The scope check then costs a read of the
   root `.gitignore` and a look-up per named dot-file (§2.3).

---

## 2.2 One question: is this path synchronized?

The set of paths that may travel is called the **synchronized set** in this
reference. A path is in it when one function says so — `checkSyncable` in the code.

There are two kinds of Commit. The **full Commit** — the command *Commit all changed
files*, and the Commit part of a Sync — looks at the whole vault. The **one-file
Commit** — the command *Commit active file* — records only the file open in the
editor. The full Commit asks the function about every file it lists, about every
baseline whose file it does not find, and before it renames a file with a forbidden
name (chapter 3). The one-file Commit asks it about its one file. The drain asks it
about every path GitHub reports as changed (chapter 4, §4.5), and about every change
waiting in the queue before it sends it.

A path the function refuses is invisible to both: it is not recorded, not received
and not deleted, and nothing is sent for it. That covers a change a Commit recorded
while the path was still in the set, too: if the path has left the set by the time the
drain sends the queue, the drain leaves that change out — its content, its deletion,
either half of a rename — and logs "drain: queued change not sent — the path is no
longer synchronized" with the path (§2.9).

The rule behind most of this chapter is how a Commit reads a baseline whose file it
does not find. If the path is in the set, the file is gone, and the Commit records a
deletion. If the path is not in the set, the file has only left the set: the
baseline is dropped silently, and nothing is sent. So "is this path synchronized?"
must give the same answer to the part that lists files and to the part that checks
the baselines — a path one of them allows and the other cannot find turns into a
deletion that reaches every device.

The answer comes from a fixed list of rules, asked in order; the first that refuses
a path decides, and a path no rule refuses is synchronized. Every rule only refuses,
so the order matters through the exceptions alone: rule 10 leaves the settings folder
to rule 3.

| # | Refused | Why |
|---|---|---|
| 1 | Anything in a plugin folder whose update is **held** because it needs a newer Obsidian than this device runs | An update this device cannot load must not reach its disk; nothing in a held folder is sent or received until the hold lifts (chapter 7 says how it lifts) |
| 2 | This plugin's `data.json` | It holds the GitHub token (§2.7) |
| 3 | Anything in Obsidian's settings folder while *Sync configs* is off | The switch is per-device (§2.6) |
| 4 | Anything in this plugin's `.runtime/` folder | The device's own records (chapter 1) |
| 5 | Anything else in this plugin's folder, except `main.js`, `manifest.json`, `styles.css` and `.gitignore` directly in it | Only the files that *are* the plugin travel (§2.7) |
| 6 | Any plugin's `data.json` while *Sync plugins data.json* is off | Plugin settings may hold passwords (§2.6) |
| 7 | A `.git` folder, at any depth, and everything in it | Another tool's repository inside the vault |
| 8 | A conflict copy, at any depth | A copy is one device's view of an open conflict (chapter 5) |
| 9 | A `.gitignore` outside the four places where `.gitignore` counts | It would look as if it governed something (§2.4) |
| 10 | A dot-path the person has not opted in (except an ordinary folder's `.gitkeep`, and anything in the settings folder, which rule 3 already decided) | Hidden unless asked for (§2.3) |
| 11 | A path a `.gitignore` rule excludes | The person's rules and the plugin's own (§2.4, §2.5) |

A plugin folder is held only when what GitHub sends differs from the disk: a folder whose
every incoming file is already on disk byte for byte (a deletion counts when the file is
absent) is not held, so a device starting cold on the same build syncs normally, with no
false hold and no warning (chapter 7).

Rules 1 to 9 are written in the engine, not in a file: they hold whether or not any
`.gitignore` exists, and no `!` rule can undo them (§2.7). Rule 10 is lifted only by
naming the path (§2.3); rule 11 is the text of the `.gitignore` files.

**Both directions ask the same question.** Devices may have different scopes — one
syncs Obsidian's settings, another does not. That is safe because each device
applies its own scope to both directions. A device never receives a file it would not
send, so a file received but never looked at again cannot exist. Were the two
directions to differ, a file pulled onto a device that never scans it would sit
there unseen, and the device's view of the vault would drift from GitHub's in
silence.

**Each operation keeps one answer from its start to its end.** A full Commit, a
one-file Commit and every drain read their own **scope settings** when they start —
the two switches of the settings folder and the opt-in set of dot-paths (§2.3) — and
keep them until they end. Two operations may run at the same time — a drain can start
while a Commit is still listing the vault — and each keeps its own. Without this,
*Sync configs* turned on in the middle of a Commit would let the part that checks
baselines see the settings files that the listing, done before, had not listed — and
each of them would read as deleted. An opt-in added in the middle would do the same
to the files under it. The one-file Commit reads its scope settings twice: once to
check its file before anything else, and again when it looks for the file's change,
after the restore pass (§2.5) has run; a switch changed in between can give the two
checks different answers.

An operation that asks about a dot-path without its scope settings is a fault in the
engine; the question throws instead of answering "no" — so does one asked after its
operation ended — because "no" would silently drop the baselines of every opted-in
dot-path. Other paths are answered from the settings as they are at that moment.

Rule 11 is answered by the **matcher**, the part of the plugin that reads the
`.gitignore` files of §2.4. Its rules are not frozen with the scope settings: it reads
a `.gitignore` again when the file's modification time has changed, which it checks at
most every half second, and every full Commit makes it read the root file again
before listing, so that the matcher and the opt-in set, read at the same moment, start
from the same text. Its answer depends on nothing but the files' text, so the time is a
safe sign of change here. (The restore pass, §2.5, cannot rely on it: what it checks
also depends on the build.) The opt-in set, read from the same root file, stays
frozen for the operation.

---

## 2.3 Paths whose name starts with a dot

A **dot-path** is any path with a segment that starts with a dot: `.editorconfig`,
`.obsidian/app.json`, `notes/.drafts/idea.md`. Obsidian's file index lists none of
them, and they are **outside the synchronized set by default**, in both directions.
Ordinary paths are the opposite: inside, unless a `.gitignore` rule excludes them.

Two things keep dot-paths out. The plugin's own rules at the top of the root
`.gitignore` hide them for git — `.*` and `.*/` (§2.5). And rule 10 of §2.2 refuses
a dot-path the person has not asked for, whatever the rules say.

### Three ways in

A dot-path joins the synchronized set in one of three ways. Together they form the
**opt-in set**, which every operation reads once when it starts, with its scope
settings (§2.2).

1. **The root `.gitignore` itself** is always in the opt-in set. It is the file that
   decides everything else, so the plugin always reads it, and normally it travels
   too — unless a rule in it keeps it on the device (§2.5). Reading does not follow
   travelling: were it to, a root file kept on one device would hide the very rules
   that decide what that device sends.
2. **Obsidian's settings folder** joins when *Sync configs* is on (§2.6). No rule in
   any `.gitignore` adds it, so a line in the shared file cannot override one device's
   "off" — nor open a part of the folder: with the switch off, a root rule that points
   into it is skipped (§2.6).
3. **A `!` rule in the root `.gitignore`** that names one dot-file at the root, or one
   dot-folder at any depth:

   ```gitignore
   # this one file at the root
   !/.editorconfig
   # this folder, and the ordinary files in it
   !/.myconfig/
   # a dot-folder inside an ordinary folder
   !notes/.drafts/
   ```

   (In a `.gitignore` a comment is a line of its own: text after a rule on the same
   line is part of the rule.)

A rule only grants something when it names one concrete path:

| Rule | What it grants |
|---|---|
| `!/.name` or `!.name` (one segment) | The root path `.name`: a folder, if one of that name is on disk, otherwise a file — also one that does not exist yet, so the rule works once it is created |
| `!/.name/` (anchored folder) | The folder `.name` at the root |
| `!a/.name/` (folder form, more than one segment) | The folder `a/.name` |
| `!a/.name` (more than one segment, no slash at the end) | The folder `a/.name` if it is a folder on disk; otherwise nothing of its own — but when `a` is an opted-in folder, the file `a/.name` is synchronized (below) |
| `!.name/` (folder form, not anchored) | No folder at the root; inside an opted-in folder, every dot-folder of that name (below) |
| A rule with `*`, `?`, `[`, `]` or `\` | Nothing |

The one-segment form without a leading slash, `!.name`, is read as the root path: a
dot-file inside an ordinary folder cannot be named in any form (below), so the root is
the only place it can mean. The unanchored folder form `!.name/` opens no folder at the
root: git would admit a folder of that name at every depth, and the plugin could not
know where to look. Inside an opted-in folder it does open the dot-folders of that name,
because there the listing goes wherever git would (below).

A dot-file inside an ordinary folder — `notes/.editorconfig` — cannot be opted in at
all: no form of rule names it, since finding it would take a listing of every folder.

A rule that names a dot-path without wildcards but grants nothing is written to the
log as a warning that names it, in the words true for its shape:

- `!.name/`: "gitignore: this rule brings such folders back only inside folders that
  are already synced. To sync the folder at the top of the vault, add a leading slash,
  e.g. `!/name/`";
- a dot-file in an ordinary folder, `!notes/.x`: "gitignore: this rule cannot make the
  file sync. A dot-file is synced only at the top of the vault or inside a folder that
  is synced whole (a rule like `!/name/`)";
- a file in a dot-folder that is not opted in, `!.cfg/a.json`: "gitignore: this rule
  cannot make the file sync on its own. Sync its folder whole with a rule like
  `!/.cfg/`" — the outermost dot-folder on the path, by its real name.

`!/name/` in the first two is the log's own text. A rule for a path where nothing
exists yet is not logged: a folder there later makes it work, and a file there is
warned about from then on. A rule with a wildcard grants nothing and
is not logged. Nor is a rule for a path inside an opted-in folder, in whichever order
the two rules stand: it adds nothing to the set because nothing is needed — the
folder's listing finds the path, and the rule is what lets it past `.*`.

**Why the strict forms.** A rule that granted permission without telling the plugin
*where* to look would half-work. The drain would accept the file, but the Commit
would never list it. A file that has a baseline but is never listed reads as deleted
to the next Commit, and that deletion would spread to every device. Losing one
character of an anchor would then wipe a folder everywhere. So permission and
discovery are one set: a dot-path may travel only if the plugin can find it. A rule
that does nothing is safe; a rule that half-works is not.

**An opted-in folder brings in its ordinary content, at every depth.** Dot-files and
dot-folders inside it stay hidden until a rule of their own names them: `!/.myconfig/`
brings back `.myconfig/note.md` and `.myconfig/deep/note.md`, but not
`.myconfig/.hidden`. In git, too, `.*` hides `.hidden` at any depth. A second rule,
`!/.myconfig/.hidden`, brings that file back: the folder's listing finds it. A
dot-folder inside an opted-in folder comes back the same way, by any rule that lets git
into it past `.*/` — `!/.myconfig/.sub/` in the root file, an unanchored `!.sub/`, or,
inside the settings folder, `!.foo/` in `<configDir>/.gitignore` (§2.6) — and the
listing then enters it, so its files travel both ways.

**Without a root `.gitignore`** the opt-in set holds no rules, so every dot-path
outside the settings folder is out of scope; the settings folder still follows its
switch. A deleted rules file must not open the hidden part of the vault.

### How the Commit finds them

Obsidian's index answers for ordinary files without touching the disk. Dot-paths are
not in it, so the Commit looks for them itself:

- a dot-file named by a rule costs a look-up on disk (`stat`);
- an opted-in folder is listed recursively, with a look-up for each file it finds.
  The listing enters a dot-folder inside it exactly when git would — when the
  `.gitignore` files of §2.4 bring it back past `.*/`, judged by the same matcher that
  decides whether the files in it travel. So a file the rules let in is a file the
  listing finds; a file that travels but is never listed would read as deleted to the
  next Commit. A dot-folder that is opted in by a rule of its own is listed as a folder
  of its own, not again from the folder above it. A `.git` folder is never entered
  (git never tracks what is in it), and neither are this plugin's records,
  `<configDir>/plugins/git-easy-sync/.runtime/`, whatever the rules say. It stops at 64
  levels below the folder. What lies deeper is not listed, so the listing then counts
  as unfinished (below): no file down there is recorded as deleted.

**Links, on a computer.** The plugin does not go through a link — to a file or to a
folder, whether its target is there or gone — except in the settings folder (below).
Obsidian's own listing on a computer walks
a link to a folder like a folder of its own, and fails for the whole folder when a
link's target is gone, so the listing of an opted-in folder is the plugin's own: one
question to the disk per folder, whose answer also says what each entry is. A link is
listed as a link — never entered and never read — and one whose target is gone stops
nothing. A path that is a link, or lies behind one, is not synchronized on this device
— an ordinary note as much as a dot-path: the Commit neither sends nor deletes it, and
the drain neither writes nor removes it, since a write there would change what the
link leads to. Obsidian's own index lists a note behind a link to a file or folder
outside the vault (it leaves out a link into the vault and one whose target is gone),
so the Commit asks of each note it would send whether the note is a link or behind one.
It asks only of those: an unchanged note is not asked about, so the cost follows the
changes, not the size of the vault. A note behind a link is *held*: nothing is sent,
deleted or received for it, and its baseline is kept, whether the note changed behind
the link or not — a baseline says what GitHub has, and GitHub keeps the note. A note
whose baseline now lies behind a dead link — a removed drive, say — is held the same
way, never read as deleted. When the link goes and nothing is put back, every held note
is recorded as deleted; put back with the same bytes, nothing is. What GitHub changed
under a link while it stood is not lost: the drain writes the link's name down and,
once the link is gone, asks GitHub what changed under it (chapter 4, §4.5, "Asking
again about what a link held"). One exception: a path
a `.gitignore` rule excludes leaves the set as any excluded path does, its baseline
dropped without a word (§2.9). For a path
GitHub reports, a deletion the Commit would record, and a change waiting in the queue,
the question is the same: asked of the disk folder by folder, each folder listed once
per Commit or drain. Every other listing of the vault the plugin makes is the same
one: the one-time `.gitignore` collection (§2.10), the start-up check for an
interrupted write (chapter 6) — which removes files, and so would remove them where a
link leads — the search for conflict copies (the copies Obsidian's index shows behind a
link are left out of the clean-up and the conflict panel, so neither removes nor writes
through one), and the list of plugin folders whose
`.gitignore` the plugin keeps in shape (a plugin folder that is a link the computer does
not follow gets nothing written through it). Each link the plugin passes by is named in
the log once while the plugin runs: `skipped a link: <path>`. A phone has no links to
ask about: Obsidian's listing there keeps only files and folders.

**Links in the settings folder.** There a link — and the settings folder itself — counts
as the vault's own file or folder: the listing reports it as a file or a folder, the
walk enters it, and its content travels as ordinary files; on another device it is an
ordinary file or folder, never a link. Only a link the computer can follow safely: its
target is there, and its real path neither lies inside nor holds the real path of the
vault root or of any folder above the link. That leaves out a second name for a file or
folder of the vault — which would also carry a file `.gitignore` keeps out to GitHub
under the link's name — a second name inside a followed folder, and every loop, at any
depth behind a followed link. Any other link there
stays a link, and what lies behind it is held as above: a dead one keeps its baselines,
sends and deletes nothing, and the drain writes nothing through it; when its target
comes back unchanged, there is nothing to send. A target that goes away or comes back
while a Commit runs changes nothing either: the Commit records a deletion only when the
disk, listed after its walk, proves the file missing (chapter 3, "Deletions"). A followed link whose target is there
but empty reads as an emptied folder: its files are deleted on every device, and so is
everything under a link the person removes. A write behind a followed link lands where
the link leads; a write to a path that is itself a link to a file puts a plain file
there and leaves the file it led to as it was. A link is never removed as a folder: the
removal of emptied folders passes a followed link by.

If a listing fails part-way, the Commit knows exactly which folder's listing did not
finish, logs "dot-space walk did not complete" (the code's word for dot-paths is
"dot-space"), and concludes nothing about files
under that folder: none of them is recorded as deleted and no baseline under it is
dropped. Without this, a listing cut short would read as the deletion of everything
it had not reached yet. The other folders' listings still count: an unfinished listing
is tracked per folder, since one flag for the whole Commit would also hide real
deletions under the folders that were listed in full.

The cost therefore follows what the person opted in, and every full Commit pays it.
With no folder opted in, the scope check costs reading the root `.gitignore` and
looking up each named dot-file — plus the listing of the settings folder when *Sync
configs* is on. Listing folders is what is expensive. Measured on a test tree, a
listing costs about 1 ms per folder on a computer and about 4 to 10 ms on an Android
phone (about 2 s and 10 to 22 s for 2 000 folders), and the look-up of each file
found costs about 0.06 ms on a computer and about 3 ms on the phone (about 1 s and
59 s for 20 000 files). A large opted-in folder is therefore slow on a phone.

The drain does not list anything for scope. It asks the same question (§2.2) about
each path GitHub reports, and the opt-in set is its answer for dot-paths.

---

## 2.4 Where a `.gitignore` counts

git reads a `.gitignore` in every folder. This plugin reads one in four places only:

- the root of the vault;
- the settings folder, `<configDir>/.gitignore`;
- the plugins folder, `<configDir>/plugins/.gitignore`;
- each plugin's own folder, `<configDir>/plugins/<id>/.gitignore`.

A `.gitignore` anywhere else is neither read nor synchronized (rule 9 of §2.2). For
git, too, the root file's top block (§2.5) brings back only the root one, with the
anchored `!/.gitignore`; `.*` keeps every other one outside the settings folder
hidden (the settings folder brings back its own, §2.6).

**Why only four.** With one rule file per folder, what travels could only be
answered by reading every folder up the path, on every check — slow on a phone, and
hard for a person to predict. The four places are the root, which the person owns,
and the places where the plugin's own rules for Obsidian's settings live (§2.5,
§2.6). A `.gitignore` in any other folder is, for the plugin, not a rules file at
all: its rules do nothing, and it is not sent — on GitHub, plain git would obey it,
and the repository would look governed by rules the plugin does not follow. Older
vaults may hold such files; the plugin offers once to collect their rules into the
root file (§2.10).

Within those four places the rules work as in git:

- **The last matching rule wins**, and a deeper file speaks after a shallower one
  about the paths in its own folder.
- **Each file's rules are relative to its own folder.** `plugins/*/*` in
  `<configDir>/.gitignore` means `<configDir>/plugins/*/*`. Read from the root instead,
  the plugin allowlist of §2.6 would turn inside out.
- **An excluded folder is never entered.** Nothing below a folder that a rule excludes
  can be taken back in, by any rule at any depth — git's own behaviour. Each folder on a
  path is judged as a folder by the rules above it, so folder-only rules such as
  `drafts/` or `.*/` apply to it. `!/.myconfig/foo.md` alone does nothing; un-hide the
  folder instead.
- **A lower file can bring back a folder a higher one excludes.** The folder is then
  entered, and the paths in it are judged by their own names, level by level: `.*/` in
  the root file and `!.foo/` in `<configDir>/.gitignore` let `<configDir>/.foo/x`
  travel, and `!themes/` in a plugin's own `.gitignore` brings back the plugin's
  `themes/` folder that `plugins/*/*` in `<configDir>/.gitignore` keeps out. git does
  the same.

**Which of the four travel.**

| File | Travels |
|---|---|
| The root `.gitignore` | Yes — unless a rule in it keeps it on the device (§2.5) |
| `<configDir>/.gitignore` | With *Sync configs* on |
| `<configDir>/plugins/.gitignore` | Never: its first rule hides the file itself (§2.5) |
| A plugin's own `.gitignore` (this plugin's too) | With *Sync configs* on |

**The local file decides.** What a device sends and accepts is decided by its own
`.gitignore` files. A version pulled from GitHub is data while the drain writes it;
only once it is on this device's disk do its rules count here. So another device's
`!` line never lets a file out of this device before this device has the line in
its own file.

---

## 2.5 The plugin's own rules: the managed `.gitignore` files

The plugin needs some rules in place whatever the person writes: dot-paths hidden,
its own records and token kept home, conflict copies and its temporary files kept off
GitHub, the per-device switches of §2.6 written down for other git tools. It keeps
these rules in four `.gitignore` files, the **managed `.gitignore` files**, and puts
them back at the start of every Commit and every drain.

| File | Shape | Travels |
|---|---|---|
| The root `.gitignore` | The person's file, with two blocks of the plugin's: one at the top, one at the bottom. Each block carries a version line | Yes, unless a rule keeps it on the device |
| `<configDir>/.gitignore` | The person's file, with two blocks of the plugin's, each with a version line | With *Sync configs* on |
| `<configDir>/plugins/.gitignore` | Entirely the plugin's; four lines | Never |
| `<configDir>/plugins/git-easy-sync/.gitignore` | Entirely the plugin's | With *Sync configs* on |

The `.gitignore` in **another plugin's folder** belongs to that plugin's author and is
not a managed file. The plugin only adds two lines at its end while *Sync configs* is
off, with a blank line before them when the file's last line is not blank, and takes
them out, with that blank line, when it is turned on (§2.6). It never creates such a
file and leaves an empty one alone.

Two of the managed files — the root one and `<configDir>/.gitignore` — carry the
plugin's version (see "The version line" below). Where other chapters speak of the
managed `.gitignore` files' version lines, they mean these two.

### Two blocks of different strength

In a `.gitignore` the last matching rule wins, so the position of a line is its
strength. The plugin uses that: the root file holds a **top block**, which the person's
rules below it can override, and a **bottom block**, which nothing in the root file
overrides. Each block runs from a BEGIN marker line (`# ===== git-easy-sync … - DO NOT
EDIT =====`) to an END marker line (`# ===== end of git-easy-sync … =====`). In the code
they are the `invariants` and the `final` section — names unrelated to the engine's
invariants I1–I7 of the overview. The person's own rules live between the two.

A root `.gitignore` written by this build, with no rules of the person's, looks like
this (the recommended defaults in the middle are shortened):

```gitignore
# ===== git-easy-sync invariants - DO NOT EDIT =====
# ===== plugin version: 2.0.10-beta            =====
# Edits to this block are undone before the next Commit or Sync.
# Rules BELOW this block override it - that is how you opt a dot-file
# or an anchored dot-directory back into sync.

# Everything starting with a dot is invisible to sync by default.
.*
.*/

# ...except this file, the one that decides the rest.
!/.gitignore

# Ignores every *.log file. To keep logs in the repository, add
# below this block e.g.: !/git-easy-sync-*.log
*.log
# ===== end of git-easy-sync invariants =====

# Recommended defaults - feel free to edit.

# OS noise
.DS_Store
...

# ===== git-easy-sync final - DO NOT EDIT =====
# ===== plugin version: 2.0.10-beta       =====
# Edits to this block are undone before the next Commit or Sync.
# These rules are final - nothing below or above overrides them.

# The config subtree, governed by its own .gitignore files from here on.
!/.obsidian/

# .gitkeep keeps a folder in git. To hide a folder WHOLE, exclude it as
# /folder/ ; /folder/* hides its contents and keeps the folder visible.
!.gitkeep

# Conflict-resolver sibling files - per-device markers that must
# never propagate via sync.
*.conflict-from-*

# Atomic-write staging + backup artifacts.
# Transient files written by the crash-safe write protocol; the
# onload recovery sweep cleans them up. Must never reach GitHub.
*.ges-tmp*
*.ges-bak*
# ===== end of git-easy-sync final =====
```

**The top block is a default.** `.*` and `.*/` hide every dot-path (`.*` alone would
do; `.*/` says it for folders in so many words); `!/.gitignore`, below them, brings back
the root file alone — anchored, because a bare `!.gitignore` would bring
back every `.gitignore` at any depth. `*.log` keeps logs off GitHub — in the block, not
among the defaults, so that every vault has it, not only a new one — the plugin's own
too: it writes its log into the root of the vault, as `git-easy-sync-<device label>.log`
(the *Device label* is the device's name in the plugin's settings). A person who wants
them on GitHub writes `!/git-easy-sync-*.log` below the block. A person opts a dot-path
in by writing a `!` rule below this block (§2.3).

**The bottom block cannot be overridden** in the root file: nothing after it is left to
speak. It holds the rules whose loss would break syncing rather than customise it:
conflict copies (chapter 5) and the staged copies and backups of the crash-safe writes
(chapter 6) never leave the device, and every folder's `.gitkeep` is visible to git
(§2.11). A deeper `.gitignore` still speaks after it about its own folder; what the
engine must keep out there, it keeps out by its own rules (§2.2). `!/<configDir>/`
brings the settings folder back for git; whether the plugin sends it is decided by *Sync
configs*, not by this line (§2.6). The line is the same on every device: were it to
follow the switch, the shared root file would carry one device's setting; the switch is
written one level down, in `<configDir>/.gitignore`. It is anchored, because Obsidian's
settings folder exists only at the root.

`<configDir>/.gitignore` also has two blocks. The top one lets each plugin's
folder through but only `main.js`, `manifest.json` and `styles.css` in it; a person
can override that below it. The bottom one depends on *Sync configs* and is shown in
§2.6.

The other two managed files have no blocks. `<configDir>/plugins/.gitignore`:

```gitignore
# git-easy-sync: per-device switch "Sync plugins data.json".
# Managed file - edit the setting, not this.
/.gitignore
*/data.json
```

The last line is `!*/data.json` while *Sync plugins data.json* is on — `*/data.json`,
because the file's rules count from its own folder (`plugins/*/data.json` would mean
`plugins/plugins/…`). The first rule, `/.gitignore`, hides the file itself, and no rule
above it can undo that, because this is the deepest file for its own path: the
per-device switch never travels. It is anchored, since a bare `.gitignore` would also
hide every plugin's own `.gitignore` below.

The plugin's own folder, `<configDir>/plugins/git-easy-sync/.gitignore`, with *Sync
configs* on:

```gitignore
# ===== git-easy-sync - managed file, DO NOT EDIT =====
# This is the plugin's own folder. Everything here is local state -
# your token, the sync queue, conflict records - and must never
# leave this device. Only the files that ARE the plugin travel.
# Edit the plugin's settings, not this file: it is rewritten whole
# before every Commit and Sync.
*
!main.js
!manifest.json
!styles.css
!.gitignore
```

With *Sync configs* off, the rules after the header are
`# syncConfigDir is OFF on this device: nothing here travels.` and `*`
(`syncConfigDir` is the setting's name in the code; the texts the plugin writes use
it). The `*` is needed: this file speaks last for the folder, so without it `main.js`
would stay visible to git.

### The restore pass

The **restore pass** brings every managed file back to the form this build writes. It
runs:

- at the start of every Commit — the full one, the one-file Commit and the Commit part
  of a Sync — before anything is listed. If it fails, the Commit fails;
- at the start of every drain, before the drain reads its scope settings (§2.2). If
  it fails, the drain logs "drain: invariant enforcement failed" and goes on with the
  files as they are. The drain records no change of its own, and the secrets do not
  depend on the text (§2.7); what a damaged block would change for the drain — say, a
  missing `!/.obsidian/` hiding the settings folder — waits for the next pass, and no
  Commit runs without one;
- when either switch of §2.6 is changed;
- when the root `.gitignore` editor opens and after it saves (*Edit the root
  .gitignore* in the plugin's settings, under *.gitignore*), and after an old version
  of the root `.gitignore` is saved from History;
- inside the one-time collection of older `.gitignore` files (§2.10) — which also
  runs in the background after the plugin starts, until it has once finished.

It does not run after a drain: a `.gitignore` the drain has just received stays as
received until the next Commit or drain starts and restores the blocks.

One pass handles, in this order, `<configDir>/.gitignore`, the plugin's own folder's
file, `<configDir>/plugins/.gitignore`, the root file, and then the `.gitignore` of
every other plugin that has one. Passes run one at a time; a pass asked for while one
runs waits for it — two writers of one file would collide on its staged copy — and every
pass asked for runs, because a later one may follow a switch that changed in between.

For each file the pass reads what is on disk, assembles the form it should have, and
writes only when the two differ. There is no shortcut that skips the read: the file is
small, and a new build changes the blocks while the file on disk has not moved. A
write is crash-safe (chapter 6) — a cut-off write of a rule file would change what
syncs — and logged as a warning: "Managed .gitignore written by the plugin (its blocks
added, repaired or re-versioned)". After a write the matcher forgets what it knew
about that folder's rules, so the rest of the same Commit or drain uses the new ones.

A missing managed file is created: the root one with both blocks and the recommended
defaults between them (operating-system files, the trash, editor leftovers), the
settings folder's with its two blocks only. An existing but empty root file is the
person's choice: it gets the blocks and no defaults.

### What the pass does to a file the person edited

The blocks are found again line by line, not by their markers alone. A line counts as
the plugin's when its text is exactly the plugin's, spaces at its end aside; spaces at
its start make it another rule, as they do for git. Everything the plugin writes is plain
ASCII.

- when both markers of a block are found, everything between them is replaced by the
  block's text;
- the top block is put at the very start of the file and the bottom block at its very
  end, line by line: a line of the block that is already in its place stays, and one
  that is not is inserted there, while every copy of it elsewhere in the file is
  removed. A plugin's line the person moved is thus moved back, not duplicated, and
  rules written above the top block or below the bottom block end up between the two.
  The top block is placed first and the bottom one from the end upward: the root
  file's two blocks share their "Edits…" line, which the other order would take from
  the top block. Blank lines of a block are written, never searched for — a search
  would gather the person's own blank lines;
- a copy of one of the plugin's lines beyond what the blocks need is logged as it is
  removed ("gitignore section anomaly", `duplicate-removed`), since no line of the
  person's file may go without a word. A duplicate is not harmless: `.*` again below
  `!/.editorconfig` would hide that file once more;
- a marker the person changed is no longer recognised — nor is any older form of a
  marker: it stays among the person's lines as text, and a new block is written. A
  marker whose partner is missing makes the plugin guess nothing about where the block
  ends: the lines after it that are not the plugin's stay where they are, as the
  person's — a guess could delete the person's rules;
- everything else — the person's rules and comments between the blocks — stays as it
  is, in its order. Where a block meets the person's text with no blank line between
  them, the pass adds one; blank lines already there stay. When a line the pass removes
  stood between two blank lines, the blank line below it goes too, so no double gap is
  left behind. The file ends with one line break.

So an edit inside a block lasts until the next Commit or drain begins. The root file's
two blocks and the bottom block of `<configDir>/.gitignore` say so in the line under
their version line: "Edits to this block are undone before the next Commit or Sync."
The top block of `<configDir>/.gitignore` does not carry that line; the plugin's own
folder's file says it in its header. To change what the
blocks do, a person writes rules below the top block of the root file or of
`<configDir>/.gitignore`; the bottom blocks cannot be overridden.

### The version line

Right under each BEGIN marker of the two versioned files sits a line with the version
of the build that wrote it, its closing `=====` aligned with the marker's:

```gitignore
# ===== git-easy-sync final - DO NOT EDIT =====
# ===== plugin version: 2.0.10-beta       =====
```

The markers themselves never change from one version to the next; only this line
does. The version line answers one question: which build's rules are these?

- **The same or an older version** — the file is brought to this build's form. After a
  release, each device rewrites both files once when it first runs the new build, and
  devices on the same version produce identical bytes. So the first of them to sync
  sends the change — the root file, and with *Sync configs* on also
  `<configDir>/.gitignore` — and the others find the same bytes on GitHub and send
  nothing for them (chapter 4, §4.3, row 1). That change is expected.
- **A newer version** — this device runs an older build than one that wrote the file.
  The older build leaves the **whole file** alone, both blocks and everything between,
  and logs it once per file and version (`yielded-to-newer`) — the whole file, because
  its two blocks share a line and cannot be left alone one at a time. Without this, two
  builds would rewrite each other's blocks on every sync, for ever. There is one
  exception, in the root file only: `.*` and `.*/` are permanent in its top block. If
  either is missing, the older build puts it back at the top of the block — above
  `!/.gitignore`, since below it `.*` would hide the root file itself — changes nothing
  else, and logs each line it put back (`floor-restored`). Every build keeps these two
  lines in its own top block, so no build fights another over them. Without this
  exception, a person who removed one of them from a file a newer build wrote would
  leave every dot-path visible to git tools, and every device on an older build would
  leave it so. A root file whose version line is newer but which has no complete top
  block — its BEGIN or its END marker missing — is not trusted as a newer build's
  layout: it is logged (`yield-refused`) and brought to this build's form.

Only a version line directly under one of the plugin's BEGIN markers counts. Versions
are compared as release numbers, a pre-release below its release (`2.0.3-beta` is older
than `2.0.3`); a file with no version line counts as older, and a line that cannot be
read never counts as newer. A version line found anywhere else — pasted along with rules
from another vault, say — is treated as a stray copy of the plugin's own line: it makes
no device leave the file alone, and the pass removes it. The log names the removal when
the file holds more version lines than the plugin's blocks need. When one of the blocks
is missing — its BEGIN marker deleted, say, with its version line left behind — the
pass writes the block with a version line of its own and removes the stray one without
a log entry: the count of version lines then matches what the blocks need.

All of these reports go to the log as a warning, "gitignore section anomaly", with the
file, the kind of report and the line or version; none shows a notice.

When two devices' copies of a versioned file meet in a drain, a difference in the
version lines alone is never a conflict: the copy with the higher version wins, and
copies that differ in more are merged without their version lines and given the higher
one (chapter 4, §4.3). When a conflict copy of one of them is written, the person's
file takes the copy's version lines, so a version line never shows up as a difference
between the two (chapter 5, §5.4). This is the one place conflict work writes into the
person's file. If the copy's version is newer than this device's build, the file then
counts as a newer build's, and this device leaves it alone as described above.

### The first sync with an existing repository: seeds

A device that connects to a repository that already has a root `.gitignore` creates
its own root file before the first drain (the restore pass runs first). The drain then
meets two versions of `.gitignore` and no baseline — which would be a conflict on every
new device.

To avoid it, the plugin remembers, in `.runtime/gitignore-seeds.json`, the fingerprint
of the root file and of `<configDir>/.gitignore` whenever their bytes are exactly what
this build writes for a missing file; the seed is made by the same code that assembles
the file, so the two cannot drift apart. After every pass the fingerprints are set or
cleared again. When the drain finds a path with such a fingerprint, no baseline, a
version on GitHub, and a local file equal to the fingerprint, it takes the local file
as the base. (Without a version on GitHub there is nothing to receive, and the file
is simply sent.) GitHub's version then reads as an edit on top of the plugin's, and is
received cleanly; the log says ".gitignore written by this plugin is treated as already
in sync (no conflict)". A `.gitignore` that differs from what the plugin would write
still meets GitHub's as a conflict: those are the person's rules.

### Keeping the root `.gitignore` on one device

Because a person's rules override the top block, a person can write `/.gitignore` below
it. The root file then stops travelling: this device keeps reading it — the plugin
reads the root file whatever it says — but its rules no longer reach the others. One
use is a device that needs its own `.editorconfig` while the others share one: its
local root file simply lacks the shared `!/.editorconfig`, so this device neither sends
nor receives that file.

What this costs: the whole file becomes local, not single rules; and if every device
does it, GitHub holds no copy of the person's rules at all — a device that loses its
file gets back the blocks and the recommended defaults, not the rules. The plugin's own
folder's file cannot be made local: it is rewritten whole. So that a line written by
accident does not go unnoticed, the Commit writes one warning per session — from the
plugin's start to its unload: "root .gitignore not synced — a rule in it keeps it on
this device". A warning before the root `.gitignore` editor opens explains the rules too
(chapter 9).

---

## 2.6 Obsidian's settings folder and the two switches

Obsidian's settings folder — *configDir*, usually `.obsidian/` — holds the app's
settings, themes, CSS snippets and every installed plugin with its settings. Sharing
it between devices is useful: install a plugin once, and every device gets its files
(each device turns it on in Obsidian itself, since the list of enabled plugins stays
on each device, below; chapter 7 covers plugins in depth). It is
also risky: plugins keep tokens and passwords in their `data.json`, and some files
there describe one device only. So it is governed by two switches in the plugin's
settings, both **per device** and both **off by default**:

- ***Sync configs*** — "Sync your vault's config folder (settings, plugins, snippets).
  Per device. When off, nothing in that folder syncs. This plugin's own data.json never
  syncs."
- ***Sync plugins data.json*** — "Enable with caution: plugin data.json files can hold
  tokens and passwords. Per device. When off, no plugin's data.json syncs. When on, a
  plugin's own .gitignore can still keep its data.json out. This plugin's own data.json
  never syncs. Needs "Sync configs": turning that off turns this off too."

The switches live in the plugin's settings, which never travel (§2.7), not in a shared
`.gitignore`: "do I share my settings" is a decision each device makes for itself, and
a line in a shared file would impose one device's decision on all of them.

### *Sync configs* off

Nothing in the settings folder travels, in either direction (rule 3 of §2.2), and the
Commit does not list the folder, nor any part of it: a rule in the root `.gitignore`
that points at the folder or into it — `!/<configDir>/.foo/` — opens nothing on this
device, and is not logged, since the switch decides, not the rule. This is a rule of
the engine. The plugin also writes
the same thing as text, for other git tools that may look at the vault — the body of
the bottom block of `<configDir>/.gitignore` becomes

```gitignore
# Edits to this block are undone before the next Commit or Sync.

# syncConfigDir is OFF on this device.
/.gitignore
*
```

the plugin's own folder's file says `*`, and the `.gitignore` of every other plugin
that has one gets two lines at its end:

```gitignore
# syncConfigDir is OFF on this device (git-easy-sync).
*
```

Editing or deleting these lines changes nothing for the engine. When *Sync configs*
is turned on, the two lines are taken out again — only when they are the file's last
two lines and the comment is the plugin's; a looser match could delete the plugin
author's own lines. A pair already at the end is left exactly as it is found, so two
builds never pile up pairs. The `.gitignore` of a plugin that
has none is not created: a removed plugin's folder must not come back because of it.

### *Sync configs* on

The settings folder joins the opt-in set (§2.3), and the Commit lists it. What travels
is then decided by rules:

- the root file's bottom block brings the folder back for git (`!/.obsidian/`, §2.5);
- the top block of `<configDir>/.gitignore` lets each plugin's folder through, but
  only `main.js`, `manifest.json` and `styles.css` in it:

  ```gitignore
  # Plugin folder allowlist - sync only main.js, manifest.json, styles.css of each plugin.
  # data.json follows the per-device switch "Sync plugins data.json" (Settings).
  # Write your own rules BELOW this block to override it.
  plugins/*/*
  !plugins/*/
  !plugins/*/main.js
  !plugins/*/manifest.json
  !plugins/*/styles.css
  ```

- its bottom block brings back the `.gitignore` files that `.*` in the root hides, and
  keeps out four files that describe one device — the open panes and the list of
  enabled plugins:

  ```gitignore
  # Edits to this block are undone before the next Commit or Sync.

  # Control files, re-admitted at their own node (anchored - bare forms
  # would also resurrect nested ones).
  !/.gitignore
  !/plugins/*/.gitignore

  # Per-device state - never propagate between machines.
  workspace.json
  workspace-mobile.json
  community-plugins.json
  core-plugins.json
  ```

  The `.gitignore` lines are needed because re-admitting a folder does not bring back a
  dot-file inside it; they are anchored because a bare `!.gitignore` would also bring
  back `snippets/.gitignore`; and `!/plugins/*/.gitignore` sits in the bottom block
  because it must come after the top block's `plugins/*/*`, which would hide it again;
- a plugin's own `.gitignore` is read after these and has the last word about its
  folder — within the engine's rules: it cannot bring back a `data.json` while *Sync
  plugins data.json* is off;
- the plugin's own folder sends `main.js`, `manifest.json`, `styles.css` and
  `.gitignore` only, whatever any rule says (§2.7).

Everything else in the settings folder — `app.json`, `appearance.json`, hotkeys,
themes, snippets — travels unless a rule keeps it out. Dot-paths inside the settings
folder are not covered by rule 10 (§2.2): there the text decides. `.*` and `.*/` in
the root file hide them at any depth. The two `.gitignore` lines above bring those
files back, and a `!` rule of the person's in `<configDir>/.gitignore` can bring back
any other dot-file there — `!/.foo` or `!snippets/.bar`: the Commit lists the
dot-files of the settings folder, so such a file travels both ways. A dot-folder
inside the settings folder comes back the same way: `!.foo/` in
`<configDir>/.gitignore` lets git into `<configDir>/.foo/` past the root's `.*/`, the
Commit's listing enters it (§2.3), and the files in it travel both ways. An anchored
`!/<configDir>/.foo/` in the root file does the same.

How the drain decides when both devices changed a settings file is chapter 4's (§4.3):
a plugin's `main.js`, `manifest.json` and `styles.css` go by the plugin's version;
`<configDir>/.gitignore` and the `.gitignore` files in plugin folders are merged like
ordinary files and meet as a conflict when that fails — an exception to the overview's
"the newer edit wins" for settings; every other settings file takes the newer edit,
with no conflict copy.

### *Sync plugins data.json*

Off, no plugin's `data.json` travels, in either direction (rule 6 of §2.2): an engine
rule, also written as `*/data.json` in `<configDir>/plugins/.gitignore` (§2.5). On, that
line becomes `!*/data.json`, and a plugin's own `.gitignore` can still keep its
`data.json` out. When it does, the Commit says so in the log, once per file per session:
"plugin data.json not synced although Sync plugins data.json is on — a .gitignore rule
keeps it out". This plugin's own `data.json` never travels (§2.7), and a held plugin's
(§2.2, rule 1) is refused for its own reason; neither is logged. Settings shows the
switch as it is set, not what travels.

The switch follows *Sync configs*. Turning *Sync configs* off turns it off too and
greys it out; turning *Sync configs* on again makes it reachable but does not switch it
on — sending passwords again must be the person's own act, and a switch shown on that
did nothing would read as "my passwords sync". Stored settings that say
*Sync plugins data.json* on and *Sync configs* off are corrected the same way when the
plugin loads.

Changing either switch saves the setting and runs the restore pass at once, so the
managed files say what the switches say before the next sync.

### Turning *Sync configs* on again

A settings file that was out of the synchronized set may have no baseline when it
comes back, and then both sides hold a version with no common base. For most settings
files the repository's version then wins: the local file is replaced, nothing is sent,
no conflict copy is made, and the log says "Conflict resolved automatically" with the
path and `how: repository-without-base` (chapter 4, §4.3). The local version is not
kept anywhere — the Deleted bin (chapter 1) holds deleted files only. Two kinds of
file are decided otherwise, as above: a plugin's `main.js`, `manifest.json` and
`styles.css` by the plugin's version, and the `.gitignore` files of the settings folder
as a conflict.

The baseline is gone whenever a full Commit ran while the switch was off — one the
person started, or one that a timer or the start-up sync ran — because that Commit
dropped it (§2.9). With no full Commit in between, the baseline survives, and a local
edit made while the switch was off is an ordinary change that the next Sync sends.

---

## 2.7 Secrets

The plugin keeps secrets out by **path**, not by looking into files. It does not scan
content for anything that looks like a password; a token pasted into an ordinary note
travels like the rest of the note.

Two layers keep secrets home.

**Rules in the engine**, which hold whether or not any `.gitignore` exists, and which
no `!` rule can undo (§2.2, rules 2–8):

- this plugin's `data.json`, which holds the GitHub token — never, in any state of the
  switches;
- this plugin's `.runtime/` folder — the queue, the conflict records, the sync store,
  the device's state — never;
- anything else in this plugin's folder except `main.js`, `manifest.json`, `styles.css`
  and `.gitignore` — never;
- every other plugin's `data.json`, while *Sync plugins data.json* is off;
- everything in the settings folder, while *Sync configs* is off;
- a `.git` folder at any depth, and conflict copies (chapter 5).

**Rules in text**, for other git tools while this plugin is not running: the plugin's
own folder's `.gitignore` (§2.5), `<configDir>/plugins/.gitignore` (every plugin's
`data.json`, by the switch), and `<configDir>/.gitignore` — its top block lets only
`main.js`, `manifest.json` and `styles.css` of each plugin through, and its bottom
block hides the whole folder while *Sync configs* is off (§2.6). A person can make the
text layer stricter; the engine layer does not depend on it, so a repository clean-up
that deletes every `.gitignore` widens nothing.

Both layers apply to both directions. A token that somehow reached GitHub — sent by
another tool, say — is never written onto this device by the drain, because the drain
asks the same question (§2.2).

A change already waiting in the queue is held to the same question (§2.2): a plugin's
`data.json` recorded while *Sync plugins data.json* was on is not sent if the switch is
off when the drain runs (§2.9).

---

## 2.8 What a deletion from GitHub never removes

When GitHub reports a file as deleted, the drain normally removes it from the disk
(chapter 4). For some files it does not:

| File | Warning in the log | Why |
|---|---|---|
| The root `.gitignore` and `<configDir>/.gitignore` | "VaultFileReader: remote deletion of a managed .gitignore NOT applied (kept with its rules; the next commit restores it on the server)" | Their loss would expose files they keep private |
| Any file directly in the settings folder | "VaultFileReader: remote deletion of an Obsidian settings file NOT applied (kept; the next commit restores it on the server)" | Obsidian writes these files back itself; a deletion only resets settings |
| Anything in this plugin's own folder | "VaultFileReader: remote deletion of our own plugin file NOT applied (kept; the next commit restores it on the server)" | A repository clean-up must not uninstall the sync plugin itself |

The drain still treats such a deletion as received: the file's baseline goes. The next
Commit finds the file on disk with no baseline, records it as new, and sends it back,
so GitHub has it again after one more Sync. A conflict copy of `<configDir>/.gitignore`
is not removed by such a deletion either; it stays as a synthetic copy (chapter 5,
§5.4).

Deleted as usual: another plugin's `.gitignore` (it belongs to that plugin, like its
folder — the person may delete it on purpose), and everything in the settings folder's
subfolders except this plugin's own folder, so a plugin or theme the person removed on
one device goes from every device. `<configDir>/plugins/.gitignore` needs no guard: it
never reaches GitHub, so no deletion of it can arrive, and the restore pass writes it
again if it is missing.

These guards apply only to what the drain handles at all: with *Sync configs* off, no
path in the settings folder reaches the drain.

A person may delete two of these kinds of file on the device, with these results:

- **The root `.gitignore` or `<configDir>/.gitignore`.** The restore pass writes it
  again before the next Commit lists anything (§2.5) — the root file with its blocks and
  the recommended defaults, the settings folder's with its blocks only. The Commit then
  finds a changed file, not a deleted one, and sends it: the person's rules on GitHub
  are replaced by the plugin's defaults.
- **A file directly in the settings folder.** The Commit records the deletion and sends
  it. The other devices keep their copies (the table above) and send them back, so the
  file returns to this device with their next Sync.

---

## 2.9 A file that leaves the synchronized set, and one that comes back

A file **leaves** the synchronized set when a rule is added that excludes it, a `!` rule
that admitted it is removed, or a switch of §2.6 is turned off. Nothing is deleted
anywhere. The file stays on the disk, its copy on GitHub stays as it is, and the plugin
stops touching it in either direction. The next full Commit that runs while the file is
outside the set drops its baseline, silently: no deletion is recorded or sent (§2.2). If
a change of one rule were read as a deletion, it would remove files on every device.

Two cases are named in the log, once per session, because a person expects these files
to travel: the root `.gitignore` (§2.5) and a plugin's `data.json` while *Sync plugins
data.json* is on (§2.6). The Commit logs nothing else.

A narrower set reaches changes already in the queue too: a change recorded before the
file left the set is not sent. The drain leaves it out of its batch and logs it, once
per drain (§2.2); a batch left with nothing to send makes no commit and leaves the
queue. The file's baseline stays until the next full Commit drops it, as above.

A file **comes back** when the rule goes away or the switch is turned on again. What
happens depends on whether a Commit dropped its baseline meanwhile:

- **The baseline survived** — no full Commit ran while the file was out. The file is an
  ordinary file again, and a local edit made meanwhile is recorded by the next Commit.
  If GitHub's version changed while the file was out, the drain finds that when it
  checks each file against GitHub before sending it (chapter 4, §4.6), and decides the
  file as one changed on both sides (chapter 4, §4.3) — nothing is overwritten unseen.
- **The baseline was dropped.** The next Commit records the file as new. The drain then
  compares it with GitHub's: GitHub has none — it is sent; GitHub has the same — nothing
  to do; GitHub has another version — two versions and no base. For an ordinary file,
  an opted-in dot-file or a `.gitignore` in the settings folder that is a conflict,
  never a silent overwrite (chapter 4, §4.3, row 5; chapter 5). For a plugin's
  `main.js`, `manifest.json` or `styles.css` the plugin's version decides (chapter 7).
  For any other file in the settings folder the repository wins (§2.6).

**Widening looks forward.** This covers the files no Commit records when the set widens:
those this device does not have, and those it has unchanged with a surviving baseline. A
drain asks GitHub for what changed since the last commit this device synchronized
(chapter 4, §4.5). A file that changed on GitHub while it was outside this device's set
is not in that list, so it does not arrive when the set widens. It arrives with its next
change on GitHub — or when the drain reads the repository's whole file list instead,
which it does on the first sync, when the change list reaches 300 files, and after a
rewritten history (§4.5). Until then the device keeps its own version, or has none. The
integration test `settings-lifecycle/I3-sync-config-dir-off-to-on` pins this for *Sync
configs* — for example, plugins installed on another device while the switch was off
here arrive only once they change again.

---

## 2.10 Before a Commit or Sync: the `.gitignore` gate

The `.gitignore` rules decide what a Commit records at all. A Commit that ran while
they were in doubt could publish files the person meant to keep private, or stop
sending files they meant to share. So every run first passes the **`.gitignore`
gate**: a full or one-file Commit, a Sync, the command *Pull from repo and push stored
commits* (a drain without a Commit), and every **automatic run** — the timer of the
*On Interval* sync strategy and *Sync on startup*. The gate lets the run through
when two things are true:

1. **The one-time collection of older `.gitignore` files is not running and has
   proposed nothing** (below). If it has never finished, the gate starts it, or joins
   the one already running (the code calls the collection "the analysis"), and the run
   waits for it to end. An automatic run waits with no window. A run the person started
   waits quietly for up to 3 seconds from the collection's start; then a window shows
   how many folders have been checked so far, with a [Back] button that cancels this
   run. The vault stays editable meanwhile; only Sync and Commit wait. When the
   collection ends without a proposal — whether it finished or not, or failed — the run
   goes on. If it ends by proposing rules, the run stops ("sync stopped: the analysis
   raised a proposal"):
   the collection's own window reports the proposal, which is itself a `.gitignore` in
   dispute, and no second window follows.
2. **No `.gitignore` is in dispute**: no conflict copy of a `.gitignore` that differs
   from its file (a staged proposal, a `.ges-tmp` file, is not a copy). The gate looks
   at every copy the conflict ledger lists, and at the
   files in the root of the vault for a copy of the root `.gitignore` the ledger does
   not list; a copy elsewhere counts only when the ledger lists it. An automatic run
   stops quietly, with "sync blocked: .gitignore in conflict" in the log. A run the
   person started gets a window, "Sync paused — .gitignore is in conflict", that lists
   the files, says why, and offers [Solve conflict], which opens the Diff Panel
   (chapter 5), and [Cancel]. Either way the run does not happen.

There is no "sync anyway". Resolving the dispute needs no sync — the files are on the
device — and the next run passes. This is a deliberate exception to the overview's "one
disputed note never blocks the others": a disputed `.gitignore` is not one note among
others, since it decides what every other note does.

If the gate's own check fails — a file changed while it was read, the fingerprinting
worker was stopped by a reload, the window could not open — the run stops too. "Could
not check" must not read as "nothing to check". The log says "gitignore gate check
failed; sync stopped"; a person's run also shows the notice "Sync stopped: could not
check .gitignore files. See the log." Nothing is remembered: the next run checks again.
This holds for every copy: the ones the ledger lists, and the ones the gate finds by
looking through the root folder — a listing, a size, a read or a fingerprint that fails
there stops the run the same way.

### The one-time collection of older `.gitignore` files

A vault that was synced by plain git, or by an earlier version of this plugin, may hold
`.gitignore` files in ordinary folders. This plugin does not read them (§2.4); were they
simply ignored, the files they kept private would start to travel. So, once, the plugin
**collects** their rules into the root `.gitignore`, and lets the person decide.

1. **What it looks for.** Every file named exactly `.gitignore` outside the four places
   of §2.4 — plus `<configDir>/plugins/.gitignore` when it holds rules of the person's,
   written there before this plugin first rewrote it (by plain git, or by an earlier
   version). The restore pass rewrites that file whole, so the plugin's own lines are
   taken out of it first; if anything is left, the file is renamed to `.bak` before the
   restore pass writes the plugin's version, so the person's rule is not lost.
2. **Where it looks.** Every folder of the vault that git itself would enter — a
   dot-folder only when the root rules let git into it. Whether a folder is excluded is
   judged as git would, by every `.gitignore` on the way. A `.gitignore` inside an
   excluded folder is one git never reads, so it is not collected: moving its rules to
   the root would switch on rules that never applied. On a computer the walk lists
   folders as the Commit's listing does (§2.3): a link is entered only where the
   settings folder follows it, so a `.gitignore` is not collected twice, and a link — a
   loop, or one whose target is gone — cannot keep the walk from finishing; so it has no depth limit, and goes to the
   bottom of the tree. If the walk cannot finish — a folder cannot be listed — the
   collection is not marked as done, because a `.gitignore` it missed must not be forgotten for good. It
   then runs again with every run that reaches the gate, and the run goes on once the
   walk has ended (§2.13). The log line "gitignore migration" says why: "the vault walk
   could not finish:", then the first folder it could not enter and the cause — "could
   not be listed" — and how many more there were.
3. **How rules are moved.** Each rule is rewritten so that it means the same thing from
   the root. A rule with no slash, or with only a slash at its end, matches at any depth
   below its folder: `p` in folder `d` becomes `d/**/p`, and `p/` becomes `d/**/p/`. An
   anchored rule — a slash at its start or in its middle — becomes `/d/p`. A `!` stays;
   comments and blank lines stay. An escaped `\#` or `\!` at the start loses its
   backslash, since behind a prefix those characters are no longer special, and Windows
   line ends are dropped. A `!` rule that names a dot-path without wildcards is
   anchored, so that it grants something (§2.3). Files are taken shallowest
   first, so a deeper file's rules still come later and win. Each file's rules start
   with a comment, `# rules from d/.gitignore`.
4. **The proposal.** The collection runs the restore pass before it walks, so the root
   file is in this build's form. The result is the root file's own text above its bottom
   block, the moved rules, and the bottom block. It is saved at the root of the vault as
   a conflict copy of the root `.gitignore`, named with the reserved label `Old
   gitignore files`: `.gitignore.conflict-from-Old gitignore files-<time>`. The person
   accepts it, edits it, or discards it, in a conflict editor like any other conflict
   copy (chapter 5). Until then the gate holds every run. A *Device label* equal to `Old
   gitignore files` gets ` (What⁇)` added, in the settings field and when the settings
   load, so a device's real conflict copies are never taken for a proposal. (`⁇` is one
   character, U+2047; a plain `?` is not allowed in a Windows file name.)
5. **The originals** that contributed a rule are renamed to `.gitignore.bak` (or `.bak2`,
   `.bak3`, … when that name is taken). Nothing is deleted. A file without rules is left
   as it is — renaming it would only churn files. The `.bak` files are dot-files, so they
   stay on the device.

Discarding the proposal discards the moved rules: the originals are `.bak` files by then,
and their copies on GitHub are still removed (below). The rules survive only in the
`.bak` files and in the repository's history.

When the collection runs by itself, a window appears only when it has made a proposal.
**Check now** — under *Check all .gitignore files* in the plugin's settings — runs it
again whenever the person asks, for a `.gitignore` they added to a folder later, which
the plugin does not notice by itself. It always reports in a window: rules collected,
nothing found, a walk that could not finish, or a root file without its bottom block
(then no proposal is built: accepting one without that block would drop the rules that
must hold, `*.conflict-from-*` among them). For a walk that could not finish it names the
first folder, so the person can find the cause: "Could not check the folder "Notes", so
a .gitignore file may have been missed. The check is not marked as done and runs again
before each sync." — with "(and 2 more)" after the name when there were more, and "the
vault's root folder" for the root. To point the window at a `.gitignore` copy
still in dispute, it looks for one as the gate does; if that check fails, the person
sees "Could not check .gitignore files:" with the error instead of the window, although
the collection itself has finished.

**A stop in the middle** is repaired at the next start, before the sweep of interrupted
writes (chapter 6, §6.4). The collection writes the proposal to a staged copy first,
then the in-progress marker `.gitignore-migration-in-progress` listing the files it is
about to rename, then renames them, then gives the proposal its name, then writes the
done marker and removes the in-progress marker. At start, the repair finishes whatever
the markers say is unfinished.

**Rules set aside are owed until a proposal carries them.** Every rename into `.bak` —
the one of `<configDir>/plugins/.gitignore` (step 1) and those of the originals — is
first written into a third record, `.gitignore-migration-unoffered`: the `.bak` files
whose rules no proposal has carried yet. It is cleared when the proposal gets its name,
or when the run that read them found no rule in them. A run that stops before that —
refused, a walk that could not finish, an error, a stop of the app, a staged proposal
that is gone — leaves it; the collection then counts as not done, and the next run that
gets as far reads the rules back from the `.bak` files and offers them with any it
finds, each in its place in the order. Their originals that GitHub may hold are queued
for removal like the others. A `.bak` file the person has deleted meanwhile is skipped,
with "gitignore migration: a file set aside is gone, its rules cannot be offered" in
the log. The state "originals renamed, staged proposal gone" is also noted at start, in
the log only: "gitignore migration: an earlier run stopped before its proposal was
saved — the next check offers its rules again". Nothing is shown: nothing is lost, and
nothing is asked of the person — the next full run offers those rules.

The done marker, `.runtime/.gitignore-migration-done`, is inside the plugin's records,
so a Reset (chapter 1, §1.5.1) runs the collection again. The in-progress marker and the
record of rules set aside sit in the plugin's folder outside `.runtime/`, so a Reset
does not lose them.

The collection runs by itself in the background after every start of the plugin until
it has once finished, and whenever the gate finds it unfinished.

### Removing the moved files from GitHub

The original `.gitignore` files are still on GitHub after the collection, where plain
git keeps reading them. The done marker therefore keeps the list of their paths. After
every drain that actually ran and ended without being cancelled or failing — from a
Sync, an automatic run or *Pull from repo and push stored commits* — the plugin deletes
those paths on GitHub in one commit of its own, "Remove N nested .gitignore files
consolidated into the root at <time> (<device>)", and shows "Removed N nested .gitignore
files from the repository — their rules now live in the root .gitignore." It deletes
only paths that are still there, because a deletion of a file GitHub does not have is
refused. The list is cleared once the commit is on GitHub, or at once when none of its
paths is there any more; a failure keeps it for the next time. To see which paths are
still there, the step reads the repository's whole file list; if GitHub returns that
list cut short (it does for very large repositories, overview §0.8), the step waits for
a later drain — the drain itself needs that list only in the cases of chapter 4, §4.5,
and may still run. With nothing on the list the step costs one read of the marker and no
request. It runs after an automatic run and after *Pull from repo and push stored
commits* too, because a device that never runs a full Sync would otherwise keep the old
files on GitHub for good. It does not run after a call that found another drain already
running — the outcome would describe that other drain, and the step would push beside it
— and not while the plugin is waiting to reload itself (chapter 7). A collection run
again by Check now adds its paths to the list; it never replaces it.

The list is also rebuilt from the disk, because a Reset wipes it with the done marker.
Every collection run that finishes — the first, one after a Reset, Check now — puts on
the list `<folder>/.gitignore` for each folder that holds a `<folder>/.gitignore.bak`
(or `.bak2`, `.bak3`…) and no `<folder>/.gitignore`: a file an earlier collection moved
aside. Only a folder whose `.gitignore` the collection itself would move counts — never
the four files the plugin manages, and never a plugin's own folder. Since only paths
still on GitHub are deleted, such a path costs nothing when it is gone there already;
a run that rebuilt the list makes the next drain read the repository's file list once.
A `.gitignore.bak` the person made by hand counts the same: the `.gitignore` of that
folder is then removed from GitHub, where it matches the vault, which has none.

---

## 2.11 Folders and `.gitkeep`

git, and so GitHub, keeps no empty folders. Without help, another device could not tell
a folder the person emptied from one they deleted, and an empty folder would never
travel at all. The plugin settles this with an empty file, **`.gitkeep`**, in every
ordinary folder of the vault:

- an emptied folder still holds its `.gitkeep`, so it stays — and syncs — everywhere;
- a deleted folder takes its `.gitkeep` with it; on the other devices the folder goes
  once the files in it are gone.

**Which folders.** Every *ordinary* folder — one with no segment that starts with a dot
— gets one, whatever the `.gitignore` says: putting the file is unconditional, and
whether it travels is left to the rules (below). An excluded folder gets one too, which
then stays on the device like the rest of the folder — in a large excluded tree, one in
every subfolder (§2.13). The root of the vault gets none. A folder that is a link, or
lies behind one, gets none — Obsidian's folder list goes through a link to outside the
vault, and a `.gitkeep` there would be written outside it — and a recorded `.gitkeep`
there is held like a note behind a link: kept, never sent as deleted (§2.3). A dot-folder (`.obsidian/`,
`.trash/`, `notes/.drafts/`) gets none, and the plugin never removes one there either:
a `.gitkeep` the person puts into a dot-folder, or at the root, is an ordinary file.
The bottom block's `!.gitkeep` names the root one, so it travels; in an opted-in
dot-folder the same line lets one through `.*` — the settings folder counts as one
while *Sync configs* is on, except a plugin's folder, where `plugins/*/*` hides it again;
in any other dot-folder it stays home (§2.2, §2.3).

**Always empty.** A `.gitkeep` has no content, everywhere — one form, whatever the
canonical-form setting (chapter 3, §3.6, which also exempts it from the guard against a
note that suddenly became empty). One that has some is cut to
zero bytes on the device, with a warning in the log (".gitkeep must be empty — truncated
to zero bytes"). One that arrives non-empty from GitHub is not written — the empty one
stays, its baseline keeps GitHub's version, an ordinary folder is put on the list of
folders below, and the next Commit sends the empty one back (".gitkeep from
the server is not empty — keeping the empty one and sending it back"). The drain reads
every `.gitkeep` on the device as empty. So two `.gitkeep` files can never be a conflict;
and when one side deleted a `.gitkeep` both sides had, the deletion wins over any
"change" (chapter 4, §4.3).

**Hiding a folder's name.** `!.gitkeep` sits in the bottom block of the root file
(§2.5), so no rule of the person's can hide a `.gitkeep` by name. What decides is the
form of the rule that hides the folder: `/private/` hides the folder whole — git does
not enter an excluded folder, so its `.gitkeep` stays home and the folder's name never
reaches GitHub; `/private/*` hides what is inside, and the folder shows on GitHub,
empty.

### Who writes them, and when

The Commit owns ordinary folders' `.gitkeep` files; they are not the person's files.

- **A list of folders to look at.** The plugin keeps, in memory, a list of folders to
  look at in the next full Commit. A folder is put on it when Obsidian reports it
  created, deleted or renamed (both names), by a start-up scan, and by the drain
  (below). A folder on the list covers everything under it. The list is lost with the
  plugin, and that is safe: after every start, a scan in the background — after the
  vault is loaded, 100 folders at a time — puts back every ordinary folder whose
  `.gitkeep` is missing, not empty, has no baseline, or has a baseline of a non-empty
  version, and the folder of every `.gitkeep` with a baseline whose folder is gone. A
  folder whose creation Obsidian did not report is found by that scan at the next start.
  On a phone the scan costs about 9 ms per folder (measured: 46 folders in 0.4 s), about
  17 s for 2 000 folders, spent in the background.
- **Why events here.** Everywhere else the Commit walks the vault instead of listening
  to edit events (overview §0.5). Folders are the one exception: a `.gitkeep` is a
  dot-file, which Obsidian's index does not list, so looking for it in every folder on
  every Commit would cost a look-up on disk per folder each time; the start-up scan pays
  that once per start. Obsidian's folder events only put a folder on the list; the
  Commit still decides from what is on disk, and the start-up scan covers any event that
  was missed. The listeners start once Obsidian has loaded the vault; during the load
  Obsidian reports every folder as created.
- **The full Commit** takes the list and, in every folder under the folders listed,
  writes an empty `.gitkeep` where it is missing or not empty, after checking that the
  folder still exists — writing into a deleted folder would bring it back. The changes go
  into ordinary batches with the person's changes: a new `.gitkeep` is sent, a `.gitkeep`
  of a folder that is gone is sent as deleted, and the record of a `.gitkeep` in a folder
  a rule now excludes is dropped without sending anything; batches hold at most 100
  files, as always (chapter 3, §3.7). A folder whose `.gitkeep` the running drain is
  removing is skipped and stays on the list — writing it would bring back a folder the
  drain is deleting — and so does a folder whose write failed. The one-file Commit does
  not do this.
- **The Commit's scan** never reports an ordinary folder's `.gitkeep` itself, and does
  not treat a missing one as deleted. Without this, a `.gitkeep` would have two owners
  that disagree: deleting one by hand would send a deletion for its folder, and a scan
  that missed them could record a deletion for every folder at once.

A `.gitkeep` the drain removes does not go to the Deleted bin (chapter 1).

### Removing folders the drain emptied

After the drain has applied deletions from GitHub, it removes the folders those deletions
left empty, walking up from each deleted file's folder, deepest first. A folder goes only
if it is truly empty — a `.DS_Store` or any other dot-file counts as content, and so
does a link, dead or alive (§2.3) — and is checked again right before it is removed, because no platform offers "remove only if
empty" and the removal itself is recursive. One empty ordinary folder stays: one whose
`.gitkeep` the person deleted by hand on this device while it still has a baseline,
because GitHub still has it. That folder is put on the list, so the next Commit writes
its `.gitkeep` back. The root, the settings folder and the plugins folder are never
removed. Folders that were empty before the drain are not touched, since this removal
starts only from what this drain deleted.

**Nothing inside a folder is ever deleted to remove the folder.** If a folder deleted on
one device still holds anything on another — a `.DS_Store`, a file a `.gitignore` keeps
out, a note not committed yet — it stays there, gets a new `.gitkeep`, and comes back to
the other devices, empty. Deleting it on the device that still held something makes it
go for good (§2.13).

---

## 2.12 Where the plugin differs from git

The plugin writes git's format and follows its rules where it can, so that `git status`
in the vault agrees with it as far as possible. It differs on purpose in these places:

- **Only four `.gitignore` places count** (§2.4). git reads a `.gitignore` in every
  folder; the plugin neither reads nor sends one elsewhere.
- **A `!` rule for a dot-path must name one path** (§2.3). git honours an unanchored
  `!.name/` or a pattern anywhere; the plugin opens no dot-path at the root of the
  vault with them, only inside an opted-in folder and the settings folder, and `!.name`
  means the root path only, where git would take it at any depth. A dot-file inside an
  ordinary folder cannot be opted in.
- **Rules apply to files already synchronized.** git keeps tracking a file it already
  tracks when a rule starts to exclude it; the plugin stops touching it in both
  directions (§2.9).
- **The engine's rules hold whatever the files say** (§2.2, §2.7). git sees only the
  text.
- **A `.gitignore` in conflict**: the file on the device counts, its conflict copy never
  does. git would read the text between conflict markers as rules.
- **A deleted managed `.gitignore`** arriving from GitHub is not applied (§2.8).

One rule surprises people in git and here alike: a file inside an excluded folder cannot
be taken back in (`!/.myconfig/foo.md` alone does nothing — un-hide the folder).

---

## 2.13 Limits, accepted risks and open defects

### Accepted

- **A file that leaves the set and comes back may have lost its baseline** (§2.9). If
  another device changed it in between, the drain finds two versions and no base: a
  conflict outside the settings folder; inside it, for most files, the repository's
  version replaces the local one, which is kept nowhere — a deliberate exception to I1,
  logged as a warning (§2.6). `settings-lifecycle/I10-sync-configs-on-mid-commit` and
  `settings-lifecycle/I11-sync-configs-back-on-repository-wins` run these cases on real
  GitHub.
- **Secrets are kept out by path only** (§2.7). A password in an ordinary note travels.
- **A `.gitignore` added to an ordinary folder later is not noticed by itself** (§2.10).
  Its rules do nothing until the person presses Check now.
- **Keeping the root `.gitignore` on one device makes the whole file local**, and if
  every device does it GitHub holds no copy of the person's rules (§2.5).
- **The first sync after a release** rewrites the two versioned files once on each device
  that runs the new build; the first device to sync sends the change (§2.5). Expected,
  not a fault.
- **An unfinished listing of an opted-in folder** makes that Commit conclude nothing
  about the folder's files — no deletion is recorded, which is the safe side (§2.3). A
  file deleted there is recorded by the next Commit whose listing finishes. The log line
  "dot-space walk did not complete" names the folder on every Commit whose listing of it
  did not finish.
- **An excluded folder still gets a `.gitkeep`** in every ordinary subfolder (§2.11); in
  a large excluded tree that is many small files on the device, none of them sent.
- **A folder deleted on one device comes back empty** when another device still holds
  something in it — even only a `.DS_Store` (§2.11). It goes for good once it is deleted
  on the device that held something.

- **A path that is a link, or behind one, is not synchronized on the computer that has
  the link** (§2.3), in either direction — an ordinary note as much as a dot-path.
  Another device without the link syncs the same path normally. A note behind a link
  keeps its baseline — held — except in the settings folder, or when a rule excludes it
  (§2.3).

### Open — how the code behaves now, not decided as intended

- **Widening looks forward** (§2.9). A file changed on GitHub while it was outside this
  device's set arrives only with its next change, or when the drain reads the whole file
  list (§2.9). Pinned by `settings-lifecycle/I3-sync-config-dir-off-to-on`; whether
  widening should also bring in what changed meanwhile is not decided.
- **A collection walk that cannot finish is walked again before every run** (§2.10):
  every run, automatic or the person's, waits for the whole walk once more — on a phone
  that can take tens of seconds — until the folder that cannot be listed is dealt
  with. The log names the folder.
- **Deleting the root `.gitignore` or `<configDir>/.gitignore` on a device sends the
  plugin's defaults** in place of the person's rules on GitHub (§2.8).
- **A stray version line** in a versioned file is removed without a log entry when one of
  the plugin's blocks is missing from that file (§2.5). The line is the plugin's own;
  nothing of the person's is lost.
- **Rules set aside keep nothing home until their proposal is accepted** (§2.10). The
  rules moved out of `<configDir>/plugins/.gitignore` into its `.bak` apply nowhere
  meanwhile; while a proposal waits, the gate stops every run, but a run that ends
  without one — refused, a walk that could not finish, an error — stops nothing, so a
  plugin those rules kept home is synchronized until a later run offers them and the
  person accepts. Pinned by `tests/sync2/change-detector.test.ts`.

---

## 2.14 Which part keeps which promise

| Promise | How this chapter's rules keep it |
|---|---|
| **I1** — no local change is lost silently | Leaving the set is never a deletion (§2.9). A deletion from GitHub never removes the managed `.gitignore` files, settings files directly in the settings folder or the plugin's own files (§2.8). An unfinished listing records no deletions (§2.3). The collection renames, never deletes (§2.10). Removing an emptied folder never deletes anything inside it (§2.11). One deliberate exception: most settings files that come back without a baseline take the repository's version, with a warning in the log (§2.6). |
| **I2** — no remote change is overwritten silently | Both directions ask one question (§2.2), so a device never writes a file it would not send. A file that comes back keeps its baseline and is checked against GitHub before it is sent, or has none and meets GitHub's version as a conflict outside the settings folder (§2.9). |
| **I3** — synchronization settles | The restore pass writes only when bytes differ, and devices on one version write identical bytes (§2.5). An older build leaves a newer build's file alone, so two builds never rewrite each other's blocks (§2.5). A `.gitkeep` is always empty and never a conflict (§2.11). |
| **I4** — a batch is all-or-nothing for the drain | Not touched by scope. |
| **I5** — the bookkeeping stays consistent | Each operation keeps its scope settings from start to end (§2.2); a path is never half in the set — permitted and findable are one set (§2.3), with the exceptions of §2.13; asking about a dot-path without scope settings throws. |
| **I6** — nothing retries forever | The gate never retries by itself: a failed check stops the run, and the next run checks again (§2.10). The removal from GitHub keeps its list on failure and tries once after each later drain (§2.10). A collection walk that cannot finish is tried once per run, not in a loop (§2.13). |
| **I7** — a crash after any batch is harmless | Every write of a managed `.gitignore` is crash-safe (§2.5, chapter 6). The collection's markers let the next start finish or report it (§2.10). The list of folders for `.gitkeep` is rebuilt by the start-up scan (§2.11). |

---

## 2.15 Implementation notes

### 2.15.1 Where the code is

| Part | Code |
|---|---|
| The one question (§2.2) | `ChangeDetector.checkSyncable(path, scope)` → `isSyncable` (`src/sync2/change-detector.ts`), with `isDotPath`, `isOrdinaryFolderGitkeep`, `isUnhonouredGitignore`, `CONFLICT_SIBLING_PATTERN`, `OWN_PLUGIN_SYNCED_FILES`; the held folders through `isHeldPath` (`src/sync2/held-plugins.ts`). The drain asks it through `discovery.ts` and, for the queue, `withoutPathsOutOfSet` (`src/sync2/drain.ts`) — one `isSyncable` dep, wired in `Sync2Manager.buildDeps(scope)` |
| One scope per operation | `ScanScope` (`optIn`, `syncConfigDir`, `pushPluginsDataJson`, `open`), `beginScan` / `endScan` (`change-detector.ts`); opened by `findChanges`, `findChangeForPath`, `Sync2Manager.commitFile` and `Sync2Manager.drain` |
| Dot-paths (§2.3) | `src/sync2/dot-space.ts`: `readRootGitignore` (the opt-in set: `dotFiles`, `walkTargets`), `classifyRule`, `negationRules`, `underWalkTarget`, `walkDotDir`; the Commit's listing in `ChangeDetector.enumerate` and `statOptInDotFiles` |
| The matcher (§2.4) | `GI` (`src/gi.ts`): `ignored`, `ignoredAsync`, `preloadAsync`, `invalidate`, `dirIgnored`; the four places in `isWhitelistedGitignoreDir` / `whitelistedGitignoreDirs`. Built in `main.ts` with `whitelistedGitignoreDirs(configDir)` for the engine and with every level honoured for the collection's walk |
| The managed files and the restore pass (§2.5) | `GitignoreInvariants` (`src/sync2/gitignore-invariants.ts`): `enforce` → `enforceNow` (`enforceConfigDirGitignore`, `enforceSelfPluginGitignore`, `enforcePluginsDirGitignore`, `enforceRootGitignore`, `enforceForeignPluginGitignore`), `assemble`, `sectionsFor`, `seedFor`, `noteSeedState`, `withPermanentTopRules`; the texts `ROOT_INVARIANTS_BODY`, `rootFinalBody`, `ROOT_RECOMMENDED_DEFAULTS`, `CONFIG_DIR_INVARIANTS_BODY`, `configDirFinalBody`, `pluginsDirGitignore`, `selfPluginGitignore`, `PERMANENT_TOP_RULES`. Reassembly: `assembleManagedSections`, `applyForeignSilencer` (`src/sync2/gitignore-assemble.ts`). Markers and version lines: `src/sync2/gitignore-markers.ts` (`beginMarker`, `endMarker`, `versionLine`, `parseVersionLine`, `newerVersionIn`, `foreignSilencerComment`, `parseForeignSilencer`, and for the drain `highestVersionIn`, `restampVersionLines`, `withoutVersionLines`). The log lines are wired in `main.ts` where `GitignoreInvariants` is built (`onWritten`, `onAnomaly`) |
| Seeds (§2.5) | `GitignoreSeedStore` (`src/sync2/gitignore-seeds.ts`), used by the drain's `applySeedAncestor` (`src/sync2/drain.ts`) |
| The kept-out log lines (§2.5, §2.6) | `ChangeDetector.logKeptOut`, called from the Commit's first stage |
| The switches (§2.6) | settings `syncConfigDir`, `pushPluginsDataJson` (`src/settings/settings.ts`); the tab (`src/settings/tab.ts`); `pluginsDataJsonToggleState` (`src/settings/toggle-rules.ts`) |
| Remote deletions not applied (§2.8) | `makeVaultFileReader(...).remove` (`src/sync2/vault-file-reader.ts`) |
| The gate (§2.10) | `gitignoreGate`, `confirmPendingConflictsBeforeSync`, `ANALYSIS_QUIET_MS` (3000) (`src/main.ts`); `findGitignoreDisputes` (`src/diff2/synthetic-detector.ts`); the windows `GitignoreDecisionModal` and `GitignoreAnalysisModal` |
| The collection (§2.10) | pure part `src/sync2/gitignore-migrate.ts` (`findMigrationCandidates`, `translateFile`, `stripOurPluginsDirTemplate`, `splitAtFinalSection`, `buildMigrationProposal`, the marker's list format); procedure `src/sync2/gitignore-migration.ts` (`runMigrationFull`, `runMigrationResume`, `isMigrationDone`, `readDoneMarker`, `migrationReportText`, `IN_PROGRESS_MARKER_NAME`, `DONE_MARKER_NAME`, `UNOFFERED_MARKER_NAME` with `moveAside`); in `main.ts` `startMigrationAnalysis`, `runGitignoreCheck`, `showMigrationReport`, `migrationDeps`; the reserved label `MIGRATION_DEVICE_LABEL` (`src/sync2/conflict-siblings.ts`) |
| Removal from GitHub (§2.10) | `deleteMigratedFromRemote` (`src/sync2/gitignore-remote-cleanup.ts`), called by `cleanupMigratedGitignoresOnRemote` (`main.ts`) after `sync`, `backgroundDrain` and `uploadOnly` |
| `.gitkeep` and folders (§2.11) | `FolderJournal`, `FolderWatcher`, `scanFolders`, `planGitkeeps` (`src/sync2/folder-journal.ts`, `folder-watcher.ts`, `folder-scan.ts`, `gitkeep-plan.ts`); the Commit's `gitkeepPhase` (`sync2-manager.ts`); the empty form in `canonicalizeForPath` (`src/sync2/text-normalize.ts`); the drain's side in `VaultFileReader` and `sweepEmptyFolders` (`src/sync2/folder-sweep.ts`) |

### 2.15.2 Names in the code and in this chapter

| This chapter | Code |
|---|---|
| the synchronized set; "is this path synchronized?" | syncable; `checkSyncable`, `isSyncable` |
| an operation's scope settings | `ScanScope` (the scan scope) |
| the matcher | `GI` |
| the opt-in set; a named dot-file; an opted-in folder | `OptInSet`; `optIn.dotFiles`; `optIn.walkTargets` (a walk target) |
| the four places where a `.gitignore` counts | the honoured or whitelisted levels |
| the managed `.gitignore` files; the restore pass | the managed files; `GitignoreInvariants.enforce()` (also "the invariants") |
| the top block; the bottom block | the `invariants` section; the `final` section |
| an older build leaves the file alone | the yield, `yielded-to-newer` |
| the two lines in another plugin's `.gitignore` | the silencer |
| seeds | seed markers, `gitignore-seeds.json` |
| the `.gitignore` gate | `gitignoreGate` |
| the collection of older `.gitignore` files | the migration, the analysis; in the settings, *Check all .gitignore files* |
| the proposal | the migration proposal, a synthetic copy with the label `Old gitignore files` |
| the list of folders to look at | the folder journal |
| labels in comments and tests | D1–D3, D5–D7 and D6a — the dot-path rules of §2.3 and §2.4 (D1: hidden by default; D2: the opt-in set; D3: a nested dot-path needs its own rule; D5: the four places and anchored rules; D6: no other `.gitignore` travels; D6a: secrets and a control file kept on one device; D7: permitted only if findable). "D4" in the code names a step of the Reset, and the `D8-*` integration tests are an unrelated series. The `.gitkeep` rules are numbered I1–I38 in comments and tests, and the integration tests in `settings-lifecycle/` are numbered I1–I11; none of these is the promises I1–I7 |

### 2.15.3 Tests

- **The one question.** `tests/sync2/change-detector.test.ts`: the unconditional rules
  ("unconditional rules — independent of every .gitignore"), the honoured places,
  conflict copies, the dot-path rules TD7.1–TD7.5 (an operation without a scope throws),
  "scope belongs to the OPERATION, not to the detector", the held folder, "files kept
  out by a .gitignore rule are named in the log, once", and the listing of opted-in
  folders ("pass 3 — walkDotDir…", "PER TARGET…", "reports the incomplete target…", a
  tree 70 levels deep listed to the bottom with the walk finished);
  "a link to a folder, on the computer" (real links on disk: a loop listed once and
  finished, a link into the vault neither listed nor read as deleted, the drain's
  question without a walk, a link to the vault root, a link outside the vault not
  followed, a walk target that is a link not entered, a vault path with `й`, a dead link
  passed by with the walk finished). `tests/sync2/link-check.test.ts`: the listing (each
  kind of link in its own list, a dead link not failing it, the root, a gone folder, the
  phone's listing, no base path), the log line once per link per run, and the question
  "is this path a link, or behind one?" (outside the vault, a second name, a loop, a
  file link alive or dead, a gone folder, a failed listing throws, one listing per
  folder). `tests/sync2/gitignore-migrate.test.ts` "a link, on the computer": the
  collection's walk over a loop, a second name, a folder outside the vault and a dead
  link. A dead link next to what a listing looks for hides nothing: a write cut short
  (`atomic-write.test.ts`, which also pins that nothing outside the vault is touched
  through a link), the migration proposal at the pre-sync check
  (`diff2/synthetic-detector.test.ts`) and at the start-up resume
  (`gitignore-migration.test.ts`), a conflict copy (`synthetic-conflicts.test.ts`,
  `conflict-siblings.test.ts`), another plugin's `.gitignore`
  (`gitignore-invariants.test.ts`, which also pins that a plugin folder that is a link
  back into the vault is never written through, and one to a folder outside the vault
  is kept in shape like any other). A folder holding a link, dead or alive, is never removed as
  empty: the drain's removal (`vault-file-reader.test.ts`) and the Commit's after a
  forbidden-name move (`sync2-manager.test.ts`). `change-detector.test.ts` "an ordinary
  note and a link, on the computer": a note behind a link to an outside folder, a note
  that is a link, an opted-in dot-file that is a link — none sent, and the drain's
  question says no; a note with a baseline now behind a link (a changed note behind a
  folder link, a dead folder link, a real folder replaced by a link, a note replaced by
  a link or by a dead one, an unchanged note) — never a change or a deletion, its
  baseline held; the link removed with nothing put back — a deletion for every held
  note; the folder put back with the same bytes — nothing; a rule beats the link,
  live or dead — the baseline dropped; and the cost: an unchanged note lists no folder, a changed one
  only the folders on its way. A conflict copy behind a link to an outside folder is
  neither removed by the clean-up (`synthetic-conflicts.test.ts`) nor listed in the
  panel (`diff2/synthetic-detector.test.ts`). `sync2-manager.test.ts` GITKEEP: no `.gitkeep` is written
  through a folder link, and a recorded one behind a live or dead link is held;
  `gitkeep-plan.test.ts`: held, unless a rule excludes it.
  The settings folder: `link-check.test.ts` "in the settings folder a link counts as the
  vault's own" — a live link to a file or folder outside the vault listed as a file or
  folder, the settings folder itself a link, a dead link, a link into the vault, to the
  root, to a folder holding the vault, a loop behind a followed link — each a link; the
  same link elsewhere stays a link; the question agrees. `change-detector.test.ts`: a
  file replaced by a link to a file — its content travels; a folder moved out and
  linked back — no change, and removing the link deletes its files; a link never
  synced — its files sent; a dead link held, its target back — nothing; a target there
  but empty — its files deleted; a dead link removed — deletions; the root, the folder
  itself and a loop — each file once, the walk finishes. A followed link is entered by
  the sweep of interrupted writes, a write behind it lands where it leads, a write to a
  link to a file puts a plain file there (`atomic-write.test.ts`), and an emptied
  followed link is never removed as a folder (`vault-file-reader.test.ts`,
  `sync2-manager.test.ts`).
  The test vault's index follows a link as Obsidian's does
  (`mock-obsidian-platform.test.ts`).
  "a rule a person adds: what it opens, the Commit finds" runs the plugin's own
  `.gitignore` files with a person's lines added: a root `!/<configDir>/.foo/` opens a
  dot-folder in the settings folder; a dot-file inside an opted-in folder stays out
  without a rule of its own; `!/.foo` and `!snippets/.bar` in `<configDir>/.gitignore`
  bring dot-files of the settings folder into the Commit; "a dot-folder the rules bring
  back is walked, as git would enter it" — `!.foo/` alone in `<configDir>/.gitignore`,
  an unanchored `!.sub/` in the root file, a plugin's own `!themes/`, an unchanged file
  there not read as deleted, the rule taken away again dropping the baseline with no
  deletion, `.git` and the plugin's `.runtime/` never entered, and on a phone (a
  matcher that cannot read files by itself) the walk reading the levels first.
  `tests/sync2/secret-leak-guard.test.ts`: secrets with and without `.gitignore` files,
  the settings folder off, the plugin's own folder, and the bottom block's patterns.
- **Dot-paths and the matcher.** `tests/sync2/dot-space.test.ts` (the forms of §2.3 and
  the warning, "a rule for a path inside a walked folder is not warned about", "the
  warning says what is true for the rule's shape", and
  the opt-in set, "Sync configs off: a root rule into the settings folder opens nothing,
  silently"); `tests/diff2/synthetic-detector.test.ts` "toggle off: a root rule naming a
  folder INSIDE configDir does not bring it back"; `tests/gi.test.ts` (the four places, no entry into an
  excluded folder, a folder a lower file brings back, and the one internal call of the
  `ignore` library the matcher relies on); `tests/gi-dot-space-probes.test.ts`
  (anchored and bare forms); `tests/diff2/synthetic-detector.test.ts` (the list of
  conflict copies enters the dot-folders the Commit enters);
  `tests/gi-git-parity.test.ts` compares the matcher with real git where git is installed
  (skipped otherwise).
- **The managed files.** `tests/sync2/gitignore-invariants.test.ts` (creation, layout,
  rewriting, the yield and `.*` / `.*/`, the switches, other plugins' files, seeds, the
  blocks' text), `tests/sync2/gitignore-assemble.test.ts` (reassembly line by line),
  `tests/sync2/gitignore-markers.test.ts` and
  `tests/sync2/gitignore-version-line.test.ts`.
- **The switches.** `tests/settings/toggle-rules.test.ts`.
- **The queue and a narrower set.** `tests/sync2/drain.test.ts` ("a queued change whose
  path left the set before the drain": content, a deletion, a rename into an excluded
  folder, a batch left empty, an empty repository, the asynchronous answer);
  `tests/sync2/drain-deps.test.ts` (the question reaches the drain itself); on real
  GitHub, `settings-lifecycle/I12-queued-change-left-the-set`.
- **Remote deletions.** `tests/sync2/vault-file-reader.test.ts`; on real GitHub,
  `self-protection/remote-delete-keeps-{gitignore,obsidian-settings,own-plugin}`.
- **The gate, the collection and the removal from GitHub.**
  `tests/main-pre-sync-gate.test.ts` (a failed check stops the run, for a copy the
  ledger lists and for one found in the root folder; Check now when its look-up fails;
  an automatic run waits for the collection with no window and goes on after a walk
  that could not finish; two overlapping automatic runs share one walk),
  `tests/diff2/synthetic-detector.test.ts` (every failure of the look-up through the root
  folder is an error), `tests/sync2/gitignore-migrate.test.ts` (the walk names where it stopped),
  `tests/sync2/gitignore-migration.test.ts` (including stops at every step; rules set
  aside in a `.bak` offered by the next run that finishes — after a refusal, a walk that
  could not finish, an error, a stall, a power loss after each write; "the GitHub-removal
  list is rebuilt from the .bak files after a Reset"; "an unfinished check names the
  folder it stopped at"),
  `tests/sync2/gitignore-remote-cleanup.test.ts`,
  `tests/main-remote-cleanup-gate.test.ts`.
- **Folders and `.gitkeep`.** `tests/sync2/gitkeep-plan.test.ts`,
  `folder-journal.test.ts`, `folder-scan.test.ts`, `folder-sweep.test.ts`,
  `folder-watcher.test.ts`; on real GitHub, `gitkeep/GK1-folders-travel`.
- **On real GitHub** (`tests/integration/scenarios/sync2/`): `gitignore/` (the first
  sync adopting the repository's root file without a conflict, a scope per operation,
  renames across rules, a nested `.gitignore` set aside by the collection removed from
  GitHub by the first sync after a Reset), `secrets/S1-no-secret-leak`, and `settings-lifecycle/` — I2 and
  I3 (*Sync configs* off and on; I3 pins that widening looks forward), I5 (a device with
  the switch off ignores the settings folder on the pull side), I10 (the switch turned
  back on in the middle of a Commit), I11 (the repository wins only after a Commit while
  off). The live round (`pnpm test:live`) runs the scope ladder on a copy of a real
  vault.
- **Not pinned by any test**, known from reading the code and from probes run against
  the real code with a scratch test: deleting the root `.gitignore` sending the defaults (§2.8, read); a discarded
  proposal still removing the old files from GitHub (§2.10, read); a copy's newer
  version line making the device leave the file alone (§2.5, read).

### 2.15.4 Design decisions

Each entry names a decision and its reason.

**One function decides both directions.** A device that received what it would never
send would hold files it never looks at again; symmetry makes different scopes on
different devices safe.

**Secrets and per-device switches are engine rules; the text only repeats them.** A
`.gitignore` can be deleted, edited or pulled from another device. Rules that keep the
token home must not depend on it.

**Dot-paths are out unless named, and a name must point at one place.** A permission the
Commit cannot find turns into a deletion that spreads. "Permitted" and "findable" are
therefore one set.

**A `.gitignore` counts in four places only.** Predictable scope, cheap checks, and no
file obeyed here that is not sent to the others.

**Two blocks of different strength.** In a `.gitignore` position is strength. Rules the
person may tune sit at the top; rules whose loss breaks syncing sit at the bottom, where
nothing in the root file overrides them. One block could not express both.

**Blocks are found line by line, and their markers never change.** A changed marker would
leave the old block behind as text that could override the new one; a block found only by
its markers is lost when one marker is edited. Only the version line changes between
builds, on a line of its own, so a person's rule next to a block never collides with a
version bump in a merge.

**An older build leaves a newer build's file alone — except `.*` and `.*/`.** Two builds
that rewrote each other's blocks would make a commit on every sync. The two dot-hide
rules are the floor every build keeps; a version line counts only under the plugin's own
marker, so a pasted line cannot freeze a file.

**The version number identifies the blocks' text.** Devices with the same version must
produce the same bytes, or they rewrite each other's files on every pass. A build that
changes a block's text therefore ships with a new version number.

**The restore pass runs before every Commit and every drain, and reads every file each
time.** Rules must be in place before anything travels, whichever entry started the run.
The files are small, and a new build changes the blocks while the files on disk do not
move, so a shortcut on the files' times would miss exactly that case.

**Seeds make the first sync with an existing repository quiet.** A new device writes its
own `.gitignore` before its first drain; without a base, every new device would get a
conflict on it.

**Leaving the set drops the baseline, never sends a deletion.** Changing one rule must
not remove files everywhere.

**Old `.gitignore` files are collected once, into a proposal the person decides on.**
Ignoring them silently would publish what they kept private; obeying them would bring
back unpredictable scope. Renaming instead of deleting keeps every rule recoverable.

**The gate has no "sync anyway".** These rules decide what is synchronized at all; a run
made while they are in dispute could publish private files. That is why a disputed
`.gitignore`, unlike any other disputed file, holds every run.

**Every ordinary folder has an empty `.gitkeep`, owned by the Commit.** GitHub keeps no
empty folders; the file says "this folder exists", and keeping it empty means it never
conflicts. The Commit's scan never reports it, so a missing one is never a deletion.
