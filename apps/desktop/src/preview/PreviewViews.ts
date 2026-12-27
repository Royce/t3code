import type { DesktopPreviewViewPlacement } from "@t3tools/contracts/ipc";
import type * as Electron from "electron";

interface HostedView {
  readonly view: Electron.WebContentsView;
  /** The page that runs the app. It draws every pop-out, so it stays the same when the view moves. */
  readonly appPage: Electron.WebContents;
  window: Electron.BrowserWindow;
  placement: DesktopPreviewViewPlacement | null;
}

const hostedViews = new Map<Electron.WebContents, HostedView>();

export const isPreviewView = (contents: Electron.WebContents): boolean => hostedViews.has(contents);

/** The app page behind a browser tab, whether the tab is a webview guest or a view of its own. */
export const previewAppPage = (contents: Electron.WebContents): Electron.WebContents | null =>
  hostedViews.get(contents)?.appPage ?? contents.hostWebContents ?? null;

/** The window a main-owned tab is in now, or null for a webview guest. */
export function previewViewWindow(contents: Electron.WebContents): Electron.BrowserWindow | null {
  const window = hostedViews.get(contents)?.window;
  return window && !window.isDestroyed() ? window : null;
}

/** A view has no CSS transform, so a page drawn smaller than its layout is zoomed out instead. */
export const applyPreviewZoom = (contents: Electron.WebContents, zoomFactor: number): void =>
  contents.setZoomFactor(zoomFactor * (hostedViews.get(contents)?.placement?.scale ?? 1));

export function hostPreviewView(
  view: Electron.WebContentsView,
  window: Electron.BrowserWindow,
): void {
  const contents = view.webContents;
  view.setVisible(false);
  hostedViews.set(contents, { view, appPage: window.webContents, window, placement: null });
  window.contentView.addChildView(view);
  contents.once("destroyed", () => hostedViews.delete(contents));
}

/** Rounds edges, not sizes, so the view meets its neighbours at any app zoom. */
function previewViewBounds(
  placement: DesktopPreviewViewPlacement,
  zoomFactor: number,
  windowSize: { readonly width: number; readonly height: number },
): Electron.Rectangle {
  const left = Math.round(placement.x * zoomFactor);
  const top = Math.round(placement.y * zoomFactor);
  const width = Math.max(1, Math.round((placement.x + placement.width) * zoomFactor) - left);
  const height = Math.max(1, Math.round((placement.y + placement.height) * zoomFactor) - top);
  // Chromium stops drawing a view that is fully outside its window, which stalls captures. One
  // pixel in the corner keeps it drawing.
  return placement.state === "shown"
    ? { x: left, y: top, width, height }
    : { x: windowSize.width - 1, y: windowSize.height - 1, width, height };
}

function applyPlacement({ view, window, placement }: HostedView): void {
  if (placement === null || window.isDestroyed()) return;
  const zoomFactor = window.webContents.getZoomFactor();
  const [width = 0, height = 0] = window.getContentSize();
  view.setBounds(previewViewBounds(placement, zoomFactor, { width, height }));
  view.setBorderRadius(Math.round(placement.cornerRadius * zoomFactor));
  view.setVisible(placement.state !== "hidden");
}

/** Keeps placements true after the window's size or zoom changes, before the app sends new ones. */
export function refreshPreviewViews(window: Electron.BrowserWindow): void {
  for (const hosted of hostedViews.values()) {
    if (hosted.window === window) applyPlacement(hosted);
  }
}

/** Moves the live page to a place in `window`. Its document, scripts and debugger carry on. */
export function placePreviewView(
  contents: Electron.WebContents,
  window: Electron.BrowserWindow,
  placement: DesktopPreviewViewPlacement,
): { readonly scaleChanged: boolean } {
  const hosted = hostedViews.get(contents);
  if (!hosted || contents.isDestroyed() || window.isDestroyed()) return { scaleChanged: false };
  const previous = hosted.placement;
  const moved = hosted.window !== window;
  const hadFocus = contents.isFocused();
  hosted.window = window;
  hosted.placement = placement;

  const scaleGrowth = placement.scale / (previous?.scale ?? 1);
  // Bounds that grow before the zoom does give the page a huge viewport for a moment, and a page
  // that fits in it loses its scroll position. The caller sets the exact zoom afterwards.
  if (scaleGrowth > 1) contents.setZoomFactor(contents.getZoomFactor() * scaleGrowth);

  if (moved || previous?.state !== placement.state || previous.zIndex !== placement.zIndex) {
    // Adding a view that is already a child moves it to the front.
    const above = [...hostedViews.values()].filter(
      (other) =>
        other !== hosted &&
        other.window === window &&
        other.placement?.state === "shown" &&
        other.placement.zIndex > placement.zIndex,
    );
    window.contentView.addChildView(hosted.view);
    for (const other of above.toSorted((a, b) => a.placement!.zIndex - b.placement!.zIndex)) {
      window.contentView.addChildView(other.view);
    }
  }
  applyPlacement(hosted);
  // Keys must not keep going to a page the user can no longer see.
  if (hadFocus && placement.state !== "shown") window.webContents.focus();
  return { scaleChanged: (previous?.scale ?? 1) !== placement.scale };
}

/** A view outlives its window, so nothing frees the page until this closes it. */
export function closePreviewView(contents: Electron.WebContents): void {
  const hosted = hostedViews.get(contents);
  if (!hosted) return;
  hostedViews.delete(contents);
  if (!hosted.window.isDestroyed()) hosted.window.contentView.removeChildView(hosted.view);
  if (!contents.isDestroyed()) contents.close();
}

/** Closes the tabs of an app page that reloaded, crashed or closed, as Chromium does for webviews. */
export function closePreviewViewsOf(appPage: Electron.WebContents): void {
  for (const [contents, hosted] of hostedViews) {
    if (hosted.appPage === appPage) closePreviewView(contents);
  }
}
