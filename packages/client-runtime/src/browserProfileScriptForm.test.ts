import { describe, expect, it } from "vite-plus/test";

import {
  initialProfileScriptsDraft,
  profileScriptsProblem,
  toSaveProfileScriptsInput,
} from "./browserProfileScriptForm.ts";

describe("browser profile script form", () => {
  it("keeps a saved secret by leaving its value out, and drops a removed one", () => {
    const opened = initialProfileScriptsDraft({
      profileId: "profile-1",
      secretNames: ["email", "password", "old_token"],
      scripts: [{ name: "login", lines: ["Sign in with {email} and {password}"] }],
    });
    const draft = {
      ...opened,
      secrets: opened.secrets
        .filter((secret) => secret.name !== "old_token")
        .map((secret) => (secret.name === "password" ? { ...secret, value: "hunter2" } : secret)),
    };

    expect(profileScriptsProblem(draft)).toBeNull();
    expect(toSaveProfileScriptsInput("profile-1", draft)).toEqual({
      profileId: "profile-1",
      secrets: [{ name: "email" }, { name: "password", value: "hunter2" }],
      scripts: [{ name: "login", lines: ["Sign in with {email} and {password}"] }],
    });
  });
});
