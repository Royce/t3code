import type { DesktopPreviewViewPlacement } from "@t3tools/contracts/ipc";
import { useEffect, useState } from "react";

import { previewBridge } from "~/components/preview/previewBridge";
import { useClientSettings } from "~/hooks/useSettings";

import { type BrowserSurfaceRect, useBrowserSurfaceStore } from "./browserSurfaceStore";

/**
 * Whether the desktop app owns each browser tab's page as a view beside this document, in place
 * of a webview inside it. Only an owned page can move between windows without reloading.
 */
export function useOwnedBrowserViews(): boolean {
  const enabled = useClientSettings((settings) => settings.browserPopoutWindowsEnabled);
  // A page served by another version can run in an older desktop app.
  return enabled && typeof previewBridge?.openView === "function";
}

/** Keeps the app's idea of focus and open popups right for pages it hears no DOM events from. */
export function startOwnedBrowserViewEvents(): () => void {
  if (typeof previewBridge?.onViewEvent !== "function") return () => {};
  const blur = (tabId: string) => {
    if (useBrowserSurfaceStore.getState().focusedTabId !== tabId) return;
    useBrowserSurfaceStore.setState({ focusedTabId: null });
  };
  // A page that closes or crashes while it has the keyboard never reports a blur.
  const stopState = previewBridge.onStateChange((tabId, state) => {
    if (state.webContentsId === null) blur(tabId);
  });
  const stopEvents = previewBridge.onViewEvent((tabId, event) => {
    const store = useBrowserSurfaceStore.getState();
    if (event === "blur") {
      blur(tabId);
      return;
    }
    if (event === "focus") useBrowserSurfaceStore.setState({ focusedTabId: tabId });
    // Popups close on a press outside them, and a press on the page never reaches this document.
    const view = store.byTabId[tabId]?.host ?? window;
    view.document
      .querySelector(`[data-preview-tab="${CSS.escape(tabId)}"]`)
      ?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
  });
  return () => {
    stopState();
    stopEvents();
  };
}

const overlaps = (a: DOMRect, b: BrowserSurfaceRect): boolean =>
  a.width > 0 &&
  a.height > 0 &&
  a.left < b.x + b.width - 1 &&
  a.right > b.x + 1 &&
  a.top < b.y + b.height - 1 &&
  a.bottom > b.y + 1;

const TRANSPARENT = /^(?:transparent|rgba\(.*,\s*0\)|.*\/\s*0\))$/u;

/** Whether `root` draws anything over `rect`. Portals often hold a full-size box that draws nothing. */
function paintsOver(root: Element, rect: BrowserSurfaceRect): boolean {
  const view = root.ownerDocument.defaultView;
  if (!view) return false;
  const pending: Element[] = [root];
  for (let element = pending.pop(); element; element = pending.pop()) {
    const style = view.getComputedStyle(element);
    if (style.display === "none" || Number(style.opacity) === 0) continue;
    if (
      style.visibility === "visible" &&
      (!TRANSPARENT.test(style.backgroundColor) || style.backgroundImage !== "none") &&
      overlaps(element.getBoundingClientRect(), rect)
    ) {
      return true;
    }
    pending.push(...element.children);
  }
  return false;
}

const POPUP_ATTRIBUTES = ["style", "class", "hidden", "data-open", "data-closed"];
const POPUP_ANIMATION_MS = 250;

/** Watches the popups of one window, which mount as children of `container`, for one over `rect`. */
function watchPopupsOver(
  container: Element,
  rect: BrowserSurfaceRect,
  onChange: (covered: boolean) => void,
): () => void {
  const view = container.ownerDocument.defaultView ?? window;
  // The app itself and a sheet that holds the page are under it, not over it.
  const popups = () =>
    [...container.children].filter(
      (child) =>
        !child.querySelector("[data-electron-browser-host], [data-browser-surface-slot]") &&
        !child.matches("script, style, [data-browser-surface-slot]"),
    );
  let frame = 0;
  let settled = 0;
  const check = () => {
    frame = 0;
    onChange(popups().some((popup) => paintsOver(popup, rect)));
  };
  const schedule = () => {
    if (frame === 0) frame = view.requestAnimationFrame(check);
    window.clearTimeout(settled);
    settled = window.setTimeout(check, POPUP_ANIMATION_MS);
  };
  const watched = new WeakSet<Element>();
  const observer = new MutationObserver(() => {
    watchNew();
    schedule();
  });
  const watchNew = () => {
    for (const popup of popups()) {
      if (watched.has(popup)) continue;
      watched.add(popup);
      observer.observe(popup, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: POPUP_ATTRIBUTES,
      });
    }
  };
  observer.observe(container, { childList: true });
  watchNew();
  schedule();
  return () => {
    observer.disconnect();
    view.cancelAnimationFrame(frame);
    window.clearTimeout(settled);
  };
}

/** How long the picture stays after the page is back on top, so no blank frame shows between. */
const COVER_LINGER_MS = 100;

/**
 * An owned page draws above everything in its window. While one of the app's popups has to be on
 * top, this is a picture of the page to show in its place; the page itself keeps running.
 */
export function useOwnedViewCover(input: {
  readonly tabId: string;
  readonly container: Element;
  readonly rect: BrowserSurfaceRect | null;
}): { readonly covered: boolean; readonly picture: string | null } {
  const { tabId, container, rect } = input;
  const [popupOver, setPopupOver] = useState(false);
  const [picture, setPicture] = useState<string | null>(null);
  const x = rect?.x;
  const y = rect?.y;
  const width = rect?.width;
  const height = rect?.height;
  const covered = popupOver && rect !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes popups in the DOM of the window that shows the page
  useEffect(() => {
    if (x === undefined || y === undefined || width === undefined || height === undefined) return;
    return watchPopupsOver(container, { x, y, width, height }, setPopupOver);
  }, [container, height, width, x, y]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the desktop app for a picture of the page when a popup covers it
  useEffect(() => {
    if (!covered) {
      const timer = window.setTimeout(() => setPicture(null), COVER_LINGER_MS);
      return () => window.clearTimeout(timer);
    }
    let current = true;
    const show = (next: string | null) => {
      // Without a picture the popup still has to be usable, so the page gives way to an empty box.
      if (current) setPicture(next ?? "");
    };
    void previewBridge?.captureView(tabId).then(show, () => show(null));
    return () => {
      current = false;
    };
  }, [covered, tabId]);

  return { covered: covered && picture !== null, picture };
}

export type OwnedViewPlacement = DesktopPreviewViewPlacement;
