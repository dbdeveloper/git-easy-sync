// Originally authored by Silvano Cerza (https://silvanocerza.com).
// Modified by Claude Code under the attentive guidance of Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

import {
  PluginSettingTab,
  App,
  Setting,
  TextComponent,
  ToggleComponent,
  DropdownComponent,
  Platform,
  Notice,
  Modal,
  requestUrl,
} from "obsidian";
import GitHubSyncPlugin from "src/main";
import { formatSyncMessage } from "src/sync2/commit-message";
import { renderTokenHelpBox } from "src/sync2/views/token-help";
import { pluginsDataJsonToggleState } from "src/settings/toggle-rules";
import { autoMergeSizeKbFromInput, DEFAULT_AUTO_MERGE_KB } from "src/settings/auto-merge-size";
import {
  SETTINGS_SITUATIONS,
  autoFocusFor,
  editingFor,
  highlightFor,
  type DiffEditorSituation,
} from "src/settings/diff-editor-defaults";
import { cleanLogsDescription } from "src/settings/log-size";
import { deconflictDeviceLabel } from "src/sync2/conflict-siblings";
import { tokenExpiredMessage } from "src/token-expired-flag";
import { networkErrorCardText } from "src/status-bar-model";
import {
  probeGitHubConnection,
  type ProbeHttpGet,
} from "src/settings/connection-probe";
import manifest from "../../manifest.json";
import { runSettingsReset, type ResetChoice } from "src/settings/reset-choice";

// Sync2-only settings tab. Mirrors the shape of GitHubSyncSettings —
// every input here writes to one field and persists via saveSettings.
export default class GitHubSyncSettingsTab extends PluginSettingTab {
  plugin: GitHubSyncPlugin;

  constructor(app: App, plugin: GitHubSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  // Stage 7 drain-status subscription. Held across renders so the
  // [Stop drain] button + timer survive re-display() calls (e.g.,
  // when the user toggles a setting that re-renders the page).
  private drainStatusUnsubscribe: (() => void) | null = null;
  private drainStatusTickTimer: ReturnType<typeof setInterval> | null = null;
  // Refreshes the "Clean logs" size once a second while this page is
  // open (TODO.md п.36). Stopped in hide() and before every re-display.
  private logSizeTimer: ReturnType<typeof setInterval> | null = null;
  // §35 — repaint the "GitHub sync status" card on demand. The card's error line
  // is driven by the sticky token-expired marker (not only DrainStatus.lastError,
  // which is in-memory and null after a reload while the marker persists). The
  // marker changes on a Remote-Repository field edit / probe WITHOUT a
  // drain-status event, so those sites call this to update the card live.
  private drainStatusRefresh: (() => void) | null = null;

  // Token-help affordance near the connection probe. The box appears
  // proactively when any required credential field is empty (so a
  // newcomer is pointed at the token page + README before they even
  // click Test), and after a Test that returned 401/403. `slot` is
  // the container the box renders into; `authError` latches a
  // probe-time auth failure so the box stays up until the fields
  // change. Both reset on each display().
  private tokenHelpSlot: HTMLElement | null = null;
  private tokenHelpAuthError = false;

  hide(): void {
    // Inherited from PluginSettingTab; runs when the user leaves
    // the page. Clean up the subscription so we don't leak.
    this.drainStatusUnsubscribe?.();
    this.drainStatusUnsubscribe = null;
    this.plugin.networkErrorRepaint = null;
    // The connection fields' edit ends here: automatic sync may start again
    // (IntervalScheduler). Every way Settings close comes through hide().
    this.plugin.endConnectionSettingsEdit();
    if (this.drainStatusTickTimer !== null) {
      clearInterval(this.drainStatusTickTimer);
      this.drainStatusTickTimer = null;
    }
    this.stopLogSizeTimer();
    // The log follows the device label (see the field's "change" below);
    // leaving the page with the field still focused fires no "change".
    void this.plugin.logger?.setDeviceLabel(this.plugin.settings.deviceLabel ?? "Obsidian");
  }

  private stopLogSizeTimer(): void {
    if (this.logSizeTimer !== null) {
      clearInterval(this.logSizeTimer);
      this.logSizeTimer = null;
    }
  }

  display(): void {
    // Opening the page with the connection fields already changed counts as
    // editing them (owner, 2026-11-21): otherwise a tick could open the
    // "repository settings changed" window over this page before the first
    // keystroke.
    if (this.plugin.connectionChangedFromRecord()) this.plugin.noteConnectionSettingEdited();
    const { containerEl } = this;
    containerEl.empty();
    this.stopLogSizeTimer();

    // TODO §10 — at the very top: the plugin name + version (+ a small repo
    // link), so the user can see WHOSE settings these are and which version is
    // installed. Values come from manifest.json.
    const m = this.plugin.manifest;
    const titleEl = containerEl.createEl("div", {
      cls: "git-easy-sync-settings-title",
    });
    titleEl.createSpan({ text: `${m.name} ${m.version}` });
    if (m.authorUrl) {
      titleEl.appendText(" ");
      const link = titleEl.createEl("a", {
        text: "(repo)",
        href: m.authorUrl,
        cls: "git-easy-sync-settings-repo",
      });
      link.setAttr("target", "_blank");
      link.setAttr("rel", "noopener");
    }

    // Visibility for unresolved conflicts lives in three places:
    // status bar, pre-sync modal, ribbon badge. The settings tab
    // does NOT carry a conflict list — users with a conflict click
    // the status bar or ribbon to open the sibling, not the
    // settings tab.

    // ── Drain status (Stage 7) ───────────────────────────────────────
    // Shown at the top of the page so it's instantly visible. While
    // a drain is running: live timer + current path + [Stop drain].
    // When idle: passive "Last sync: …" + last error if any.
    this.renderDrainStatusSection(containerEl);

    // ── Remote repository ────────────────────────────────────────────
    new Setting(containerEl).setName("Remote Repository").setHeading();

    let tokenInput: TextComponent;
    new Setting(containerEl)
      .setName("GitHub token")
      .setDesc(
        "A personal access token or fine-grained token with read+write access to your repository.",
      )
      .addButton((button) =>
        button.setIcon("eye-off").onClick(() => {
          if (tokenInput.inputEl.type === "password") {
            tokenInput.inputEl.type = "text";
            button.setIcon("eye");
          } else {
            tokenInput.inputEl.type = "password";
            button.setIcon("eye-off");
          }
        }),
      )
      .addText((text) => {
        text
          .setPlaceholder("Token")
          .setValue(this.plugin.settings.githubToken)
          .onChange(async (value) => {
            // Android paste reliably appends trailing whitespace; trim
            // here so a paste-then-leave-field sequence doesn't save a
            // token that 401s against GitHub for "no apparent reason".
            this.plugin.settings.githubToken = value.trim();
            this.plugin.noteConnectionSettingEdited();
            await this.plugin.saveSettings();
            // §35: editing a Remote-Repository field is the ONLY thing that
            // clears the sticky token-expired latch — the user is reconfiguring
            // credentials, so we're ready to re-check GitHub again.
            this.plugin.tokenExpiredFlag?.clear();
            this.drainStatusRefresh?.(); // §35: repaint the sync-status card live
            this.refreshTokenHelp();
          });
        text.inputEl.type = "password";
        // Select the whole (old) token whenever the field gains focus, so a click +
        // Ctrl/Cmd+V (or right-click → Paste) replaces it in one go — the common token-
        // renewal flow. Deferred past the focusing click's OWN caret placement (which
        // fires after `focus` and would otherwise collapse the selection to the click
        // point). A second click while ALREADY focused doesn't re-fire `focus`, so the
        // user can still position a caret to hand-edit. Works regardless of the eye
        // toggle (select() applies to a password field too).
        text.inputEl.addEventListener("focus", () => {
          requestAnimationFrame(() => text.inputEl.select());
        });
        tokenInput = text;
      });

    new Setting(containerEl)
      .setName("Owner")
      .setDesc("Owner of the repository to sync")
      .addText((text) =>
        text
          .setPlaceholder("Owner")
          .setValue(this.plugin.settings.githubOwner)
          .onChange(async (value) => {
            this.plugin.settings.githubOwner = value.trim();
            this.plugin.noteConnectionSettingEdited();
            await this.plugin.saveSettings();
            this.plugin.tokenExpiredFlag?.clear(); // §35 — see token onChange
            this.drainStatusRefresh?.();
            this.refreshTokenHelp();
          }),
      );

    new Setting(containerEl)
      .setName("Repository")
      .setDesc("Name of the repository to sync")
      .addText((text) =>
        text
          .setPlaceholder("Repository")
          .setValue(this.plugin.settings.githubRepo)
          .onChange(async (value) => {
            this.plugin.settings.githubRepo = value.trim();
            this.plugin.noteConnectionSettingEdited();
            await this.plugin.saveSettings();
            this.plugin.tokenExpiredFlag?.clear(); // §35 — see token onChange
            this.drainStatusRefresh?.();
            this.refreshTokenHelp();
          }),
      );

    new Setting(containerEl)
      .setName("Repository branch")
      .setDesc("Branch to sync")
      .addText((text) =>
        text
          .setPlaceholder("Branch name")
          .setValue(this.plugin.settings.githubBranch)
          .onChange(async (value) => {
            this.plugin.settings.githubBranch = value.trim();
            this.plugin.noteConnectionSettingEdited();
            await this.plugin.saveSettings();
            this.refreshTokenHelp();
          }),
      );

    // ── Connection probe ─────────────────────────────────────────────
    // Lightweight standalone check: GET /repos/{owner}/{repo}, then if
    // that passes and a branch is set, GET /repos/.../branches/{branch}.
    // Deliberately uses requestUrl directly instead of going through
    // GithubClient so the probe doesn't touch Sync2Manager state
    // (snapshot, push-queue, conflict-store) — a misconfigured click
    // should never mutate anything.
    const probeResultEl = containerEl.createDiv({
      attr: {
        style:
          "margin: 0 0 1.5em 0; padding: 0.5em 0.75em; border-radius: 4px; " +
          "font-family: var(--font-monospace); font-size: 0.85em; " +
          "white-space: pre-wrap; display: none;",
      },
    });
    const setProbeResult = (kind: "ok" | "err" | "info", text: string) => {
      probeResultEl.style.display = "block";
      probeResultEl.style.background =
        kind === "ok"
          ? "var(--background-modifier-success)"
          : kind === "err"
            ? "var(--background-modifier-error)"
            : "var(--background-secondary)";
      probeResultEl.style.color =
        kind === "ok"
          ? "var(--text-on-accent)"
          : kind === "err"
            ? "var(--text-on-accent)"
            : "var(--text-normal)";
      probeResultEl.setText(text);
    };
    new Setting(containerEl)
      .setName("Test connection")
      .setDesc(
        "One-shot lightweight probe against GitHub. Verifies token, " +
          "owner/repo accessibility, and branch existence. Reads only — " +
          "never writes or mutates plugin state.",
      )
      .addButton((button) =>
        button
          .setButtonText("Test")
          .setCta()
          .onClick(async () => {
            const { githubToken, githubOwner, githubRepo, githubBranch } =
              this.plugin.settings;
            // Reset the LOCAL token-help-box flag for a fresh probe (the
            // branches below re-set it on a 401/403). §35: the Test probe is the
            // ONE live re-check independent of the token-expired marker — it
            // always runs, SETS the marker on 401/403, and CLEARS it on success.
            this.tokenHelpAuthError = false;
            if (!githubToken || !githubOwner || !githubRepo) {
              setProbeResult(
                "err",
                "✗ Fill in token, owner, and repo first.",
              );
              this.refreshTokenHelp();
              return;
            }
            setProbeResult("info", "Probing…");
            button.setDisabled(true);
            try {
              // Transport adapter — normalises requestUrl into the shape
              // probeGitHubConnection expects (the SAME shape the
              // integration test's fetch adapter produces, so an
              // extracted-probe test can't pass while production
              // misreads a response). `json` is defensively guarded: the
              // Obsidian getter throws on a non-JSON body.
              const httpGet: ProbeHttpGet = async (url, headers) => {
                const res = await requestUrl({ url, method: "GET", headers, throw: false });
                let json: unknown;
                try {
                  json = res.json;
                } catch {
                  json = undefined;
                }
                return {
                  status: res.status,
                  json,
                  text: res.text ?? "",
                  headers: (res.headers ?? {}) as Record<string, string>,
                };
              };
              const outcome = await probeGitHubConnection({
                owner: githubOwner,
                repo: githubRepo,
                branch: githubBranch,
                token: githubToken,
                httpGet,
              });
              setProbeResult(outcome.level, outcome.message);
              // §35 auth semantics — preserved exactly: 401→invalid /
              // 403→scope SET the latch (+ token-help), a successful probe
              // CLEARS it; drainStatusRefresh fires on those paths only
              // (not on non-auth errors), matching the pre-extraction code.
              if (outcome.authKind) {
                this.tokenHelpAuthError = true;
                this.plugin.tokenExpiredFlag?.set(outcome.authKind);
                this.drainStatusRefresh?.();
              } else if (outcome.level === "ok") {
                this.plugin.tokenExpiredFlag?.clear();
                this.drainStatusRefresh?.();
              }
            } catch (err) {
              setProbeResult(
                "err",
                "✗ Network error: " +
                  String((err as Error)?.message ?? err).slice(0, 200),
              );
            } finally {
              button.setDisabled(false);
              // Re-evaluate the token-help box after every probe
              // outcome: shown if 401/403 latched the auth flag above
              // OR any credential field is still empty; hidden when
              // everything checks out.
              this.refreshTokenHelp();
            }
          }),
      );
    // Mount the result div right after the Setting row.
    containerEl.appendChild(probeResultEl);

    // Token-help slot — sits directly UNDER the probe result so any
    // auth box appears beneath the red text. Reset the auth latch on
    // each display(); refreshTokenHelp() (called below + from the
    // credential-field onChanges + from Test) decides whether the box
    // is shown. On first launch all fields are empty, so the box is
    // visible the moment the user opens Settings — the two key links
    // (GitHub token page + README) are right there.
    this.tokenHelpSlot = containerEl.createDiv();
    this.tokenHelpAuthError = false;
    this.refreshTokenHelp();

    // ── Device identity ─────────────────────────────────────────────
    new Setting(containerEl).setName("Sync").setHeading();

    // No commit-message template input. Hardcoded formats live in
    // src/sync2/commit-message.ts; the device label is the only
    // user-tunable component, appearing as the trailing " (label)"
    // suffix on every sync2 commit. The live preview below shows
    // the user what that looks like.
    const previews: Array<() => void> = [];
    const renderDeviceLabelPreview = (): string =>
      // Illustrative — current time stands in for a batch's createdAt.
      formatSyncMessage(this.plugin.settings.deviceLabel ?? "Obsidian", Date.now());

    const deviceLabelSetting = new Setting(containerEl)
      .setName("Device label")
      .setDesc(
        "Label for this machine. Baked into commit messages as a trailing " +
          '" (label)" suffix, into conflict-resolution sibling-file names and ' +
          "into the log file name. Give each device its own label. ",
      )
      .addText((text) => {
        // The log file is renamed when the edit is DONE (Enter, or the
        // field loses focus), not on every keystroke: a half-typed label
        // could name an existing file, and the logger would then continue
        // in it and carry it along (owner's rule for an existing name).
        text.inputEl.addEventListener("change", () => {
          void this.plugin.logger.setDeviceLabel(this.plugin.settings.deviceLabel ?? "Obsidian");
        });
        return text
          .setPlaceholder("Obsidian")
          .setValue(this.plugin.settings.deviceLabel ?? "Obsidian")
          .onChange(async (value) => {
            // deconflictDeviceLabel keeps the §8.1 migration's reserved
            // label out of reach — see conflict-siblings.ts for why a
            // real device wearing it would jam the pre-sync gate.
            this.plugin.settings.deviceLabel = deconflictDeviceLabel(
              value.trim() || "Obsidian",
            );
            await this.plugin.saveSettings();
            for (const refresh of previews) refresh();
          });
      });
    const deviceLabelPreview = makePreviewElement(deviceLabelSetting.infoEl);
    const updateDeviceLabelPreview = (): void => {
      deviceLabelPreview.setText(`Sync commit example: "${renderDeviceLabelPreview()}"`);
    };
    updateDeviceLabelPreview();
    previews.push(updateDeviceLabelPreview);

    // Optional git author identity (SYNC2.md §4.4). When BOTH are
    // filled, commits carry this name/email + the local commit time
    // as git's author/committer, so the GitHub commit date reflects
    // when you committed rather than when it pushed.
    //
    // ⚠️ NOT optional any more, and the labels dropped "(optional)" to
    // match. "Empty = GitHub uses the token's user + push time" was true
    // and was a data-loss hazard: the API refuses a date without a
    // name+email, so an empty pair meant no date at all, and the
    // `.obsidian/` mtime tiebreak then compared push-time against
    // edit-time. Field bug 2026-09-28 — an older build, stuck behind an
    // expired token, overwrote a freshly built one. The values are learned
    // from the account on first sync and fall back to a derived no-reply
    // address; see sync2/git-identity.ts.
    new Setting(containerEl)
      .setName("Git author name")
      .setDesc(
        "Like `git config user.name`. Filled in automatically from your " +
          "GitHub account on the first sync; change it here if you would " +
          "rather use something else. Falls back to the `Owner` above.",
      )
      .addText((text) =>
        text
          .setPlaceholder("Defaults to Owner")
          .setValue(this.plugin.settings.gitAuthorName ?? "")
          .onChange(async (value) => {
            this.plugin.settings.gitAuthorName = value.trim();
            await this.plugin.saveSettings();
          }),
      );
    new Setting(containerEl)
      .setName("Git author email")
      .setDesc(
        "Like `git config user.email`. Filled in automatically from your " +
          "GitHub account on the first sync. Use a VERIFIED email on that " +
          "account for commits to be attributed to you — otherwise they " +
          "still commit, just without contribution-graph credit, same as " +
          "plain git. If nothing can be read, a @users.noreply.github.com " +
          "address derived from the Owner is used: these two fields are " +
          "never left blank, because the commit DATE travels with them, " +
          "and without a date GitHub stamps the push time instead of when " +
          "you actually edited.",
      )
      .addText((text) =>
        text
          .setPlaceholder("you@example.com")
          .setValue(this.plugin.settings.gitAuthorEmail ?? "")
          .onChange(async (value) => {
            this.plugin.settings.gitAuthorEmail = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    // ── Sync strategy ───────────────────────────────────────────────
    const syncStrategies = {
      manual: "Manually",
      interval: "On Interval",
    };
    const uploadStrategySetting = new Setting(containerEl)
      .setName("Sync strategy")
      .setDesc("How to sync files with the remote repository");

    let syncInterval = "5";
    if (this.plugin.settings.syncInterval) {
      syncInterval = this.plugin.settings.syncInterval.toString();
    }
    const intervalSettings = new Setting(containerEl)
      .setName("Sync interval")
      .setDesc("Interval in minutes between automatic syncs (default 5)")
      .addText((text) =>
        text
          .setPlaceholder("Interval in minutes")
          .setValue(syncInterval)
          .onChange(async (value) => {
            this.plugin.settings.syncInterval = parseInt(value) || 5;
            await this.plugin.saveSettings();
            this.plugin.restartSyncInterval();
          }),
      );
    // "Sync interval" only makes sense for the interval strategy — HIDE it (not just
    // grey it out) under "Manually", and reveal it when "On Interval" is chosen (or was
    // already set). Toggled here on initial render + in the strategy dropdown's onChange.
    const setIntervalVisible = (show: boolean) => {
      intervalSettings.settingEl.style.display = show ? "" : "none";
    };
    setIntervalVisible(this.plugin.settings.syncStrategy === "interval");

    uploadStrategySetting.addDropdown((dropdown) =>
      dropdown
        .addOptions(syncStrategies)
        .setValue(this.plugin.settings.syncStrategy)
        .onChange(async (value: keyof typeof syncStrategies) => {
          setIntervalVisible(value === "interval");
          this.plugin.settings.syncStrategy = value;
          await this.plugin.saveSettings();
          if (value === "interval") {
            this.plugin.startSyncInterval();
          } else {
            this.plugin.stopSyncInterval();
          }
        }),
    );

    new Setting(containerEl)
      .setName("Sync on startup")
      .setDesc("Trigger a sync as soon as Obsidian finishes loading.")
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.syncOnStartup)
          .onChange(async (value) => {
            this.plugin.settings.syncOnStartup = value;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Sync starts with commit")
      .setDesc(
        "Master toggle. When ON, every Sync action " +
          "(manual click, interval, startup) first commits your " +
          "local changes, then uploads them to GitHub. When OFF, " +
          "do only pull from repo and push already staged commits; committing " +
          "becomes a separate action via the [Commit] ribbon button.",
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.syncStartsWithCommit ?? true)
          .onChange(async (value) => {
            this.plugin.settings.syncStartsWithCommit = value;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Auto-canonicalize text files")
      .setDesc(
        "When ON, the plugin rewrites your vault's text files locally to " +
          "LF line endings, strips UTF-8 BOM, and ensures a trailing " +
          "newline — both on pull (after fetching from GitHub) and on " +
          "commit (before snapshotting your edits into the queue). " +
          "Applies ONLY to files you edit; Obsidian's own config under " +
          `${this.app.vault.configDir}/ is left byte-exact. ` +
          "Turn OFF to preserve byte-exact text round-trips (e.g., for " +
          "a Windows-shared repo that expects CRLF, or files whose " +
          "exact trailing-newline matters).",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoCanonicalizeTextFiles ?? false)
          .onChange(async (value) => {
            this.plugin.settings.autoCanonicalizeTextFiles = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Consolidate commits into one (if possible)")
      .setDesc(
        "Fold consecutive commits into a single batch when no " +
          "upload has happened in between. Covers two cases: " +
          "(1) Offline accumulate — when an upload is pending and " +
          "new Sync clicks arrive, they merge into the stuck batch " +
          "so eventual replay is one commit; (2) Split-mode " +
          "[Commit] taps — clicking [Commit] several times in a " +
          "row without an intervening [Sync] collapses into one batch.",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.consolidateCommits ?? false)
          .onChange(async (value) => {
            this.plugin.settings.consolidateCommits = value;
            await this.plugin.saveSettings();
          }),
      );

    // Captured when the subordinate toggle below is built, so the parent
    // can drive it. Assignment happens in the same synchronous render
    // pass, well before any onChange can fire.
    let dataJsonToggle: ToggleComponent | null = null;
    // ⚠️ VERIFIED against obsidian.asar (app.js), 2026-09-26 — do not
    // "simplify" this away:
    //
    //   setValue = function(e){ return this.on!==e && (this.on=e,
    //     this.toggleEl.toggleClass("is-enabled",e),
    //     changeCallback.call(this,e)), this }
    //
    // setValue FIRES onChange whenever the value actually changes. So
    // the parent driving the child below would re-enter the child's
    // handler, un-awaited — a second saveSettings and a second
    // enforce() running CONCURRENTLY with the parent's. Two overlapping
    // enforce() passes write the same gitignores through remove+rename,
    // which is the Capacitor rename race (mobile rules) inside the very
    // feature this adds. The flag is only ever held across a synchronous
    // setValue call, so it cannot leak past a suspension point.
    //
    // Unpinned by tests on purpose: mock-obsidian's addToggle never
    // invokes its callback, so a stub could only prove the stub.
    let drivingDataJsonToggle = false;

    new Setting(containerEl)
      .setName(`Sync configs (${this.app.vault.configDir}/ folder)`)
      .setDesc(
        "Sync everything under your vault's config folder (Obsidian settings, " +
          "installed plugins, snippets). This setting is per-device and never " +
          "propagates: one machine can sync configs while another doesn't. " +
          "When OFF, only the two invariant gitignores under the config folder " +
          "still sync (they carry shared rules every device must agree on, " +
          "including the toggle below). The data.json for THIS plugin is " +
          "ALWAYS blocked regardless.",
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.syncConfigDir ?? true)
          .onChange(async (value) => {
            this.plugin.settings.syncConfigDir = value;
            // Drive the subordinate toggle (see toggle-rules.ts): OFF
            // forces data.json off, ON only makes it reachable again.
            const sub = pluginsDataJsonToggleState(
              value,
              this.plugin.settings.pushPluginsDataJson ?? false,
            );
            this.plugin.settings.pushPluginsDataJson = sub.value;
            drivingDataJsonToggle = true;
            try {
              dataJsonToggle?.setValue(sub.value);
            } finally {
              drivingDataJsonToggle = false;
            }
            dataJsonToggle?.setDisabled(sub.disabled);
            await this.plugin.saveSettings();
            // Both values just moved, so the two gitignores under the
            // config folder are now stale. Materialise immediately, for
            // the same reason the data.json toggle does it: `git status`
            // should agree with the checkboxes without waiting for a sync.
            try {
              await this.plugin.invariants?.enforce();
            } catch (err) {
              this.plugin.logger.error("Settings: could not update gitignore", `${err}`);
              new Notice(`Could not update gitignore: ${err}`);
            }
          });
      });

    new Setting(containerEl)
      .setName("Sync plugins data.json")
      .setDesc(
        "ENABLE WITH CAUTION! Plugin data.json files may contain " +
        "sensitive data (API tokens, credentials, license keys) that you " +
        "usually don't want to make public. " +
        "This is a PER-DEVICE setting, like \"Sync config directory\": " +
        "turn it on here and other devices are unaffected. " +
        "A plugin can still overrule it from its own .gitignore, in " +
        "either direction. " +
        "The data.json file for THIS plugin is ALWAYS blocked from syncing (it contains " +
        "a GitHub token); this toggle never affects that. " +
        "Requires \"Sync configs\" above: turning that OFF switches this off too " +
        "and greys it out, and turning it back ON does not re-enable this by itself.",
      )
      .addToggle((toggle) => {
        // Per-device now (DOT-FILES §3.1.4), so the value is read
        // straight from settings — synchronously, which also removes
        // the old cache this used to need. (Calling setValue from an
        // async resolution triggers an infinite re-entry inside
        // Obsidian's settings pipeline that freezes the renderer; a
        // plain field read cannot.)
        dataJsonToggle = toggle;
        const initial = pluginsDataJsonToggleState(
          this.plugin.settings.syncConfigDir ?? true,
          this.plugin.settings.pushPluginsDataJson ?? false,
        );
        toggle.setValue(initial.value);
        toggle.setDisabled(initial.disabled);
        toggle.onChange(async (value) => {
          // Re-entered by the parent's setValue (see above). The parent
          // persists and enforces for both; doing it again here would
          // race it.
          if (drivingDataJsonToggle) return;
          this.plugin.settings.pushPluginsDataJson = value;
          await this.plugin.saveSettings();
          // Materialise it into <configDir>/plugins/.gitignore right
          // away, so `git status` agrees with the checkbox without
          // waiting for the next sync.
          try {
            await this.plugin.invariants?.enforce();
          } catch (err) {
            this.plugin.logger.error("Settings: could not update gitignore", `${err}`);
            new Notice(`Could not update gitignore: ${err}`);
          }
        });
      });

    // ── Interface ───────────────────────────────────────────────────
    new Setting(containerEl).setName("Interface").setHeading();

    new Setting(containerEl)
      .setName("Show status bar item")
      .setDesc(
        "Show the 'GitHub' status-bar item — it displays the pending-commit " +
          "count (↑ N) and the open-conflict count (N ⁇), and clicking it opens " +
          "a menu (Sync / Commit / Open diff-panel / Settings).",
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.showStatusBarItem)
          .onChange(async (value) => {
            this.plugin.settings.showStatusBarItem = value;
            await this.plugin.saveSettings();
            if (value) this.plugin.showStatusBarItem();
            else this.plugin.hideStatusBarItem();
          });
      });

    new Setting(containerEl)
      .setName("Show sync ribbon button")
      .setDesc(
        "Display the [Sync with GitHub] ribbon button (action depends on the " +
          "`Sync starts with commit` master toggle above). The icon's " +
          "badge shows the count of unsent commits in the commit queue.",
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.showSyncRibbonButton)
          .onChange(async (value) => {
            this.plugin.settings.showSyncRibbonButton = value;
            await this.plugin.saveSettings();
            if (value) this.plugin.showSyncRibbonIcon();
            else this.plugin.hideSyncRibbonIcon();
          });
      });

    new Setting(containerEl)
      .setName("Show Diff-Panel ribbon button")
      .setDesc(
        "Display a separate [Diff-Panel] ribbon button (distinct from Sync). " +
          "It opens the conflict / deleted / compare views and carries a badge " +
          "with the number of unresolved conflicts.",
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.showDiffRibbonButton ?? true)
          .onChange(async (value) => {
            this.plugin.settings.showDiffRibbonButton = value;
            await this.plugin.saveSettings();
            if (value) this.plugin.showDiffRibbonIcon();
            else this.plugin.hideDiffRibbonIcon();
          });
      });

    new Setting(containerEl)
      .setName("Show commit ribbon button")
      .setDesc(
        "Independent of the master toggle. When ON, shows a " +
          "separate [Commit] ribbon button that enqueues changed files " +
          "to the local commit queue without touching the network. " +
          "Most useful in split mode (`Sync starts with commit` " +
          "OFF) where it's the only way to add commits.",
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.showCommitRibbonButton ?? false)
          .onChange(async (value) => {
            this.plugin.settings.showCommitRibbonButton = value;
            await this.plugin.saveSettings();
            if (value) this.plugin.showCommitRibbonIcon();
            else this.plugin.hideCommitRibbonIcon();
          });
      });

    new Setting(containerEl)
      .setName("Spin the sync icon while syncing")
      .setDesc(
        "Rotate the sync ribbon icon while a sync is in progress. It's a clear, " +
          "at-a-glance cue, but purely cosmetic. Turn OFF to stop the rotation " +
          "(the icon still tints to the accent colour while syncing) — handy to " +
          "reduce motion or save a little battery.",
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.spinSyncIcon ?? true)
          .onChange(async (value) => {
            this.plugin.settings.spinSyncIcon = value;
            await this.plugin.saveSettings();
            this.plugin.applySyncIconSpin();
          });
      });

      // ── Diff Editor ─────────────────────────────────────────────────
      new Setting(containerEl).setName("Diff Editor").setHeading();

      // Editor mode, Auto-focus and Diff highlight mode (in the editor toolbar's order) each
      // hold one value per situation the editor is opened in (owner, 2026-10-31): ONE block per setting, one description,
      // and a row of columns — label above, control below; a column that does not fit wraps
      // to the next line. A situation with no stored value shows its default
      // (diff-editor-defaults.ts: per situation, per platform). Deleted has no column: its
      // values are fixed (owner, 2026-10-31).
      const situationLabels: Record<DiffEditorSituation, string> = {
          conflict: "Conflicts",
          history: "History",
          deleted: "Deleted",
          other: "Other",
      };
      const situationRow = (
          name: string,
          desc: string,
          control: (col: HTMLElement, situation: DiffEditorSituation) => void,
      ): void => {
          const block = new Setting(containerEl).setName(name).setDesc(desc);
          const row = block.infoEl.createDiv({ cls: "ges-situation-row" });
          for (const situation of SETTINGS_SITUATIONS) {
              const col = row.createDiv({ cls: "ges-situation-col" });
              col.createDiv({ cls: "ges-situation-label", text: situationLabels[situation] });
              control(col, situation);
          }
      };
      const settings = this.plugin.settings;

      situationRow(
          "Editor mode (enable editing)",
          "Open the diff editor with editing enabled: type and edit freely as well as " +
          "resolve with the on-screen buttons. When off the editor is read-only — resolve " +
          "with the buttons only; typing is disabled and the phone keyboard stays down " +
          "(selection, copy and undo/redo still work). Each document can switch it with " +
          "'Edit' in its toolbar.",
          (col, situation) => {
              new ToggleComponent(col)
                  .setValue(editingFor(settings, situation, Platform.isMobile))
                  .onChange(async (value) => {
                      settings.diffEditorEditing = { ...(settings.diffEditorEditing ?? {}), [situation]: value };
                      await this.plugin.saveSettings();
                  });
          },
      );

      situationRow(
          "Auto-focus",
          "On opening, and after each resolve, scroll the diff editor to the first " +
          "remaining difference (cursor at its start). Each document can switch it " +
          "in its toolbar.",
          (col, situation) => {
              new ToggleComponent(col)
                  .setValue(autoFocusFor(settings, situation))
                  .onChange(async (value) => {
                      settings.diffEditorAutoFocus = { ...(settings.diffEditorAutoFocus ?? {}), [situation]: value };
                      await this.plugin.saveSettings();
                  });
          },
      );

      situationRow(
          "Diff highlight mode",
          "How the changed parts inside a line are highlighted: 'Char' marks only " +
          "the differing characters, 'Word' marks whole changed words. Large blocks " +
          "always use words.",
          (col, situation) => {
              new DropdownComponent(col)
                  .addOption("characters", "Char") // the same words as the editor's toolbar
                  .addOption("words", "Word")
                  .setValue(highlightFor(settings, situation))
                  .onChange(async (value) => {
                      settings.diffEditorHighlight = {
                          ...(settings.diffEditorHighlight ?? {}),
                          [situation]: value === "characters" ? "characters" : "words",
                      };
                      await this.plugin.saveSettings();
                  });
          },
      );

      // ── Conflict resolution ────────────────────────────────────────
      // Its own group, replacing "Performance" (owner, 2026-10-11): since
      // 0 means "every conflict is mine", this field decides which
      // conflicts the plugin resolves by itself — not how fast it runs,
      // and not how the diff editor looks.
      new Setting(containerEl).setName("Conflict resolution").setHeading();

      new Setting(containerEl)
          .setName("Max size of auto-merged files (KB)")
          .setDesc(
              "When the same file changed on both sides, the plugin merges the two " +
              "versions by itself. It tries only up to this size; a bigger file " +
              "changed on both sides becomes a conflict for you to resolve. Merging " +
              "runs in the background and is given up after a minute — the file then " +
              "becomes a conflict instead of a stuck sync. If Sync still spends " +
              "longer on merges than you like, lower the number; 0 turns auto-merge " +
              "off and leaves every conflict to you. Default 2048 KB (2 MB).",
          )
          .addText((text) => {
              const current =
                  this.plugin.settings.maxAutoMergedFileSizeKb ?? DEFAULT_AUTO_MERGE_KB;
              text
                  .setPlaceholder("0")
                  .setValue(String(current))
                  .onChange(async (value) => {
                      // An emptied field or a negative number is stored as 0;
                      // the next open shows it (auto-merge-size.ts).
                      this.plugin.settings.maxAutoMergedFileSizeKb =
                          autoMergeSizeKbFromInput(value ?? "");
                      await this.plugin.saveSettings();
                  });
          });

    // ── .gitignore ──────────────────────────────────────────────────
    // Its own section (owner, 2026-09-27). The text says ONE thing on
    // purpose: this plugin reads the vault's ROOT .gitignore. The managed
    // files under the config folder are not mentioned — Obsidian hides that
    // folder from the user anyway, so naming them here would explain
    // something the user cannot see. They belong in the docs.
    new Setting(containerEl).setName(".gitignore").setHeading();

    new Setting(containerEl)
      .setName("Rules live in ONE file")
      .setDesc(
        "This plugin reads the .gitignore in your vault's ROOT and no other. " +
          "Plain git reads a .gitignore in every folder, so rules written " +
          "deeper in the tree would apply for git and be ignored here — " +
          "which is why they get collected into the root file instead. " +
          "Dot-files are invisible inside Obsidian, so the button below " +
          "opens the root .gitignore for editing.",
      );

    new Setting(containerEl)
      .setName("Check all .gitignore files")
      .setDesc(
        "Look through the whole vault for .gitignore files outside the root, " +
          "translate their rules into root-anchored form, and offer them as " +
          "a change to the root .gitignore for you to review. The originals " +
          "are renamed to .bak — nothing is deleted. Runs once by itself " +
          "after install. After that only the root .gitignore counts: a " +
          ".gitignore added to a folder later, or one in a folder you stop " +
          "excluding, does nothing and is not noticed until you press this.",
      )
      .addButton((button) =>
        button.setButtonText("Check now").onClick(async () => {
          button.setDisabled(true);
          try {
            await this.plugin.runGitignoreCheck();
          } finally {
            button.setDisabled(false);
          }
        }),
      );

    new Setting(containerEl)
      .setName("Edit the root .gitignore")
      .setDesc(
        "Obsidian hides files whose name starts with a dot, so this is the " +
          "way to reach it from inside the app.",
      )
      .addButton((button) =>
        button.setButtonText("History").onClick(async () => {
          await this.plugin.openRootGitignoreHistory();
        }),
      )
      .addButton((button) =>
        button.setButtonText("Open").onClick(async () => {
          await this.plugin.openRootGitignore();
        }),
      );

    // ── Logging ─────────────────────────────────────────────────────
    new Setting(containerEl).setName("Logging").setHeading();

    // Created below, shown or hidden IN PLACE by the toggle (see there).
    let cleanLogsSetting: Setting | null = null;
    let viewLogSetting: Setting | null = null;
    const refreshLogSize = async (): Promise<void> => {
      if (cleanLogsSetting === null || !this.plugin.settings.enableLogging) return;
      let size = 0;
      try {
        // A missing file (just enabled, or deleted by hand) reads as 0.
        size = (await this.app.vault.adapter.stat(this.plugin.logger.logPath))?.size ?? 0;
      } catch {
        // unreadable → 0; the next tick tries again
      }
      cleanLogsSetting.setDesc(cleanLogsDescription(size));
    };
    new Setting(containerEl)
      .setName("Enable logging")
      .setDesc(
        `Persist logs to <vault>/${this.plugin.logger.logPath} (the name carries the device label). ` +
        "Useful for bug reports. " +
        "Turning logging off deletes the file from the vault.",
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.enableLogging)
          .onChange(async (value) => {
            this.plugin.settings.enableLogging = value;
            if (value) await this.plugin.logger.enable();
            else await this.plugin.logger.disable();
            await this.plugin.saveSettings();
            // "Clean logs" follows the toggle IN PLACE. It used to call
            // this.display(), which empties and rebuilds the whole tab —
            // the page lost its scroll position and jumped (owner,
            // 2026-10-07: "the screen should not scroll when you change
            // a switch"). Same pattern as the configs → data.json pair.
            cleanLogsSetting?.settingEl.toggle(value);
            viewLogSetting?.settingEl.toggle(value);
            await refreshLogSize();
          });
      });

    // "Clean logs" is meaningful only while logging is on — once
    // it's off, the file is gone (logger.disable() removed it) and
    // there's nothing to clean. Hide the row entirely so the
    // settings panel doesn't carry dead UI.
    // LOG-VIEWER §2.16: the ONLY way to open the log viewer. Shown and
    // hidden in place with the toggle, like "Clean logs".
    // Owner's wording (2026-10-25): it opens OUR current log only — any
    // other *.log opens from the file explorer (the switch below).
    viewLogSetting = new Setting(containerEl)
      .setName("View plugin's log")
      .setDesc(
        `Open the plugin's current log (${this.plugin.logger.logPath}) in the log viewer.`,
      )
      .addButton((button) => {
        button.setButtonText("Open").onClick(() => {
          void this.plugin.openLogViewer();
        });
      });
    viewLogSetting.settingEl.toggle(this.plugin.settings.enableLogging);

    // Always created, hidden while logging is off — so the toggle above
    // can show it without rebuilding the page. Its description carries
    // the LIVE size of the log (TODO.md п.36, owner 2026-10-07): after
    // [Clean] the user sees 0 rather than taking our word for it. One
    // local stat a second, only while this page is open and logging is on.
    cleanLogsSetting = new Setting(containerEl)
      .setName("Clean logs")
      .setDesc(cleanLogsDescription(0))
      .addButton((button) => {
        button.setButtonText("Clean").onClick(async () => {
          await this.plugin.logger.clean();
          await refreshLogSize();
        });
      });
    cleanLogsSetting.settingEl.toggle(this.plugin.settings.enableLogging);
    void refreshLogSize();
    this.logSizeTimer = setInterval(() => void refreshLogSize(), 1000);

    // LOG-VIEWER §2.23 (owner, 2026-10-25): ALWAYS shown — one may keep
    // one's own log off and only read other devices' logs — and LAST in
    // the group, below the rows the logging switch shows and hides.
    new Setting(containerEl)
      .setName("Open any *.log file in the plugin log viewer")
      .setDesc(
        "Show every *.log file of the vault in Obsidian's file explorer, " +
          "and open it in the plugin's log viewer on click.",
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.openLogFilesInViewer)
          .onChange(async (value) => {
            const r = this.plugin.setLogFileExtension(value);
            if (r === "taken") {
              new MessageModal(
                this.app,
                "*.log files are already handled by another plugin.",
              ).open();
              toggle.setValue(false);
              return;
            }
            if (r === "restart") new Notice("Applies after restarting Obsidian", 6000);
            this.plugin.settings.openLogFilesInViewer = value;
            await this.plugin.saveSettings();
          });
      });

    // ── Danger zone ─────────────────────────────────────────────────
    new Setting(containerEl).setName("Danger zone").setHeading();

    new Setting(containerEl)
      .setName("Reset plugin")
      .setDesc(
        "Clear the plugin's data: all of it, the GitHub token and " +
          "repository settings included, or everything except Settings. " +
          "Local vault files are untouched. Use this when rotating a " +
          "leaked token, when troubleshooting, or when the plugin says " +
          "its data is damaged. Irreversible.",
      )
      .addButton((button) => {
        button
          .setButtonText("Reset")
          .setWarning()
          .onClick(() => {
            new ResetConfirmModal(this.app, async (choice: ResetChoice) => {
              try {
                new Notice(await runSettingsReset(this.plugin, choice), 10000);
                this.display();
              } catch (err) {
                this.plugin.logger.error("Reset failed", `${err}`);
                new Notice(`Reset failed: ${err}`, 10000);
              }
            }).open();
          });
      });
  }

  // Stage 7: live "Drain status" section. Subscribes to the
  // Sync2Manager's drainStateChanged events and re-paints the
  // timer + path + last error + [Stop drain] button. Survives
  // re-display() via the saved unsubscribe handle.
  // Show or hide the token-help box near the connection probe. Shown
  // when ANY required credential field is empty (proactive onboarding
  // — newcomers see the GitHub-token + README links the instant they
  // open Settings) OR when the last Test returned 401/403. Idempotent:
  // re-renders the box only when its visibility flips.
  private refreshTokenHelp(): void {
    const slot = this.tokenHelpSlot;
    if (!slot) return;
    const { githubToken, githubOwner, githubRepo, githubBranch } =
      this.plugin.settings;
    const anyEmpty =
      !githubToken || !githubOwner || !githubRepo || !githubBranch;
    const shouldShow = anyEmpty || this.tokenHelpAuthError;
    const isShown = slot.childElementCount > 0;
    if (shouldShow && !isShown) {
      renderTokenHelpBox(slot);
    } else if (!shouldShow && isShown) {
      slot.empty();
    }
  }

  private renderDrainStatusSection(parent: HTMLElement): void {
    // Tear down any previous subscription before we re-render.
    this.drainStatusUnsubscribe?.();
    this.drainStatusUnsubscribe = null;
    if (this.drainStatusTickTimer !== null) {
      clearInterval(this.drainStatusTickTimer);
      this.drainStatusTickTimer = null;
    }

    new Setting(parent).setName("GitHub sync status").setHeading();

    const card = parent.createDiv();
    card.style.padding = "0.75em 1em";
    card.style.margin = "0 0 1.5em 0";
    card.style.borderRadius = "4px";
    card.style.background = "var(--background-secondary)";
    card.style.fontFamily = "var(--font-monospace)";
    card.style.fontSize = "0.85em";
    card.style.whiteSpace = "pre-wrap";

    const statusLine = card.createDiv();
    const errorLine = card.createDiv();
    errorLine.style.marginTop = "0.5em";
    errorLine.style.color = "var(--text-error)";
    // Slot for the token-help box, shown under the error line when the
    // last drain error was a 401/403. Distinct from the probe's
    // token-help slot — this one tracks the live drain status.
    const drainTokenHelpSlot = card.createDiv();
    const stopBtnWrap = card.createDiv();
    stopBtnWrap.style.marginTop = "0.5em";
    const stopBtn = stopBtnWrap.createEl("button", { text: "Stop sync" });
    stopBtn.style.padding = "0.4em 0.9em";
    stopBtn.style.background = "var(--background-modifier-error)";
    stopBtn.style.color = "var(--text-on-accent)";
    stopBtn.style.border = "none";
    stopBtn.style.borderRadius = "4px";
    stopBtn.style.cursor = "pointer";
    stopBtn.addEventListener("click", () => {
      this.plugin.sync2Manager.cancelDrain();
      new Notice("Sync cancellation requested.", 4000);
    });

    const render = (status: ReturnType<
      typeof this.plugin.sync2Manager.getDrainStatus
    >): void => {
      if (status.state === "running") {
        const elapsed = status.startedAt
          ? Math.round((Date.now() - status.startedAt) / 1000)
          : 0;
        const pathLabel = status.currentPath ?? "(initialising)";
        const counter =
          status.totalFiles > 0
            ? `${status.currentFile} / ${status.totalFiles}`
            : "—";
        statusLine.setText(
          `🌀 Syncing with GitHub for ${elapsed}s\n` +
            `Currently: ${pathLabel}\n` +
            `File: ${counter}`,
        );
        stopBtn.style.display = "inline-block";
        if (this.drainStatusTickTimer === null) {
          this.drainStatusTickTimer = setInterval(() => render(
            this.plugin.sync2Manager.getDrainStatus(),
          ), 1000);
        }
      } else {
        statusLine.setText("⏸ Sync idle");
        stopBtn.style.display = "none";
        if (this.drainStatusTickTimer !== null) {
          clearInterval(this.drainStatusTickTimer);
          this.drainStatusTickTimer = null;
        }
      }
      // §35 — the token-expired marker is the AUTHORITATIVE source for the
      // "token expired" state and takes precedence over DrainStatus.lastError:
      // the marker is sticky and survives a plugin reload (where in-memory
      // lastError is null), and a gated Sync short-circuits WITHOUT recording a
      // drain error. So whenever the marker is latched we always show the red,
      // verbose token-expired line here, exactly as before the §35 gate landed.
      const tokenExpired =
        this.plugin.tokenExpiredFlag?.isExpiredCached() ?? false;
      if (tokenExpired) {
        // §35: the 401/403 class (persisted in the marker) picks the message,
        // so it reads the same at occurrence and after a plugin reload.
        const kind = this.plugin.tokenExpiredFlag?.getKind() ?? "invalid";
        errorLine.setText(`⚠ ${tokenExpiredMessage(kind)}`);
      } else if (status.lastError !== null && !status.lastError.isAuthError) {
        // §35: auth state is ENTIRELY marker-driven (above). A non-auth error
        // (network, 422, 404) is transient — show it directly. An AUTH lastError
        // with the marker already cleared means the user just started fixing the
        // token → suppress the stale 401/403 so the card doesn't contradict.
        const ago = Math.round(
          (Date.now() - status.lastError.whenMs) / 1000,
        );
        errorLine.setText(
          `⚠ Last error (${ago}s ago): ${status.lastError.message}`,
        );
      } else if (this.plugin.syncFailure !== null) {
        // The last sync could not reach GitHub, and nothing newer is in
        // memory — after a restart above all (owner, 2026-11-11/15).
        errorLine.setText(`⚠ ${networkErrorCardText(this.plugin.syncFailure)}`);
      } else {
        errorLine.setText("");
      }
      // Token-help box under the error line only while the marker is latched —
      // auth help follows the (marker-driven) auth state, not a stale lastError.
      const wantHelp = tokenExpired;
      const hasHelp = drainTokenHelpSlot.childElementCount > 0;
      if (wantHelp && !hasHelp) {
        renderTokenHelpBox(drainTokenHelpSlot);
      } else if (!wantHelp && hasHelp) {
        drainTokenHelpSlot.empty();
      }
    };

    // §35 — expose a marker-driven repaint for the field-edit / probe sites,
    // which change the latch without emitting a drain-status event.
    this.drainStatusRefresh = () =>
      render(this.plugin.sync2Manager.getDrainStatus());
    this.plugin.networkErrorRepaint = this.drainStatusRefresh;

    this.drainStatusUnsubscribe = this.plugin.sync2Manager.setDrainStatusListener(
      (s) => render(s),
    );
  }
}

// Two-step confirmation for the Reset button. Requires the user to
// type a fixed phrase before either reset becomes clickable — stops
// the user from one-clicking a destructive action by accident. Two
// ways (owner, 2026-11-23): [Reset all data] and [Reinit plugin using
// Settings] (reset-choice.ts).
class ResetConfirmModal extends Modal {
  private readonly onConfirm: (choice: ResetChoice) => Promise<void> | void;
  private readonly phrase = "RESET";

  constructor(app: App, onConfirm: (choice: ResetChoice) => Promise<void> | void) {
    super(app);
    this.onConfirm = onConfirm;
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    titleEl.setText("Reset plugin?");

    contentEl.createEl("p", {
      text:
        "Both ways erase the sync history, local commits not yet on " +
        "GitHub, pending conflicts, unsaved edits in open conflict " +
        "editors and the Deleted bin. Your notes are not touched; " +
        "conflict-copy files stay and are picked up as conflicts again. " +
        "This cannot be undone.",
    });
    contentEl.createEl("p", {
      text: "Reset all data: also erases the GitHub token and repository settings.",
    });
    contentEl.createEl("p", {
      text: "Reinit plugin using Settings: keeps Settings; the next sync rebuilds the data from GitHub.",
    });
    contentEl.createEl("p", {
      text: `Type ${this.phrase} below to confirm.`,
    });

    const inputEl = contentEl.createEl("input", {
      attr: {
        type: "text",
        placeholder: this.phrase,
      },
    });
    inputEl.style.width = "100%";
    inputEl.style.padding = "8px";
    inputEl.style.marginBottom = "12px";

    const buttonRow = contentEl.createDiv();
    buttonRow.style.display = "flex";
    buttonRow.style.gap = "8px";
    buttonRow.style.justifyContent = "flex-end";

    const cancelButton = buttonRow.createEl("button", { text: "Cancel" });
    cancelButton.addEventListener("click", () => this.close());

    const all = buttonRow.createEl("button", { text: "Reset all data", cls: "mod-warning" });
    const settings = buttonRow.createEl("button", { text: "Reinit plugin using Settings", cls: "mod-warning" });
    all.disabled = true;
    settings.disabled = true;
    inputEl.addEventListener("input", () => {
      for (const b of [all, settings]) b.disabled = inputEl.value.trim() !== this.phrase;
    });
    all.addEventListener("click", () => this.choose("all"));
    settings.addEventListener("click", () => this.choose("settings"));

    inputEl.focus();
  }

  private choose(choice: ResetChoice): void {
    this.close();
    void this.onConfirm(choice);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

// Build the live-preview element placed under each commit-message
// input, INSIDE the Setting row's info column so it inherits the
// row's background (themes that draw a rounded grey zone keep the
// preview inside it). Styled as a quiet caption — italic, dimmer
// text, small top margin to break from the description.
function makePreviewElement(parent: HTMLElement): HTMLElement {
  const el = parent.createDiv({ cls: "sync2-template-preview" });
  el.style.fontSize = "0.85em";
  el.style.color = "var(--text-muted)";
  el.style.fontStyle = "italic";
  el.style.marginTop = "10px";
  el.style.userSelect = "text"; // let users copy the rendered preview
  return el;
}

// A short message with [Close] — Settings → Logging when the "log"
// extension is taken by another plugin (owner, 2026-10-25).
class MessageModal extends Modal {
  constructor(
    app: App,
    private readonly text: string,
  ) {
    super(app);
  }

  onOpen(): void {
    this.contentEl.createEl("p", { text: this.text });
    new Setting(this.contentEl).addButton((b) =>
      b.setButtonText("Close").setCta().onClick(() => this.close()),
    );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
