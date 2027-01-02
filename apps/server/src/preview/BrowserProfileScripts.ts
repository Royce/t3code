import { BrowserProfileScript } from "@t3tools/contracts/browserProfile";
import {
  PreviewProfileScriptsError,
  type PreviewProfileScripts,
  type PreviewSaveProfileScriptsInput,
} from "@t3tools/contracts/preview";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { Page } from "playwright-core";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";

const STORE_NAME = "browser-profile-scripts";

const StoredProfile = Schema.Struct({
  scripts: Schema.Array(BrowserProfileScript),
  secrets: Schema.Record(Schema.String, Schema.String),
});
const Stored = Schema.fromJsonString(
  Schema.Struct({ profiles: Schema.Record(Schema.String, StoredProfile) }),
);
type StoredProfiles = Readonly<Record<string, typeof StoredProfile.Type>>;
const encodeStored = Schema.encodeEffect(Stored);
const decodeStored = Schema.decodeUnknownEffect(Stored);

export class BrowserProfileScriptRunError extends Schema.TaggedError<BrowserProfileScriptRunError>()(
  "BrowserProfileScriptRunError",
  {
    reason: Schema.Literals([
      "unknownScript",
      "missingSecret",
      "recorderUnavailable",
      "failed",
      "timedOut",
      "storage",
    ]),
  },
) {}

export class BrowserProfileScripts extends Context.Service<
  BrowserProfileScripts,
  {
    readonly get: (
      profileId: string,
    ) => Effect.Effect<PreviewProfileScripts, PreviewProfileScriptsError>;
    /** A secret without `value` keeps the stored one; empty input removes the entry. Always drops the profile's recordings. */
    readonly save: (
      input: PreviewSaveProfileScriptsInput,
    ) => Effect.Effect<PreviewProfileScripts, PreviewProfileScriptsError>;
    /** Script names by profile id, for status. Held in memory; never fails. */
    readonly names: Effect.Effect<ReadonlyMap<string, ReadonlyArray<string>>>;
    /** Never fails. */
    readonly dropRecordings: (profileId: string) => Effect.Effect<void>;
    readonly run: (input: {
      readonly page: Page;
      readonly profileId: string;
      readonly script: string;
    }) => Effect.Effect<"recorded" | "replayed" | "skipped", BrowserProfileScriptRunError>;
    /**
     * Where recording finds a signed-in Claude. Bound after startup: the provider registry is
     * built from services that need the browser, so this layer cannot require it.
     */
    readonly bindProviders: (
      instances: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]["listInstances"],
    ) => Effect.Effect<void>;
  }
>()("t3/preview/BrowserProfileScripts") {}

const namesOf = (profiles: StoredProfiles): ReadonlyMap<string, ReadonlyArray<string>> =>
  new Map(
    Object.entries(profiles).map(([profileId, entry]) => [
      profileId,
      entry.scripts.map((script) => script.name),
    ]),
  );

const viewOf = (profileId: string, profiles: StoredProfiles): PreviewProfileScripts => {
  const entry = Object.hasOwn(profiles, profileId) ? profiles[profileId] : undefined;
  return {
    profileId,
    secretNames: Object.keys(entry?.secrets ?? {}),
    scripts: entry?.scripts ?? [],
  };
};

const make = Effect.gen(function* () {
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const providers = yield* Ref.make<
    Option.Option<ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]["listInstances"]>
  >(Option.none());
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  const root = path.join(serverConfig.stateDir, "server-browser", "profile-scripts");
  const claudeCwd = path.join(root, "claude");
  // base64url: a profile id of `..` would otherwise leave the recordings directory.
  const recordingsDir = (profileId: string) =>
    path.join(root, "recordings", Base64Url.encode(profileId));

  const storageLock = yield* Semaphore.make(1);
  // e2e shares secrets process-wide for redaction, so one script runs at a time.
  const runLock = yield* Semaphore.make(1);

  const load = secretStore.get(STORE_NAME).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed<StoredProfiles>({}),
        onSome: (bytes) =>
          decodeStored(new TextDecoder().decode(bytes)).pipe(
            Effect.map((stored) => stored.profiles),
          ),
      }),
    ),
    Effect.mapError((cause) => new PreviewProfileScriptsError({ reason: "storage", cause })),
  );

  const names = yield* Ref.make(
    yield* load.pipe(
      Effect.map(namesOf),
      Effect.catch((error) =>
        Effect.logWarning("Could not load browser profile scripts.").pipe(
          Effect.annotateLogs({ cause: error.cause }),
          Effect.as(namesOf({})),
        ),
      ),
    ),
  );

  const dropRecordings: BrowserProfileScripts["Service"]["dropRecordings"] = Effect.fn(
    "BrowserProfileScripts.dropRecordings",
  )(function* (profileId) {
    yield* fileSystem
      .remove(recordingsDir(profileId), { recursive: true, force: true })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not remove browser profile script recordings.").pipe(
            Effect.annotateLogs({ cause }),
          ),
        ),
      );
  });

  const get: BrowserProfileScripts["Service"]["get"] = Effect.fn("BrowserProfileScripts.get")(
    function* (profileId) {
      return viewOf(profileId, yield* load);
    },
  );

  const save: BrowserProfileScripts["Service"]["save"] = Effect.fn("BrowserProfileScripts.save")(
    function* (input) {
      const profiles = yield* storageLock.withPermit(
        Effect.gen(function* () {
          const { [input.profileId]: previous, ...others } = yield* load;
          const secrets: Record<string, string> = {};
          for (const secret of input.secrets) {
            const value =
              secret.value ??
              (previous && Object.hasOwn(previous.secrets, secret.name)
                ? previous.secrets[secret.name]
                : undefined);
            if (value === undefined)
              return yield* new PreviewProfileScriptsError({ reason: "secretValueMissing" });
            secrets[secret.name] = value;
          }
          const next: StoredProfiles =
            input.secrets.length === 0 && input.scripts.length === 0
              ? others
              : { ...others, [input.profileId]: { scripts: input.scripts, secrets } };
          yield* encodeStored({ profiles: next }).pipe(
            Effect.flatMap((json) => secretStore.set(STORE_NAME, new TextEncoder().encode(json))),
            Effect.mapError(
              (cause) => new PreviewProfileScriptsError({ reason: "storage", cause }),
            ),
          );
          yield* Ref.set(names, namesOf(next));
          return next;
        }),
      );
      yield* dropRecordings(input.profileId);
      return viewOf(input.profileId, profiles);
    },
  );

  const recorder = Effect.gen(function* () {
    const listInstances = yield* Ref.get(providers);
    if (Option.isNone(listInstances)) return undefined;
    const instances = yield* listInstances.value;
    const launch = instances.find(
      (instance) =>
        instance.enabled &&
        instance.driverKind === "claudeAgent" &&
        instance.claudeSdkLaunch !== undefined,
    )?.claudeSdkLaunch;
    if (launch === undefined) return undefined;
    const options = yield* launch;
    yield* fileSystem.makeDirectory(claudeCwd, { recursive: true });
    const { claudeSdkExecutor } = yield* Effect.promise(() => import("./ProfileScriptExecutor.ts"));
    return claudeSdkExecutor({ ...options, cwd: claudeCwd });
  }).pipe(Effect.orElseSucceed(() => undefined));

  // Untraced: `run` owns the span. The cause is logged here because the agent gets a fixed reason.
  const storageFailed = Effect.fnUntraced(function* (cause: unknown) {
    yield* Effect.logWarning("Browser profile script storage failed.").pipe(
      Effect.annotateLogs({ cause }),
    );
    return new BrowserProfileScriptRunError({ reason: "storage" });
  });

  const run: BrowserProfileScripts["Service"]["run"] = Effect.fn("BrowserProfileScripts.run")(
    function* (input) {
      return yield* runLock.withPermit(
        Effect.gen(function* () {
          const profiles = yield* load.pipe(
            Effect.catch((cause) => Effect.flip(storageFailed(cause))),
          );
          const entry = Object.hasOwn(profiles, input.profileId)
            ? profiles[input.profileId]
            : undefined;
          const script = entry?.scripts.find((candidate) => candidate.name === input.script);
          if (entry === undefined || script === undefined)
            return yield* new BrowserProfileScriptRunError({ reason: "unknownScript" });
          const dir = recordingsDir(input.profileId);
          yield* fileSystem
            .makeDirectory(dir, { recursive: true })
            .pipe(Effect.catch((cause) => Effect.flip(storageFailed(cause))));
          const { runProfileScript } = yield* Effect.promise(
            () => import("./ProfileScriptRunner.ts"),
          );
          const result = yield* Effect.promise(() =>
            runProfileScript({
              page: input.page,
              script,
              secrets: entry.secrets,
              recordingsDir: dir,
              recorder: () => runPromise(recorder),
            }),
          );
          if (typeof result === "string") return result;
          yield* Effect.logWarning("Browser profile script did not finish.").pipe(
            Effect.annotateLogs({ reason: result.failed }),
          );
          return yield* new BrowserProfileScriptRunError({ reason: result.failed });
        }),
      );
    },
  );

  const bindProviders: BrowserProfileScripts["Service"]["bindProviders"] = Effect.fn(
    "BrowserProfileScripts.bindProviders",
  )(function* (instances) {
    yield* Ref.set(providers, Option.some(instances));
  });

  return BrowserProfileScripts.of({
    get,
    save,
    names: Ref.get(names),
    dropRecordings,
    run,
    bindProviders,
  });
});

export const layer = Layer.effect(BrowserProfileScripts, make);
