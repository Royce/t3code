import {
  BROWSER_PROFILE_SCRIPT_DONE_ROLES,
  BROWSER_PROFILE_SCRIPT_LINE_MAX_LENGTH,
  BROWSER_PROFILE_SCRIPT_MAX_COUNT,
  BROWSER_PROFILE_SCRIPT_MAX_LINES,
  BROWSER_PROFILE_SECRET_MAX_COUNT,
  BROWSER_PROFILE_SECRET_PLACEHOLDER,
  BROWSER_PROFILE_SECRET_VALUE_MIN_LENGTH,
  BrowserProfileScriptName,
  BrowserProfileSecretName,
} from "@t3tools/contracts/browserProfile";
import type {
  PreviewProfileScripts,
  PreviewSaveProfileScriptsInput,
} from "@t3tools/contracts/preview";
import * as Schema from "effect/Schema";

export type DoneRole = (typeof BROWSER_PROFILE_SCRIPT_DONE_ROLES)[number];

export interface SecretDraft {
  readonly name: string;
  /** Typed here; empty keeps a saved one. */
  readonly value: string;
  /** The environment holds a value for it, which clients never see. */
  readonly saved: boolean;
}

export interface ScriptDraft {
  readonly name: string;
  /** The textarea's text, one step per line. */
  readonly lines: string;
  readonly doneRole: DoneRole | "";
  readonly doneName: string;
}

export interface ProfileScriptsDraft {
  readonly secrets: ReadonlyArray<SecretDraft>;
  readonly scripts: ReadonlyArray<ScriptDraft>;
}

export const newSecretDraft = (): SecretDraft => ({ name: "", value: "", saved: false });
export const newScriptDraft = (): ScriptDraft => ({
  name: "",
  lines: "",
  doneRole: "",
  doneName: "",
});

export const initialProfileScriptsDraft = (saved: PreviewProfileScripts): ProfileScriptsDraft => ({
  secrets: saved.secretNames.map((name) => ({ name, value: "", saved: true })),
  scripts: saved.scripts.map((script) => ({
    name: script.name,
    lines: script.lines.join("\n"),
    doneRole: script.doneWhen?.role ?? "",
    doneName: script.doneWhen?.name ?? "",
  })),
});

export type ProfileScriptsProblem =
  | "secretName"
  | "secretDuplicate"
  | "secretValue"
  | "secretLength"
  | "scriptName"
  | "scriptDuplicate"
  | "scriptLines"
  | "scriptLineLength"
  | "scriptPlaceholder"
  | "doneName"
  | "tooMany";

const isSecretName = Schema.is(BrowserProfileSecretName);
const isScriptName = Schema.is(BrowserProfileScriptName);

const linesOf = (script: ScriptDraft) =>
  script.lines
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

/** The first thing stopping a save, if any. */
export function profileScriptsProblem(draft: ProfileScriptsDraft): ProfileScriptsProblem | null {
  if (
    draft.secrets.length > BROWSER_PROFILE_SECRET_MAX_COUNT ||
    draft.scripts.length > BROWSER_PROFILE_SCRIPT_MAX_COUNT
  ) {
    return "tooMany";
  }
  const secretNames = new Set<string>();
  for (const secret of draft.secrets) {
    const name = secret.name.trim();
    if (!isSecretName(name)) return "secretName";
    if (secretNames.has(name)) return "secretDuplicate";
    secretNames.add(name);
    if (!secret.saved && secret.value.length === 0) return "secretValue";
    // In code points, as the script engine counts them.
    if (
      secret.value.length > 0 &&
      [...secret.value].length < BROWSER_PROFILE_SECRET_VALUE_MIN_LENGTH
    )
      return "secretLength";
  }
  const scriptNames = new Set<string>();
  for (const script of draft.scripts) {
    const name = script.name.trim();
    if (!isScriptName(name)) return "scriptName";
    if (scriptNames.has(name)) return "scriptDuplicate";
    scriptNames.add(name);
    const lines = linesOf(script);
    if (lines.length === 0) return "scriptLines";
    if (lines.length > BROWSER_PROFILE_SCRIPT_MAX_LINES) return "tooMany";
    for (const line of lines) {
      if (line.length > BROWSER_PROFILE_SCRIPT_LINE_MAX_LENGTH) return "scriptLineLength";
      for (const [, placeholder] of line.matchAll(BROWSER_PROFILE_SECRET_PLACEHOLDER)) {
        if (placeholder === undefined || !secretNames.has(placeholder)) return "scriptPlaceholder";
      }
    }
    if (script.doneRole !== "" && script.doneName.trim().length === 0) return "doneName";
  }
  return null;
}

/** The save for a draft that `profileScriptsProblem` accepts. */
export const toSaveProfileScriptsInput = (
  profileId: string,
  draft: ProfileScriptsDraft,
): PreviewSaveProfileScriptsInput => ({
  profileId,
  secrets: draft.secrets.map((secret) => ({
    name: secret.name.trim(),
    ...(secret.value.length === 0 ? {} : { value: secret.value }),
  })),
  scripts: draft.scripts.map((script) => ({
    name: script.name.trim(),
    lines: linesOf(script),
    ...(script.doneRole === ""
      ? {}
      : { doneWhen: { role: script.doneRole, name: script.doneName.trim() } }),
  })),
});
