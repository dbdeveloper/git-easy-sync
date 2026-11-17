import {
  describe,
  it,
  beforeAll,
  beforeEach,
  afterEach,
  expect,
} from "vitest";
import {
  createBranchFromHead,
  deleteBranchIfExists,
  ensureRepoNotBare,
  getDefaultBranchHead,
  getRemoteFileSha,
  installRequestFaultInjector,
  integrationEnabled,
  readRemoteFile,
  uniqueBranchName,
} from "../../../helpers";
import {
  createSync2Client,
  Sync2TestClient,
  sync2AllAndAssertNoErrors,
} from "../helpers";
import { NetworkError } from "../../../../../src/errors";
import { readNetworkErrorMark } from "../../../../../src/sync2/network-boundary";
import manifest from "../../../../../manifest.json";

// J4 — no network. Every GitHub request throws a plain transport error
// (what a dropped connection is) until the "network" comes back. The one
// end-to-end check of the whole path (owner, 2026-11-15/16): the client
// classifies it as a NetworkError and retries it (about half a minute),
// the drain ends with "network-error", the manager writes the
// .sync_network_error mark (red sync icon + Settings line), the batch on
// disk survives; when the network is back the next sync sends it and the
// mark is gone. (failOnNthMatch is NOT used here: it simulates a crash,
// which is never retried.)

describe.skipIf(!integrationEnabled())(
  "sync2 J4 — network drop",
  () => {
    let client: Sync2TestClient | undefined;
    let branch: string;

    beforeAll(async () => {
      await ensureRepoNotBare();
    });

    beforeEach(async () => {
      branch = uniqueBranchName("sync2-j4-netdrop");
      const head = await getDefaultBranchHead();
      if (!head) throw new Error("default branch missing");
      await createBranchFromHead(branch, head);
    });

    afterEach(async () => {
      installRequestFaultInjector(null);
      client?.cleanup();
      await deleteBranchIfExists(branch);
    });

    it(
      "network down → NetworkError, mark written, batch kept; network back → sent, mark gone",
      async () => {
        client = await createSync2Client({ branch });
        await client.vault.adapter.write("a.md", "a\n");

        // The network is down: every GitHub request fails, retries too.
        installRequestFaultInjector({
          intercept: (url) =>
            url.startsWith("https://api.github.com/") ? new Error("Failed to fetch") : null,
        });

        const err = await client.manager.syncAll().then(
          () => null,
          (e: unknown) => e,
        );
        // The pop-up's error type ("Sync failed: network error") and the
        // mark behind the red sync icon.
        expect(err).toBeInstanceOf(NetworkError);
        const mark = await readNetworkErrorMark(client.vault as never, manifest.id);
        expect(mark?.kind).toBe("network");
        // Nothing reached GitHub, the batch is still queued.
        expect(await getRemoteFileSha(branch, "a.md")).toBeNull();

        // The network is back: the next sync sends the batch, the mark goes.
        installRequestFaultInjector(null);
        await sync2AllAndAssertNoErrors(client);
        expect(await readRemoteFile(branch, "a.md")).toBe("a\n");
        expect(await readNetworkErrorMark(client.vault as never, manifest.id)).toBeNull();
      },
      300_000,
    );
  },
);
