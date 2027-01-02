// oxlint-disable effecttsgo/node-builtin-import -- e2e reads and writes its recordings with Node's fs, outside the Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  BROWSER_PROFILE_SECRET_PLACEHOLDER,
  type BrowserProfileScript,
} from "@t3tools/contracts/browserProfile";
import { launch, type Host, type Secret, type Session } from "@e2e-dev/core";
import { createAgent, type StepExecutor } from "@e2e-dev/core/agent";
import type { Page } from "playwright-core";

import { profileScriptEngine } from "./ProfileScriptEngine.ts";

const REPLAY_STEP_MS = 12_000;
const RECORD_STEP_MS = 90_000;
const DONE_WAIT_MS = 5_000;
const RUN_CAP_MS = 180_000;

export type ProfileScriptOutcome = "recorded" | "replayed" | "skipped";
export type ProfileScriptFailure = "missingSecret" | "recorderUnavailable" | "failed" | "timedOut";
export interface ProfileScriptRun {
  readonly page: Page;
  readonly script: BrowserProfileScript;
  readonly secrets: Readonly<Record<string, string>>;
  /** This profile's directory. */
  readonly recordingsDir: string;
  /** Called only when a recording is needed. Undefined: no usable Claude. */
  readonly recorder: () => Promise<StepExecutor | undefined>;
}

// A replay is handed this in place of a model, so it cannot reach one.
const refusingExecutor: StepExecutor = {
  name: "no-model",
  version: "1",
  cache: "inherit",
  runStep: () => Promise.reject(new Error("A replay has no model.")),
};

const placeholdersOf = (line: string) =>
  [...line.matchAll(BROWSER_PROFILE_SECRET_PLACEHOLDER)].flatMap(([, name]) => name ?? []);

/** The files e2e wrote for this script, by the line each records. */
const recordingsOf = async (dir: string, scriptName: string) => {
  const names = await NodeFSP.readdir(dir).catch(() => []);
  const found: Array<{ readonly file: string; readonly testId: string }> = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = NodePath.join(dir, name);
    try {
      const entry: unknown = JSON.parse(await NodeFSP.readFile(file, "utf8"));
      const testId =
        typeof entry === "object" && entry !== null && "payload" in entry
          ? testIdOf(entry.payload)
          : undefined;
      if (testId?.startsWith(`core:${scriptName}#`)) found.push({ file, testId });
    } catch {
      // Not a recording this version can read.
    }
  }
  return found;
};
const testIdOf = (payload: unknown) => {
  if (typeof payload !== "object" || payload === null || !("recordedFor" in payload)) return;
  const { recordedFor } = payload;
  if (typeof recordedFor !== "object" || recordedFor === null || !("testId" in recordedFor)) return;
  return typeof recordedFor.testId === "string" ? recordedFor.testId : undefined;
};

/** Never rejects and never returns text from the page, the model or e2e. */
export const runProfileScript = async (
  run: ProfileScriptRun,
): Promise<ProfileScriptOutcome | { readonly failed: ProfileScriptFailure }> => {
  const { page, script, recordingsDir } = run;
  const used = new Set(script.lines.flatMap(placeholdersOf));
  if ([...used].some((name) => !Object.hasOwn(run.secrets, name)))
    return { failed: "missingSecret" };

  const deadline = performance.now() + RUN_CAP_MS;
  // Read once: a failed replay can leave the page mid-flow, and the recording starts where it did.
  const start = new URL(page.url());

  const attempt = async (options: {
    readonly executor: StepExecutor;
    readonly record: boolean;
    readonly checkOnly?: boolean;
  }): Promise<"done" | "skipped" | "notDone" | "timedOut"> => {
    let host: Host | undefined;
    let session: Session | undefined;
    try {
      host = await launch(profileScriptEngine(page), {
        // Keyed by hostname so one recording serves any port of the same app.
        app: { url: start.origin, identity: `profile-script:${start.hostname}` },
        // Only the ones this script types: e2e refuses a launch over any secret it finds too short.
        secrets: Object.fromEntries(
          [...used].map((name) => [name.toUpperCase(), run.secrets[name] ?? ""]),
        ),
        handleSignals: false,
        cwd: recordingsDir,
      });
      session = await host.newSession();
      await session.app.open(start.pathname + start.search + start.hash);

      const done =
        script.doneWhen === undefined
          ? undefined
          : session.screen.getByRole(script.doneWhen.role, script.doneWhen.name);
      if (done !== undefined && (await done.count()) > 0) return "skipped";
      if (options.checkOnly) return "notDone";

      const agent = createAgent(session, {
        executor: options.executor,
        cache: {
          dir: recordingsDir,
          mode: options.record ? "read-write" : "read-only",
          strict: !options.record,
        },
      });
      for (const [index, line] of script.lines.entries()) {
        const timeLeft = deadline - performance.now();
        if (timeLeft <= 0) return "timedOut";
        // A handle, the email included: a plain param ends up in the prompt and the recording.
        const params: Record<string, Secret> = {};
        for (const name of placeholdersOf(line)) params[name] = host.secret(name.toUpperCase());
        await agent.act(line, {
          params,
          cacheKey: `${script.name}#${index}`,
          timeout: Math.min(options.record ? RECORD_STEP_MS : REPLAY_STEP_MS, timeLeft),
        });
      }
      // e2e saves a recording only after a later passing check in the same session. Without a done
      // condition the model's verdict stands, and a wait that cannot fail confirms the recording.
      if (done !== undefined) await done.waitFor({ timeout: DONE_WAIT_MS });
      else if (options.record)
        await session.screen
          .getByTestId("profile-script-no-such-node")
          .waitFor({ state: "detached", timeout: 2_000 });
      return "done";
    } finally {
      // Closing the session settles the recording; closing the host detaches from the page.
      await session?.close().catch(() => undefined);
      await host?.close().catch(() => undefined);
    }
  };

  try {
    const recorded = new Set(
      (await recordingsOf(recordingsDir, script.name)).map((entry) => entry.testId),
    );
    // 0.26.1's `cache.strict` lets a never-recorded step run live, so the absence is caught here.
    const replayable = script.lines.every((_, index) =>
      recorded.has(`core:${script.name}#${index}`),
    );
    if (replayable) {
      const replayed = await attempt({ executor: refusingExecutor, record: false }).catch(
        () => undefined,
      );
      if (replayed === "done") return "replayed";
      if (replayed === "skipped") return "skipped";
    }
    if (performance.now() >= deadline) return { failed: "timedOut" };
    // Asked for before the old recordings go: without a recorder they are all that can still replay.
    const executor = await run.recorder().catch(() => undefined);
    if (executor === undefined) {
      const signedIn =
        !replayable &&
        script.doneWhen !== undefined &&
        (await attempt({ executor: refusingExecutor, record: false, checkOnly: true }).catch(
          () => undefined,
        )) === "skipped";
      return signedIn ? "skipped" : { failed: "recorderUnavailable" };
    }
    for (const { file } of await recordingsOf(recordingsDir, script.name))
      await NodeFSP.rm(file, { force: true });
    const outcome = await attempt({ executor, record: true });
    if (outcome === "timedOut") return { failed: "timedOut" };
    return outcome === "done" ? "recorded" : "skipped";
  } catch {
    return { failed: performance.now() >= deadline ? "timedOut" : "failed" };
  }
};
