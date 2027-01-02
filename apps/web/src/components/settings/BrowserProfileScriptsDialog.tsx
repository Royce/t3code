import {
  initialProfileScriptsDraft,
  newScriptDraft,
  newSecretDraft,
  profileScriptsProblem,
  toSaveProfileScriptsInput,
  type DoneRole,
  type ProfileScriptsDraft,
  type ProfileScriptsProblem,
  type ScriptDraft,
  type SecretDraft,
} from "@t3tools/client-runtime/browser-profile-script-form";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BROWSER_PROFILE_SCRIPT_DONE_ROLES,
  BROWSER_PROFILE_SCRIPT_MAX_COUNT,
  BROWSER_PROFILE_SECRET_MAX_COUNT,
  BROWSER_PROFILE_SECRET_VALUE_MAX_LENGTH,
  type BrowserProfile,
} from "@t3tools/contracts/browserProfile";
import type { PreviewProfileScripts } from "@t3tools/contracts/preview";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useId, useState } from "react";

import { previewEnvironment } from "../../state/preview";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SecretInput } from "./SecretInput";

const NO_DONE_ROLE = "none";

const DONE_ROLE_LABELS: Record<DoneRole, string | Msg> = {
  button: msg({ context: "kind of page element" })`Button`,
  link: msg({ context: "kind of page element" })`Link`,
  heading: msg({ context: "kind of page element" })`Heading`,
  textbox: msg({ context: "kind of page element" })`Text field`,
  menuitem: msg({ context: "kind of page element" })`Menu item`,
  tab: msg({ context: "kind of page element" })`Tab`,
  img: msg({ context: "kind of page element" })`Image`,
};

const PROBLEM_COPY: Record<ProfileScriptsProblem, string> = {
  secretName: msg("Secret names use lowercase letters, numbers and underscores."),
  secretDuplicate: msg("Two secrets share a name."),
  secretValue: msg("A new secret needs a value."),
  secretLength: msg("A secret needs at least 6 characters."),
  scriptName: msg("Script names use lowercase letters, numbers and hyphens."),
  scriptDuplicate: msg("Two scripts share a name."),
  scriptLines: msg("A script needs at least one step."),
  scriptLineLength: msg("A step can be at most 300 characters long."),
  scriptPlaceholder: msg("A step uses a secret that is not listed."),
  doneName: msg("Name what the page shows when the script is done."),
  tooMany: msg("Too many scripts, secrets or steps."),
};

const isDoneRole = (value: string): value is DoneRole =>
  BROWSER_PROFILE_SCRIPT_DONE_ROLES.some((role) => role === value);

/** A browser profile's scripts and the secrets they type, saved on one environment. */
export function BrowserProfileScriptsDialog({
  profile,
  environmentId,
  environmentName,
  onClose,
}: {
  readonly profile: BrowserProfile | null;
  readonly environmentId: EnvironmentId | null;
  readonly environmentName: string;
  readonly onClose: () => void;
}) {
  // A save that finishes late would otherwise close a dialog opened after it.
  const [saving, setSaving] = useState(false);
  return (
    <Dialog
      open={profile !== null}
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        {profile === null || environmentId === null ? null : (
          <ProfileScripts
            key={`${environmentId}:${profile.id}`}
            profile={profile}
            environmentId={environmentId}
            environmentName={environmentName}
            saving={saving}
            onSavingChange={setSaving}
            onClose={onClose}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

function ProfileScripts({
  profile,
  environmentId,
  environmentName,
  saving,
  onSavingChange,
  onClose,
}: {
  readonly profile: BrowserProfile;
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly saving: boolean;
  readonly onSavingChange: (saving: boolean) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    previewEnvironment.profileScripts({ environmentId, input: { profileId: profile.id } }),
    useMessages(),
  );
  // Taken once: the query reads again after a save, and that must not replace what is being typed.
  const [saved, setSaved] = useState<PreviewProfileScripts | null>(null);
  if (saved === null && query.data !== null && !query.isPending) setSaved(query.data);

  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt`Scripts for ${{ name: profile.name }}`}</DialogTitle>
        <DialogDescription>
          {gt`Saved on ${{ environment: environmentName }}. Agents see script names and run them; they never see secret values.`}
        </DialogDescription>
      </DialogHeader>
      {saved !== null ? (
        <ProfileScriptsForm
          profile={profile}
          environmentId={environmentId}
          saved={saved}
          saving={saving}
          onSavingChange={onSavingChange}
          onClose={onClose}
        />
      ) : (
        <>
          <DialogPanel>
            {query.error !== null ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {query.error}
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">{gt`Loading…`}</p>
            )}
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button variant="outline" onClick={onClose}>
              <T>Cancel</T>
            </Button>
          </DialogFooter>
        </>
      )}
    </>
  );
}

function ProfileScriptsForm({
  profile,
  environmentId,
  saved,
  saving,
  onSavingChange,
  onClose,
}: {
  readonly profile: BrowserProfile;
  readonly environmentId: EnvironmentId;
  readonly saved: PreviewProfileScripts;
  readonly saving: boolean;
  readonly onSavingChange: (saving: boolean) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const canEdit = useAtomValue(previewEnvironment.saveProfileScripts.permissionAtom(environmentId));
  const disabled = !canEdit || saving;
  const save = useAtomCommand(previewEnvironment.saveProfileScripts, { reportFailure: false });
  const [draft, setDraft] = useState(() => initialProfileScriptsDraft(saved));
  const problem = profileScriptsProblem(draft);

  const update = (next: ProfileScriptsDraft) => setDraft(next);
  const updateSecret = (index: number, patch: Partial<SecretDraft>) =>
    update({
      ...draft,
      secrets: draft.secrets.map((secret, at) => (at === index ? { ...secret, ...patch } : secret)),
    });
  const updateScript = (index: number, patch: Partial<ScriptDraft>) =>
    update({
      ...draft,
      scripts: draft.scripts.map((script, at) => (at === index ? { ...script, ...patch } : script)),
    });

  const submit = async () => {
    if (disabled || profileScriptsProblem(draft) !== null) return;
    onSavingChange(true);
    const result = await save({
      environmentId,
      input: toSaveProfileScriptsInput(profile.id, draft),
    });
    onSavingChange(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not save scripts for ${{ name: profile.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    onClose();
  };

  return (
    <>
      <DialogPanel>
        <form
          id={formId}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <fieldset disabled={disabled} className="grid min-w-0 gap-4">
            <div className="grid gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label render={<span />} className="grow basis-0">
                  <T>Secrets</T>
                </Label>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={draft.secrets.length >= BROWSER_PROFILE_SECRET_MAX_COUNT}
                  onClick={() =>
                    update({ ...draft, secrets: [...draft.secrets, newSecretDraft()] })
                  }
                >
                  <PlusIcon aria-hidden />
                  <T>Add secret</T>
                </Button>
              </div>
              {draft.secrets.map((secret, index) => (
                <div
                  // oxlint-disable-next-line react/no-array-index-key -- rows have no identity until saved, and every field is controlled
                  key={index}
                  className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap"
                >
                  <Input
                    dir="ltr"
                    size="sm"
                    className="sm:w-44 sm:shrink-0"
                    value={secret.name}
                    // The environment keeps a value under its name, so a saved one is replaced, not renamed.
                    disabled={secret.saved}
                    autoComplete="off"
                    spellCheck={false}
                    autoCapitalize="off"
                    placeholder="email"
                    aria-label={gt`Secret name`}
                    onChange={(event) => updateSecret(index, { name: event.target.value })}
                  />
                  <SecretInput
                    dir="ltr"
                    size="sm"
                    className="min-w-0 flex-1"
                    configured={secret.saved}
                    value={secret.value}
                    maxLength={BROWSER_PROFILE_SECRET_VALUE_MAX_LENGTH}
                    placeholder={gt`Value`}
                    aria-label={gt`Value of ${{ name: secret.name }}`}
                    onChange={(event) => updateSecret(index, { value: event.target.value })}
                  />
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Remove secret`}
                    onClick={() =>
                      update({ ...draft, secrets: draft.secrets.filter((_, at) => at !== index) })
                    }
                  >
                    <XIcon aria-hidden />
                  </Button>
                </div>
              ))}
            </div>
            <div className="grid gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label render={<span />} className="grow basis-0">
                  <T>Scripts</T>
                </Label>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={draft.scripts.length >= BROWSER_PROFILE_SCRIPT_MAX_COUNT}
                  onClick={() =>
                    update({ ...draft, scripts: [...draft.scripts, newScriptDraft()] })
                  }
                >
                  <PlusIcon aria-hidden />
                  <T>Add script</T>
                </Button>
              </div>
              {draft.scripts.map((script, index) => (
                <ScriptFields
                  // oxlint-disable-next-line react/no-array-index-key -- rows have no identity until saved, and every field is controlled
                  key={index}
                  script={script}
                  disabled={disabled}
                  onChange={(patch) => updateScript(index, patch)}
                  onRemove={() =>
                    update({ ...draft, scripts: draft.scripts.filter((_, at) => at !== index) })
                  }
                />
              ))}
              <p className="text-xs text-muted-foreground">
                <T>
                  One step per line. <code>{"{name}"}</code> stands for a secret.
                </T>{" "}
                <T>A done condition lets a signed-in profile skip the script.</T>
              </p>
            </div>
            {problem === null ? null : (
              <p aria-live="polite" className="text-sm text-muted-foreground">
                {m(PROBLEM_COPY[problem])}
              </p>
            )}
          </fieldset>
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" disabled={saving} onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          type="submit"
          form={formId}
          disabled={disabled || problem !== null}
          aria-busy={saving}
        >
          <T>Save</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function ScriptFields({
  script,
  disabled,
  onChange,
  onRemove,
}: {
  readonly script: ScriptDraft;
  readonly disabled: boolean;
  readonly onChange: (patch: Partial<ScriptDraft>) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const noRole = gt({ context: "no done condition" })`None`;
  return (
    <div className="grid gap-3 rounded-lg border border-border/60 p-3">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <Input
          dir="ltr"
          size="sm"
          className="min-w-0 sm:w-44"
          value={script.name}
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="off"
          placeholder="login"
          aria-label={gt`Script name`}
          onChange={(event) => onChange({ name: event.target.value })}
        />
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Remove script`}
          onClick={onRemove}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
      <label className="grid gap-1.5 text-sm">
        <span className="font-medium">{gt({
          context: "what a script does, in order",
        })`Steps`}</span>
        <Textarea
          size="sm"
          rows={2}
          value={script.lines}
          spellCheck={false}
          placeholder={gt`Sign in with ${{ email: "{email}" }} and ${{ password: "{password}" }}`}
          onChange={(event) => onChange({ lines: event.target.value })}
        />
      </label>
      <div className="grid gap-1.5 text-sm">
        <span className="font-medium">
          <T>Done when the page shows</T>
        </span>
        <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
          <Select
            value={script.doneRole === "" ? NO_DONE_ROLE : script.doneRole}
            disabled={disabled}
            onValueChange={(value) =>
              onChange({ doneRole: value !== null && isDoneRole(value) ? value : "" })
            }
          >
            <SelectTrigger
              size="sm"
              className="w-full min-w-0 sm:w-44 sm:shrink-0"
              aria-label={gt`Kind of element that shows the script is done`}
            >
              <SelectValue>
                {script.doneRole === "" ? noRole : m(DONE_ROLE_LABELS[script.doneRole])}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              <SelectItem value={NO_DONE_ROLE}>{noRole}</SelectItem>
              {BROWSER_PROFILE_SCRIPT_DONE_ROLES.map((role) => (
                <SelectItem key={role} value={role}>
                  {m(DONE_ROLE_LABELS[role])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Input
            size="sm"
            className="min-w-0 flex-1"
            value={script.doneName}
            disabled={script.doneRole === ""}
            maxLength={120}
            autoComplete="off"
            placeholder={gt({ context: "example name of a button on a page" })`Sign out`}
            aria-label={gt`Name of the element that shows the script is done`}
            onChange={(event) => onChange({ doneName: event.target.value })}
          />
        </div>
      </div>
    </div>
  );
}
