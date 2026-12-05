import { describe, expect, it } from "vitest";
import { CONFLICT_BRANCH_PREFIX } from "../../src/sync2/conflict-branch";
import {
  branchesToDelete,
  driverEnv,
  expandHome,
  keepInCopy,
  liveSyncMode,
  OWN_KEPT,
  runStamp,
  scopeSettingsOnly,
  scratchBranchName,
  SHAPES,
  SUITE_VARS,
} from "../../scripts/live-test-plan";

describe("driverEnv", () => {
  const base = {
    GITHUB_TOKEN: "suite-token",
    GITHUB_BOOTSTRAP_TOKEN: "bootstrap-token",
    INT_TEST_OWNER: "o",
    INT_TEST_REPO: "r",
    INT_BOOTSTRAP_TEST_REPO: "b",
    OBSIDIAN_TEST_TOKEN: "live-token",
    OBSIDIAN_TEST_OWNER: "lo",
    OBSIDIAN_TEST_REPO: "lr",
    LIVE_VAULT_PATH: "/Users/someone/RealVault",
    LIVE_BRANCH: "main",
    LIVE_EXPECTED_CONFLICTS: "a.md",
    INT_SYNC_MODE: "split",
    PATH: "/bin",
  };
  const env = driverEnv(base, { vault: "/tmp/copy/V", branch: "live-x", shape: "gate", mode: "sync" });

  it("keeps every suite variable present and EMPTY, so .env.test cannot fill it back in", () => {
    for (const key of SUITE_VARS) {
      expect(Object.prototype.hasOwnProperty.call(env, key), key).toBe(true);
      expect(env[key], key).toBe("");
    }
  });

  it("aims the driver at the round's own copy and branch, whatever the caller's environment said", () => {
    expect(env.LIVE_VAULT_PATH).toBe("/tmp/copy/V");
    expect(env.LIVE_BRANCH).toBe("live-x");
    expect(env.LIVE_SHAPE).toBe("gate");
    expect(env.LIVE_DRIFT).toBe("1");
  });

  it("sets the sync mode the round runs in, whatever the caller's environment said", () => {
    expect(env.INT_SYNC_MODE).toBe("sync");
    expect(driverEnv({}, { vault: "/v", branch: "b", shape: "adoption", mode: "split" }).INT_SYNC_MODE).toBe("split");
  });

  it("passes the live repo's credentials and everything else through", () => {
    expect(env.OBSIDIAN_TEST_TOKEN).toBe("live-token");
    expect(env.OBSIDIAN_TEST_OWNER).toBe("lo");
    expect(env.OBSIDIAN_TEST_REPO).toBe("lr");
    expect(env.LIVE_EXPECTED_CONFLICTS).toBe("a.md");
    expect(env.PATH).toBe("/bin");
  });

  it("does not change the caller's environment", () => {
    expect(base.GITHUB_TOKEN).toBe("suite-token");
    expect(base.LIVE_VAULT_PATH).toBe("/Users/someone/RealVault");
    expect(base.INT_SYNC_MODE).toBe("split");
  });
});

describe("liveSyncMode", () => {
  it("is split only for INT_SYNC_MODE=split, as in the integration suite", () => {
    expect(liveSyncMode({ INT_SYNC_MODE: "split" })).toBe("split");
    expect(liveSyncMode({})).toBe("sync");
    expect(liveSyncMode({ INT_SYNC_MODE: "" })).toBe("sync");
    expect(liveSyncMode({ INT_SYNC_MODE: "Split" })).toBe("sync");
  });
});

describe("branchesToDelete", () => {
  const scratch = "live-20261205-013012";
  const oldConflict = `${CONFLICT_BRANCH_PREFIX}Phone-20261101000000-001`;
  const newConflict = `${CONFLICT_BRANCH_PREFIX}Macbook-20261205013100-413`;

  it("takes the scratch branch and the conflict branches made during the run", () => {
    const before = new Set(["main", oldConflict]);
    const now = ["main", oldConflict, scratch, newConflict];
    expect(branchesToDelete(before, now, scratch)).toEqual([newConflict, scratch].sort());
  });

  it("never takes a conflict branch that was there before the run — it may be another device's open conflict", () => {
    expect(branchesToDelete(new Set([oldConflict]), [oldConflict], scratch)).toEqual([]);
  });

  it("never takes a new branch that is neither the scratch branch nor a conflict branch", () => {
    expect(branchesToDelete(new Set(["main"]), ["main", "someone-elses-work", "live-other"], scratch)).toEqual([]);
  });
});

describe("keepInCopy", () => {
  const C = ".obsidian";
  const S = "git-easy-sync";
  const own = `${C}/plugins/${S}`;

  it("copies everything outside our plugin's folder", () => {
    for (const rel of ["", "Note.md", `${C}/app.json`, `${C}/plugins/cmdr/data.json`, `${C}/plugins/${S}-other/data.json`]) {
      expect(keepInCopy(rel, C, S), rel).toBe(true);
    }
  });

  it("keeps our folder itself and its four synced files", () => {
    expect(keepInCopy(own, C, S)).toBe(true);
    for (const f of OWN_KEPT) expect(keepInCopy(`${own}/${f}`, C, S), f).toBe(true);
  });

  it("leaves the settings (the token), their backups and the runtime folder behind", () => {
    for (const f of ["data.json", "data.json~", "manifest.json~", ".runtime", ".runtime/metadata-a.json"]) {
      expect(keepInCopy(`${own}/${f}`, C, S), f).toBe(false);
    }
  });
});

describe("scopeSettingsOnly", () => {
  it("keeps the two scope settings and nothing else", () => {
    expect(
      scopeSettingsOnly({ githubToken: "ghp_x", syncConfigDir: true, pushPluginsDataJson: false, deviceLabel: "Mac" }),
    ).toEqual({ syncConfigDir: true, pushPluginsDataJson: false });
  });

  it("drops a setting that is not a boolean, and answers nothing for what is not an object", () => {
    expect(scopeSettingsOnly({ syncConfigDir: "yes" })).toEqual({});
    expect(scopeSettingsOnly(null)).toEqual({});
    expect(scopeSettingsOnly([true])).toEqual({});
  });
});

describe("names", () => {
  it("stamps local time to the second", () => {
    expect(runStamp(new Date(2026, 11, 5, 1, 30, 12))).toBe("20261205-013012");
  });

  it("names the scratch branch after the mode and the stamp", () => {
    expect(scratchBranchName("sync", "20261205-013012")).toBe("live-sync-20261205-013012");
    expect(scratchBranchName("split", "20261205-013012")).toBe("live-split-20261205-013012");
  });

  it("runs adoption, then the gate, then the ladder", () => {
    expect(SHAPES).toEqual(["adoption", "gate", "scope-ladder"]);
  });
});

describe("expandHome", () => {
  it("expands a leading ~ and leaves other paths alone", () => {
    expect(expandHome("~/Vault", "/Users/u")).toBe("/Users/u/Vault");
    expect(expandHome("~", "/Users/u")).toBe("/Users/u");
    expect(expandHome("/abs/Vault", "/Users/u")).toBe("/abs/Vault");
    expect(expandHome("rel/~/x", "/Users/u")).toBe("rel/~/x");
  });
});
