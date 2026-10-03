import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react";

import ChatView from "./ChatView";
import { resolveEmbedThreadViewState } from "../embedRoute";
import { useQuietThreadShell } from "../state/entities";
import { useEnvironmentShellStatus } from "../state/shell";
import { useEnvironmentThread } from "../state/threads";
import { isThreadRouteSnapshotAuthoritative, resolveThreadRouteRenderState } from "../threadRoutes";

/**
 * The `/embed/$environmentId/$threadId` surface: one server thread's
 * timeline and composer with no app chrome. It never navigates, so an
 * iframe embedding it stays on this thread.
 */
export function EmbedThreadView({ threadRef }: { threadRef: ScopedThreadRef }) {
  const threadShell = useQuietThreadShell(threadRef);
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(threadRef.environmentId),
  );
  // Until the shell lists the thread, its own load decides whether it exists.
  const unlistedThreadRef = threadShell === null ? threadRef : null;
  const unlistedThreadDetail = useEnvironmentThread(
    unlistedThreadRef?.environmentId ?? null,
    unlistedThreadRef?.threadId ?? null,
  );
  const viewState = resolveEmbedThreadViewState({
    renderState: resolveThreadRouteRenderState({
      bootstrapComplete,
      serverThreadExists: threadShell !== null,
      serverThreadDeleted: threadShell?.deletedAt != null,
      unlistedThreadDetail,
      draftThreadExists: false,
    }),
    threadShellExists: threadShell !== null,
  });

  return (
    <main className="flex h-dvh min-h-0 min-w-0 flex-col overflow-hidden overscroll-y-none bg-background">
      {viewState === "chat" ? (
        <ChatView
          environmentId={threadRef.environmentId}
          threadId={threadRef.threadId}
          routeKind="server"
          chrome="minimal"
          reserveTitleBarControlInset={false}
        />
      ) : viewState === "missing" ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <div className="flex max-w-sm flex-col gap-2 text-center">
            <h1 className="text-lg font-medium text-foreground">
              <T>Thread not found</T>
            </h1>
            <p className="text-sm text-muted-foreground">
              <T>This thread doesn't exist on this server or has been deleted.</T>
            </p>
          </div>
        </div>
      ) : null}
    </main>
  );
}
