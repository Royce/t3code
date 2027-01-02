import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as BrowserProfileScripts from "./BrowserProfileScripts.ts";

const layerTest = () => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-profile-scripts-test-" });
  return BrowserProfileScripts.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

const login = { name: "login", lines: ["Sign in with {email} and {password}"] };
const SECRET = "hunter2-not-a-real-password";

it.layer(layerTest())("BrowserProfileScripts", (it) => {
  it.effect("keeps, replaces and deletes secrets without ever returning a value", () =>
    Effect.gen(function* () {
      const scripts = yield* BrowserProfileScripts.BrowserProfileScripts;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir, secretsDir } = yield* ServerConfig.ServerConfig;
      const stored = fileSystem.readFileString(
        path.join(secretsDir, "browser-profile-scripts.bin"),
      );

      const missing = yield* Effect.flip(
        scripts.save({ profileId: "coach", secrets: [{ name: "email" }], scripts: [login] }),
      );
      assert.strictEqual(missing.reason, "secretValueMissing");

      const saved = yield* scripts.save({
        profileId: "coach",
        secrets: [
          { name: "email", value: "coach@example.test" },
          { name: "password", value: SECRET },
        ],
        scripts: [login],
      });
      assert.deepStrictEqual(saved, {
        profileId: "coach",
        secretNames: ["email", "password"],
        scripts: [login],
      });
      assert.notInclude(JSON.stringify(yield* scripts.get("coach")), SECRET);
      assert.deepStrictEqual([...(yield* scripts.names)], [["coach", ["login"]]]);

      const recordings = path.join(
        stateDir,
        "server-browser",
        "profile-scripts",
        "recordings",
        Base64Url.encode("coach"),
      );
      yield* fileSystem.makeDirectory(recordings, { recursive: true });
      yield* fileSystem.writeFileString(path.join(recordings, "a.json"), "{}");

      // No value: the stored password stays. Left out: the email goes.
      const kept = yield* scripts.save({
        profileId: "coach",
        secrets: [{ name: "password" }],
        scripts: [{ name: "login", lines: ["Sign in with {password}"] }],
      });
      assert.deepStrictEqual(kept.secretNames, ["password"]);
      assert.include(yield* stored, SECRET);
      assert.notInclude(yield* stored, "coach@example.test");
      assert.isFalse(yield* fileSystem.exists(recordings));

      yield* scripts.save({ profileId: "coach", secrets: [], scripts: [] });
      assert.notInclude(yield* stored, "coach");
      assert.strictEqual((yield* scripts.names).size, 0);
    }),
  );
});
