import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DesktopPreviewColorScheme, DesktopPreviewTabState } from "@t3tools/contracts/ipc";
import type { PreviewViewportSetting } from "@t3tools/contracts/preview";
import { useShallow } from "zustand/react/shallow";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { guestRequests, previewBridge } from "~/components/preview/previewBridge";
import {
  preventThumbButtonFocus,
  takeThumbButtonNavigation,
} from "~/components/preview/thumbButtons";
import { usePreviewBridge } from "~/components/preview/usePreviewBridge";
import { useThreadPreviewState } from "~/previewStateStore";
import { useClientSettingsHydrated } from "~/hooks/useSettings";
import { useViewportSize } from "~/hooks/useViewportSize";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { useThreadPopoutStore } from "~/threadPopoutStore";
import { PortalContainerContext } from "~/components/ui/portal-container";
import { SharedTooltipProvider } from "~/components/ui/shared-tooltip";

import { leaveBrowserSurface } from "./browserSurfaceFocus";
import {
  browserSurfaceElementId,
  resolveBrowserSurfacePanelRect,
  useBrowserSurfaceStore,
} from "./browserSurfaceStore";
import { useActiveBrowserRecordingTabIds } from "./browserRecording";
import {
  browserViewportSettingKey,
  resolveBrowserViewportLayout,
  resolveBrowserViewportTransform,
  resolveFittedBrowserViewport,
  resolveHiddenBrowserViewportFitScale,
  resolveHiddenBrowserViewportSize,
} from "./browserViewportLayout";
import { BrowserDeviceToolbar } from "./BrowserDeviceToolbar";
import { lockedViewportAspectRatio } from "./browserDeviceToolbarState";
import { BrowserViewportResizeHandles } from "./BrowserViewportResizeHandles";
import { acquireDesktopTab, type AcquiredDesktopTab, withDesktopTab } from "./desktopTabLifetime";
import { resolveHostedBrowserWebviewWrapperStyle } from "./hostedBrowserWebviewStyle";
import { type OwnedViewPlacement, useOwnedViewCover } from "./ownedBrowserView";
import { usePreviewWebviewConfig } from "./previewWebviewConfigState";
import { useBrowserLayoutZoomFactor } from "./useBrowserLayoutZoomFactor";
import { useBrowserViewportResize } from "./useBrowserViewportResize";
import {
  INITIAL_WEBVIEW_CRASH_RECOVERY_STATE,
  planWebviewCrashRecovery,
  type WebviewCrashRecoveryState,
} from "./webviewCrashRecovery";

interface ElectronWebview extends HTMLElement {
  src: string;
  partition: string;
  preload?: string;
  webpreferences?: string;
  getWebContentsId: () => number;
  executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>;
}

declare global {
  interface HTMLElementTagNameMap {
    webview: ElectronWebview;
  }
}

export function HostedBrowserWebview(props: {
  readonly threadRef: ScopedThreadRef;
  /** The desktop app owns the page, and this draws the space around it. */
  readonly owned?: boolean;
  readonly tabId: string;
  readonly runtimeTabId: string;
  readonly initialUrl: string | null;
  readonly viewport: PreviewViewportSetting;
  readonly pictureInPicture: boolean;
  /** Fixed for the tab lifetime; Electron reads partition before guest attachment. */
  readonly profileId: string | undefined;
  readonly zoomFactor: number;
  readonly serverDriven?: boolean;
  readonly serverRendering?: {
    readonly colorScheme: DesktopPreviewColorScheme;
    readonly zoomFactor: number;
  };
}) {
  const {
    threadRef,
    owned = false,
    tabId,
    runtimeTabId,
    initialUrl,
    viewport,
    pictureInPicture,
    zoomFactor,
    profileId,
    serverDriven = false,
    serverRendering,
  } = props;
  const clientSettingsHydrated = useClientSettingsHydrated();
  const config = usePreviewWebviewConfig(threadRef.environmentId, profileId);
  const [initialSrc] = useState(() => initialUrl ?? "about:blank");
  const tabLeaseRef = useRef<AcquiredDesktopTab | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const webviewRef = useRef<ElectronWebview | null>(null);
  const crashRecoveryRef = useRef<WebviewCrashRecoveryState>(INITIAL_WEBVIEW_CRASH_RECOVERY_STATE);
  /** Page of a destroyed guest, until another one registers. */
  const lostUrlRef = useRef<string | null>(null);
  /**
   * The element, or the generation of an owned page. A config reload keeps either and its guest, so
   * this outlives the effect below.
   */
  const registeredGuestRef = useRef<ElectronWebview | number | null>(null);
  const [aspectRatio, setAspectRatio] = useState<number | null>(null);
  const presentation = useBrowserSurfaceStore(
    useShallow((state) => {
      const current = state.byTabId[runtimeTabId];
      return {
        host: current?.host ?? null,
        content: current?.content ?? null,
        cornerRadius: current?.cornerRadius ?? 0,
        fitSourceContent: current?.fitSourceContent ?? false,
        fittedSourceContent: current?.fittedSourceContent ?? null,
        rect: resolveBrowserSurfacePanelRect(state.byTabId, runtimeTabId),
        visible: current?.visible ?? false,
        zIndex: current?.zIndex ?? 30,
      };
    }),
  );
  const backgroundActivity = useBrowserSurfaceStore(
    (state) => (state.activityByTabId[runtimeTabId] ?? 0) > 0,
  );
  const recordingActive = useActiveBrowserRecordingTabIds().has(runtimeTabId);
  usePreviewBridge({ threadRef, tabId, runtimeTabId, serverDriven });
  const viewerSize = useThreadPreviewState(threadRef).desktopByTabId[tabId]?.viewerSize ?? null;

  const serverColorScheme = serverRendering?.colorScheme;
  const serverZoomFactor = serverRendering?.zoomFactor;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leases the desktop preview tab for this webview and releases it on cleanup
  useEffect(() => {
    if (!clientSettingsHydrated) return;
    crashRecoveryRef.current = INITIAL_WEBVIEW_CRASH_RECOVERY_STATE;
    const lease = acquireDesktopTab(
      runtimeTabId,
      serverDriven ? { threadId: threadRef.threadId, tabId } : undefined,
    );
    tabLeaseRef.current = lease;
    return () => {
      if (tabLeaseRef.current === lease) tabLeaseRef.current = null;
      lease.release();
    };
  }, [clientSettingsHydrated, runtimeTabId, serverDriven, tabId, threadRef.threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies the server color scheme to the desktop preview tab through the desktop bridge
  useEffect(() => {
    const bridge = window.desktopBridge?.preview;
    if (!bridge || serverColorScheme === undefined) return;
    withDesktopTab(runtimeTabId, () => bridge.setColorScheme(runtimeTabId, serverColorScheme));
  }, [runtimeTabId, serverColorScheme]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies the server zoom factor to the desktop preview tab through the desktop bridge
  useEffect(() => {
    const bridge = window.desktopBridge?.preview;
    if (!bridge || serverZoomFactor === undefined) return;
    withDesktopTab(runtimeTabId, () => bridge.setZoomFactor(runtimeTabId, serverZoomFactor));
  }, [runtimeTabId, serverZoomFactor]);

  const [webviewGeneration, setWebviewGeneration] = useState(0);
  const [recoverySrc, setRecoverySrc] = useState(initialSrc);
  // A new object for each page the desktop app opened, so its first placement is always sent.
  const [openedView, setOpenedView] = useState<object | null>(null);
  const popout = useThreadPopoutStore((state) =>
    state.popouts.find((entry) => entry.window === presentation.host),
  );
  const hostReady = presentation.host === window || popout !== undefined;
  const active = presentation.visible && presentation.rect !== null && hostReady;
  const shown = active || pictureInPicture;
  const reportedShown = useEffectEvent(() => serverDriven && shown);
  const remountCrashedWebview = useEffectEvent(() => {
    setRecoverySrc(lostUrlRef.current ?? initialUrl ?? initialSrc);
    setWebviewGeneration((generation) => generation + 1);
  });

  const currentGuest = useEffectEvent(() => webviewRef.current ?? webviewGeneration);
  const pageSrc = useEffectEvent(() => (webviewGeneration === 0 ? initialSrc : recoverySrc));
  const setWebviewRef = (node: HTMLElement | null) => {
    webviewRef.current = node as ElectronWebview | null;
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the webview's webContents with the desktop bridge and listens for crashes and focus
  useEffect(() => {
    const webview = webviewRef.current;
    const bridge = previewBridge;
    if (!clientSettingsHydrated || !config || !bridge || (!owned && !webview)) return;
    const guest = currentGuest();
    let disposed = false;
    let recoveryTimeout: ReturnType<typeof setTimeout> | null = null;
    let guestId: number | null = null;
    // Replies and events about an owned page can cross, so events wait for the reply that names it.
    let earlyStates: DesktopPreviewTabState[] | null = owned ? [] : null;
    const register = () => {
      const lease = tabLeaseRef.current;
      if (!lease) return;
      void (async () => {
        try {
          // Tab creation and webview attachment use separate effects; wait to avoid PreviewTabNotFoundError.
          await lease.ready;
          if (disposed) return;
          if (webview === null) {
            guestId = await bridge.openView(runtimeTabId, config.partition, pageSrc());
            if (disposed || guestId === null) return;
            registeredGuestRef.current = guest;
            lostUrlRef.current = null;
            const states = earlyStates ?? [];
            earlyStates = null;
            const opened = states.findIndex((state) => state.webContentsId === guestId);
            if (opened !== -1) states.slice(opened).forEach(guestStateChanged);
            setOpenedView({});
            withDesktopTab(runtimeTabId, () => bridge.setShown(runtimeTabId, reportedShown()));
            return;
          }
          if (webviewRef.current !== webview) return;
          const webContentsId = webview.getWebContentsId();
          if (Number.isInteger(webContentsId) && webContentsId > 0) {
            guestId = webContentsId;
            await bridge.registerWebview(runtimeTabId, webContentsId);
            withDesktopTab(runtimeTabId, () => bridge.setShown(runtimeTabId, reportedShown()));
          }
        } catch {}
      })();
    };
    const recoverGuest = () => {
      if (disposed || recoveryTimeout !== null) return;
      const recovery = planWebviewCrashRecovery(crashRecoveryRef.current, Date.now());
      if (!recovery) return;
      crashRecoveryRef.current = recovery.state;
      recoveryTimeout = setTimeout(() => {
        recoveryTimeout = null;
        // A config reload restarts this effect but keeps the dead element, so it must not cancel this.
        if (currentGuest() === guest) remountCrashedWebview();
      }, recovery.delayMs);
    };
    // Guest clicks never reach this document, so replay a pointerdown to dismiss host popups.
    // The guest preload reports each press, since the guest does not always take focus.
    const dismissHostPopups = () => {
      webview?.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }),
      );
    };
    const guestPointerDown = (event: Event) => {
      // Mirrors POINTER_DOWN_HOST_CHANNEL in apps/desktop/src/preview/GuestProtocol.ts.
      if ((event as Event & { channel?: string }).channel === "preview:pointer-down") {
        dismissHostPopups();
      }
    };
    // A guest that dies before the desktop registers it gets no state event.
    const guestDestroyed = () => {
      if (webview === null || registeredGuestRef.current === webview) return;
      lostUrlRef.current = lostUrlRef.current ?? webview.src;
      recoverGuest();
    };
    // The desktop clears a destroyed guest's id; nothing reattaches this element, so remount it.
    const guestStateChanged = (state: DesktopPreviewTabState) => {
      if (state.webContentsId !== null) {
        // The reply to registerWebview can arrive after the guest is gone; these events are in order.
        if (state.webContentsId !== guestId) return;
        registeredGuestRef.current = guest;
        lostUrlRef.current = null;
        return;
      }
      if (registeredGuestRef.current !== guest) return;
      registeredGuestRef.current = null;
      lostUrlRef.current = state.navStatus.kind === "Idle" ? "about:blank" : state.navStatus.url;
      recoverGuest();
    };
    const unsubscribeState = bridge.onStateChange((changedTabId, state) => {
      if (changedTabId !== runtimeTabId) return;
      if (earlyStates) earlyStates.push(state);
      else guestStateChanged(state);
    });
    guestRequests.set(runtimeTabId, (url) => {
      if (lostUrlRef.current === null) return false;
      if (url !== undefined) lostUrlRef.current = url;
      crashRecoveryRef.current = INITIAL_WEBVIEW_CRASH_RECOVERY_STATE;
      remountCrashedWebview();
      return true;
    });
    webview?.addEventListener("did-attach", register);
    webview?.addEventListener("dom-ready", register);
    webview?.addEventListener("render-process-gone", recoverGuest);
    webview?.addEventListener("destroyed", guestDestroyed);
    webview?.addEventListener("focus", dismissHostPopups);
    webview?.addEventListener("ipc-message", guestPointerDown);
    register();
    return () => {
      disposed = true;
      unsubscribeState();
      guestRequests.delete(runtimeTabId);
      webview?.removeEventListener("did-attach", register);
      webview?.removeEventListener("dom-ready", register);
      webview?.removeEventListener("render-process-gone", recoverGuest);
      webview?.removeEventListener("destroyed", guestDestroyed);
      webview?.removeEventListener("focus", dismissHostPopups);
      webview?.removeEventListener("ipc-message", guestPointerDown);
    };
  }, [
    clientSettingsHydrated,
    config,
    owned,
    runtimeTabId,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A crash recovery remounts the webview under a new key, or opens a new page, so the listeners attach to that one.
    webviewGeneration,
  ]);

  const lastRect = presentation.rect;
  const layoutZoomFactor = useBrowserLayoutZoomFactor(zoomFactor);
  const viewportWidth = viewport._tag === "fill" ? null : viewport.width;
  const viewportHeight = viewport._tag === "fill" ? null : viewport.height;
  const lockedAspectRatio = lockedViewportAspectRatio(aspectRatio, viewport);
  if (viewport._tag !== "fill" && lockedAspectRatio !== aspectRatio) {
    setAspectRatio(lockedAspectRatio);
  }
  const content = presentation.content;
  const windowSize = useViewportSize();
  // A streamed viewer's size is a page size at zoom 1, as a server-rendered tab applies it.
  const watchedSize = shown || viewport._tag !== "fill" ? null : viewerSize;
  const { width: hiddenWidth, height: hiddenHeight } = watchedSize
    ? {
        width: (watchedSize.width / zoomFactor) * layoutZoomFactor,
        height: (watchedSize.height / zoomFactor) * layoutZoomFactor,
      }
    : resolveHiddenBrowserViewportSize({
        setting: viewport,
        zoomFactor: layoutZoomFactor,
        content,
        lastRect,
        windowSize,
      });
  // Build from primitives on each side of the resize hook to keep both objects cached.
  const containerSize =
    active && lastRect ? lastRect : { width: hiddenWidth, height: hiddenHeight };
  const deviceToolbarVisible = active && viewport._tag !== "fill" && !presentation.fitSourceContent;
  const {
    activeDrag,
    commitViewportChange,
    effectiveViewport,
    handleResizeKeyDown,
    handleResizePointerDown,
    layout: viewportLayout,
  } = useBrowserViewportResize({
    target: { threadRef, tabId, runtimeTabId },
    viewport,
    zoomFactor: layoutZoomFactor,
    containerSize,
    deviceToolbarVisible,
    aspectRatio: lockedAspectRatio,
  });
  const fittedSourceViewport =
    presentation.fitSourceContent && lastRect && !watchedSize
      ? resolveFittedBrowserViewport(viewport, presentation.fittedSourceContent, layoutZoomFactor)
      : null;
  const layout =
    fittedSourceViewport && lastRect
      ? resolveBrowserViewportLayout(lastRect, fittedSourceViewport, layoutZoomFactor)
      : viewportLayout;

  const syncContentPresentation = () => {
    const wrapper = wrapperRef.current;
    // The hidden fallback reads content back, so a viewer-sized layout would outlive the viewer.
    if (!wrapper || watchedSize) return;
    useBrowserSurfaceStore.getState().presentContent(runtimeTabId, {
      x: layout.viewportX,
      y: layout.viewportY,
      width: layout.viewportWidth,
      height: layout.viewportHeight,
      scale: layout.viewportScale,
      scrollLeft: wrapper.scrollLeft,
      scrollTop: wrapper.scrollTop,
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules a frame that publishes the webview layout and scroll to the browser surface store
  useEffect(() => {
    const frameId = window.requestAnimationFrame(syncContentPresentation);
    return () => window.cancelAnimationFrame(frameId);
  }, [syncContentPresentation]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the webview wrapper element to its origin for a new tab or viewport size
  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    wrapper.scrollTo({ left: 0, top: 0 });
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new tab or viewport size starts the canvas scrolled to its origin.
    runtimeTabId,
    viewport._tag,
    viewportHeight,
    viewportWidth,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Report the mounted webview's visibility to the desktop host.
  useEffect(() => {
    const bridge = window.desktopBridge?.preview;
    if (!clientSettingsHydrated || !bridge || !serverDriven) return;
    withDesktopTab(runtimeTabId, () => bridge.setShown(runtimeTabId, shown));
    // Registration can already have reported the new visibility before the old effect cleans up.
    if (!shown) return;
    return () => withDesktopTab(runtimeTabId, () => bridge.setShown(runtimeTabId, false));
  }, [clientSettingsHydrated, runtimeTabId, serverDriven, shown]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a guest outside the panel, hidden or in picture-in-picture, enters the host's top layer on HTML fullscreen and covers the app, so the host exits it
  useEffect(() => {
    const webview = webviewRef.current;
    if (active || !webview) return;
    const exitGuestFullscreen = () => {
      if (document.fullscreenElement === webview) void document.exitFullscreen().catch(() => {});
    };
    exitGuestFullscreen();
    document.addEventListener("fullscreenchange", exitGuestFullscreen);
    return () => document.removeEventListener("fullscreenchange", exitGuestFullscreen);
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The webview mounts once settings and config load, and remounts after a crash; the listener follows the element.
    clientSettingsHydrated,
    config,
    active,
    webviewGeneration,
  ]);

  // Captures copy the guest's raster, which a scaled guest only keeps at full detail on request.
  const fullDetail = backgroundActivity || pictureInPicture || recordingActive;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the desktop host once the guest is drawn at full detail, so its screenshot waits for that frame
  useEffect(() => {
    const bridge = window.desktopBridge?.preview;
    if (!clientSettingsHydrated || !bridge || !serverDriven || !fullDetail) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() =>
        withDesktopTab(runtimeTabId, () => bridge.setCaptureDrawn(runtimeTabId, true)),
      );
    });
    return () => {
      cancelAnimationFrame(frame);
      withDesktopTab(runtimeTabId, () => bridge.setCaptureDrawn(runtimeTabId, false));
    };
  }, [clientSettingsHydrated, fullDetail, runtimeTabId, serverDriven]);

  const renderingActive = active || backgroundActivity || pictureInPicture || recordingActive;
  const cover = useOwnedViewCover({
    tabId: runtimeTabId,
    container: popout?.popups ?? document.body,
    rect: owned && active ? lastRect : null,
  });
  // The page sits over the place this component keeps for it.
  const placement: OwnedViewPlacement = {
    popout: popout?.name ?? null,
    state: active && !cover.covered ? "shown" : renderingActive ? "parked" : "hidden",
    x: active && lastRect ? lastRect.x + layout.viewportX : 0,
    y: active && lastRect ? lastRect.y + layout.viewportY : 0,
    width: layout.viewportWidth,
    height: layout.viewportHeight,
    scale: layout.viewportScale,
    cornerRadius: layout.fillsPanel ? presentation.cornerRadius : 0,
    zIndex: presentation.zIndex,
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the page the desktop app owns to the place laid out for it here
  useLayoutEffect(() => {
    if (!owned || openedView === null) return;
    void previewBridge?.placeView(runtimeTabId, placement).catch(() => undefined);
  }, [openedView, owned, placement, runtimeTabId]);

  if (!clientSettingsHydrated || !config) return null;

  // This fixed wrapper sits outside the right panel shell, so it takes thumb presses itself.
  const navigateThumb = (direction: "back" | "forward") => {
    if (direction === "back") void previewBridge?.goBack(runtimeTabId);
    else void previewBridge?.goForward(runtimeTabId);
  };

  // Electron clips a guest's native surface at the window edge, so a hidden guest draws scaled to fit.
  const fitScale =
    active && lastRect
      ? 1
      : resolveHiddenBrowserViewportFitScale(
          { width: hiddenWidth, height: hiddenHeight },
          windowSize,
        );
  const viewportScale = layout.viewportScale * fitScale;
  const viewportTransform = resolveBrowserViewportTransform(viewportScale, fullDetail);
  const wrapperStyle = resolveHostedBrowserWebviewWrapperStyle({
    active,
    renderingActive,
    cornerRadius: presentation.cornerRadius,
    zIndex: presentation.zIndex,
    rect: lastRect,
    hiddenSize: { width: hiddenWidth, height: hiddenHeight },
  });

  const page = {
    "data-preview-tab": runtimeTabId,
    "data-preview-server-tab": tabId,
    "data-preview-viewport-mode": effectiveViewport._tag,
    "data-preview-viewport-key": browserViewportSettingKey(effectiveViewport),
    "data-preview-css-width": fittedSourceViewport
      ? fittedSourceViewport.width
      : effectiveViewport._tag === "fill"
        ? Math.max(1, Math.round(layout.viewportWidth / layoutZoomFactor))
        : effectiveViewport.width,
    "data-preview-css-height": fittedSourceViewport
      ? fittedSourceViewport.height
      : effectiveViewport._tag === "fill"
        ? Math.max(1, Math.round(layout.viewportHeight / layoutZoomFactor))
        : effectiveViewport.height,
  };

  const surface = (
    <div
      ref={wrapperRef}
      id={browserSurfaceElementId(runtimeTabId)}
      className="fixed overflow-hidden bg-muted/35"
      style={{ ...wrapperStyle, overscrollBehavior: "contain" }}
      onScroll={syncContentPresentation}
      onMouseDown={preventThumbButtonFocus}
      onMouseUp={(event) => takeThumbButtonNavigation(event, navigateThumb)}
      data-preview-rendering={renderingActive ? "active" : "suspended"}
      data-preview-viewport={runtimeTabId}
    >
      {active && !owned ? <BrowserSurfaceGuard tabId={runtimeTabId} edge={-1} /> : null}
      <div className="relative" style={{ width: layout.canvasWidth, height: layout.canvasHeight }}>
        {deviceToolbarVisible && effectiveViewport._tag !== "fill" ? (
          <BrowserDeviceToolbar
            setting={effectiveViewport}
            width={Math.max(1, Math.round(active && lastRect ? lastRect.width : hiddenWidth))}
            aspectRatio={lockedAspectRatio}
            onAspectRatioChange={setAspectRatio}
            onChange={commitViewportChange}
          />
        ) : null}
        <div
          // Keyed here, not on the webview: a destroyed guest's element may already be detached.
          key={webviewGeneration}
          className="absolute"
          style={{
            left: layout.viewportX * fitScale,
            top: layout.viewportY * fitScale,
            width: layout.viewportWidth * fitScale,
            height: layout.viewportHeight * fitScale,
            transformStyle: viewportTransform && fullDetail ? "preserve-3d" : undefined,
          }}
        >
          {owned ? (
            <div
              {...page}
              className={cn(
                "absolute inset-0 overflow-hidden bg-white",
                active && !layout.fillsPanel && "ring-1 ring-border/70 shadow-sm",
              )}
            >
              {cover.picture ? (
                <img src={cover.picture} alt="" className="size-full object-fill" />
              ) : null}
            </div>
          ) : (
            <webview
              ref={setWebviewRef}
              // Electron needs allowpopups at attachment. React drops boolean values for unknown attributes.
              {...({ allowpopups: "true" } as unknown as { readonly allowpopups?: boolean })}
              src={webviewGeneration === 0 ? initialSrc : recoverySrc}
              partition={config.partition}
              webpreferences={config.webPreferences}
              {...(config.preloadUrl ? { preload: config.preloadUrl } : {})}
              {...page}
              aria-hidden={active ? undefined : true}
              className={cn(
                "absolute top-0 left-0 flex overflow-hidden bg-white",
                active && !layout.fillsPanel && "ring-1 ring-border/70 shadow-sm",
              )}
              style={{
                width: layout.viewportWidth / layout.viewportScale,
                height: layout.viewportHeight / layout.viewportScale,
                transform: viewportTransform,
                transformOrigin: "top left",
              }}
            />
          )}
        </div>
        {active && effectiveViewport._tag !== "fill" && !fittedSourceViewport ? (
          <>
            <BrowserViewportResizeHandles
              layout={layout}
              activeDirection={activeDrag?.direction ?? null}
              onPointerDown={handleResizePointerDown}
              onKeyDown={handleResizeKeyDown}
            />
            {activeDrag ? (
              <div
                className="pointer-events-none absolute z-40 -translate-x-1/2 rounded-md border border-border/80 bg-background/95 px-2 py-1 text-2xs font-medium tabular-nums text-foreground shadow-md backdrop-blur-sm"
                style={{
                  left: layout.viewportX + layout.viewportWidth / 2,
                  top: layout.viewportY + 10,
                }}
                aria-hidden="true"
              >
                {activeDrag.width} × {activeDrag.height}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
      {active && !owned ? <BrowserSurfaceGuard tabId={runtimeTabId} edge={1} /> : null}
    </div>
  );
  if (!popout) return surface;
  return createPortal(
    <OwnerWindowContext value={popout.window}>
      <PortalContainerContext value={popout.popups}>
        <SharedTooltipProvider>{surface}</SharedTooltipProvider>
      </PortalContainerContext>
    </OwnerWindowContext>,
    popout.content,
  );
}

/** Invisible tab stop at one edge of a page, where focus crosses between it and its slot. */
function BrowserSurfaceGuard({ tabId, edge }: { readonly tabId: string; readonly edge: 1 | -1 }) {
  return (
    <span
      aria-hidden
      tabIndex={0}
      className="pointer-events-none fixed top-0 left-0 size-px opacity-0"
      onFocus={(event) => leaveBrowserSurface(event, tabId, edge)}
      // The guest takes focus a frame late; focus recovery would read that as lost focus.
      onBlur={(event) => event.stopPropagation()}
      data-browser-surface-guard=""
    />
  );
}
