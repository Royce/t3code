import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { type M, msg } from "gt-react";

import { dockFloatingPreviewInPanel } from "./components/preview/agentOpenedPreviews";
import { toastManager } from "./components/ui/toast";
import { useOwnerWindow } from "./lib/ownerWindow";
import { useRightPanelStore } from "./rightPanelStore";
import {
  closePopout,
  closeThreadPopout,
  openPreviewPopout,
  openThreadPopout,
  threadPopoutsOf,
  useThreadPopoutStore,
} from "./threadPopoutStore";
import { buildThreadRouteParams } from "./threadRoutes";

/** Opens the thread in its own window. A failure leaves the thread where it is and says so. */
export function popOutThread(threadRef: ScopedThreadRef, m: M): void {
  const reportFailure = (error?: unknown) => {
    toastManager.add({
      type: "error",
      title: m(msg("Could not open the thread window")),
      ...(error instanceof Error ? { description: error.message } : {}),
    });
  };
  void openThreadPopout(threadRef, () => import("./components/threadPopoutChat")).then((opened) => {
    if (!opened) reportFailure();
  }, reportFailure);
}

/** Opens a browser tab in its own window. The page moves there as it is, without a reload. */
export function popOutPreview(threadRef: ScopedThreadRef, tabId: string, m: M): void {
  const reportFailure = (error?: unknown) => {
    toastManager.add({
      type: "error",
      title: m(msg("Could not open the browser window")),
      ...(error instanceof Error ? { description: error.message } : {}),
    });
  };
  void openPreviewPopout(threadRef, tabId, () => import("./components/preview/PreviewPanel")).then(
    (opened) => {
      if (!opened) reportFailure();
    },
    reportFailure,
  );
}

/**
 * For the browser tab a preview pop-out shows: closes the window and shows the tab in the panel of
 * its thread, in whichever window has it. Null outside a preview pop-out.
 */
export function useReturnPreviewToPanel(): (() => void) | null {
  const view = useOwnerWindow();
  // In a pop-out this is the pop-out's router, which brings the thread's window forward.
  const navigate = useNavigate();
  const popout = useThreadPopoutStore((state) =>
    state.popouts.find((entry) => entry.window === view),
  );
  if (popout?.kind !== "preview") return null;
  const { threadRef, tabId } = popout;
  return () => {
    closePopout(popout);
    useRightPanelStore.getState().openBrowser(threadRef, tabId);
    dockFloatingPreviewInPanel(threadRef);
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  };
}

/**
 * For the chat a thread pop-out shows: closes the window and shows its thread in the main window,
 * which comes to the front. Null in the main window, which has nowhere to return to.
 */
export function useReturnToMainWindow(): (() => void) | null {
  const view = useOwnerWindow();
  // In a pop-out this is the pop-out's router, which brings the main window forward.
  const navigate = useNavigate();
  const threadRef = useThreadPopoutStore(
    (state) => threadPopoutsOf(state).find((popout) => popout.window === view)?.threadRef,
  );
  if (threadRef === undefined) return null;
  return () => {
    closeThreadPopout(threadRef);
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  };
}
