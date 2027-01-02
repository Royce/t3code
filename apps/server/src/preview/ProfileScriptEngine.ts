// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- e2e calls the engine outside the Effect runtime.
import {
  defineEngine,
  EngineError,
  ENGINE_SPI_VERSION,
  resolveExpression,
  type EngineSnapshot,
  type LocatorAction,
  type NodeRef,
  type OperationContext,
} from "@e2e-dev/core/engine";
import type { Frame, Page, Request } from "playwright-core";

import { rawAsset } from "../rawAsset.ts";

const SNAPSHOT_SCRIPT = rawAsset("preview/profileScriptSnapshot.raw.js");
const SETTLE_CAP_MS = 10_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const firstLine = (cause: unknown) =>
  (cause instanceof Error ? cause.message : String(cause)).split("\n")[0] ?? "";
const errorName = (cause: unknown) => (cause instanceof Error ? cause.name : "Error");

const fail = (code: ConstructorParameters<typeof EngineError>[0], message: string) =>
  new EngineError(code, message, { retryable: code === "NODE_STALE" });

// Neither a Playwright message nor an action's value may reach a message: e2e shows these to the model.
const translate = (cause: unknown, what: string) => {
  const message = firstLine(cause);
  if (/not attached|detached|Execution context was destroyed/i.test(message))
    return fail("NODE_STALE", `${what}: the node left the page`);
  if (/not an? <?(input|textarea)|not editable/i.test(message))
    return fail("NOT_ACTIONABLE", `${what}: Element is not an <input>, <textarea> or editable`);
  if (errorName(cause) === "TimeoutError")
    return fail("OPERATION_TIMEOUT", `${what}: the element did not become actionable in time`);
  return fail("ENGINE_FAILURE", `${what} failed (${errorName(cause)})`);
};

/**
 * An e2e engine over a tab that already exists. It never closes the page or its context.
 * `name` and `version` are part of every recording's key: changing either re-records every profile.
 */
export const profileScriptEngine = (page: Page) => {
  // A main-frame document request that has not committed: what an action may have started.
  let pendingNavigation: Request | undefined;
  const onRequest = (request: Request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame())
      pendingNavigation = request;
  };
  const onNavigated = (frame: Frame) => {
    if (frame === page.mainFrame()) pendingNavigation = undefined;
  };
  const onFailed = (request: Request) => {
    if (request === pendingNavigation) pendingNavigation = undefined;
  };

  const budget = (call: OperationContext) => Math.max(1, Math.floor(call.timeoutMs) - 50);
  const requireOpen = () => {
    if (page.isClosed()) throw fail("INVALID_STATE", "the page this engine is bound to has closed");
  };

  /** After input: if it started a navigation, wait for the new document before the next read. */
  const settle = async (call: OperationContext) => {
    const until = Date.now() + Math.min(budget(call), SETTLE_CAP_MS);
    await sleep(60);
    while (pendingNavigation !== undefined && Date.now() < until && !call.signal.aborted)
      await sleep(25);
    await page
      .waitForLoadState("domcontentloaded", { timeout: Math.max(1, until - Date.now()) })
      .catch(() => undefined);
  };

  const snapshot = async (call: OperationContext): Promise<EngineSnapshot> => {
    requireOpen();
    for (let attempt = 0; ; attempt += 1) {
      try {
        await page.waitForLoadState("domcontentloaded", { timeout: budget(call) });
        return await page.evaluate<EngineSnapshot>(SNAPSHOT_SCRIPT);
      } catch (cause) {
        const navigating =
          /Execution context was destroyed|because of a navigation|Cannot find context/i.test(
            firstLine(cause),
          );
        if (!navigating || attempt >= 8 || call.signal.aborted || page.isClosed())
          throw translate(cause, "observe");
        await sleep(50);
      }
    }
  };

  const element = async (ref: NodeRef) => {
    requireOpen();
    const stale = () => fail("NODE_STALE", `node ${ref.id} is stale; re-resolve`);
    const handle = await page
      .evaluateHandle(
        `(() => { const el = window.__t3ProfileScript?.els.get(${JSON.stringify(ref.id)})?.deref(); return el?.isConnected === true ? el : null; })()`,
      )
      .catch(() => {
        throw stale();
      });
    const found = handle.asElement();
    if (found === null) {
      await handle.dispose().catch(() => undefined);
      throw stale();
    }
    return found;
  };

  const perform = async (ref: NodeRef, action: LocatorAction, call: OperationContext) => {
    const el = await element(ref);
    const timeout = budget(call);
    try {
      switch (action.kind) {
        case "tap":
          await el.click({ timeout });
          break;
        // `sensitive: true` is a secret fill. The value goes to the page and nowhere else.
        case "fill":
          await el.fill(action.value, { timeout });
          break;
        case "clear":
          await el.fill("", { timeout });
          break;
        case "press":
          await el.press(action.key, { timeout });
          break;
        case "check":
          await el.check({ timeout });
          break;
        case "uncheck":
          await el.uncheck({ timeout });
          break;
        case "focus":
          await el.focus();
          break;
        case "selectOption":
          await el.selectOption(
            typeof action.value === "string" ? { label: action.value } : action.value,
            { timeout },
          );
          break;
        default:
          throw fail("UNSUPPORTED_CAPABILITY", `the page engine does not perform ${action.kind}`);
      }
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw translate(cause, action.kind);
    } finally {
      await el.dispose().catch(() => undefined);
    }
    if (action.kind === "tap" || action.kind === "press") await settle(call);
  };

  return defineEngine({
    name: "t3-profile-page",
    version: "1",
    spiVersion: ENGINE_SPI_VERSION,
    platform: "web",
    workers: 1,
    actions: ["tap", "fill", "clear", "press", "check", "uncheck", "focus", "selectOption"],
    observe: snapshot,
    locate: async (expression, call) =>
      resolveExpression(expression, (await snapshot(call)).root.children ?? []),
    perform,
    keyboard: {
      type: async (text, { replace }, call) => {
        requireOpen();
        try {
          if (replace) await page.keyboard.press("ControlOrMeta+a");
          await page.keyboard.type(text);
        } catch (cause) {
          throw translate(cause, "type");
        }
        await settle(call);
      },
      press: async (key, call) => {
        requireOpen();
        try {
          await page.keyboard.press(key);
        } catch (cause) {
          throw translate(cause, "press");
        }
        await settle(call);
      },
    },
    session: {
      open: async (url, call) => {
        requireOpen();
        try {
          await page.goto(url, { waitUntil: "load", timeout: budget(call) });
        } catch (cause) {
          if (/ERR_CONNECTION|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS/.test(firstLine(cause)))
            throw fail("ENGINE_FAILURE", `nothing answered at ${new URL(url).origin}`);
          throw translate(cause, "navigate");
        }
      },
    },
    startAttempt: async () => {
      page.on("request", onRequest);
      page.on("framenavigated", onNavigated);
      page.on("requestfailed", onFailed);
    },
    endAttempt: async () => {
      page.off("request", onRequest);
      page.off("framenavigated", onNavigated);
      page.off("requestfailed", onFailed);
      pendingNavigation = undefined;
    },
  });
};
