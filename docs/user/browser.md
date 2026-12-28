# Built-in browser

T3 Code includes a built-in preview browser beside your conversation so you and your agents can inspect local dev servers, annotate UI issues, record flows, and test web apps without leaving the thread.

## Open and navigate

- Open the right panel in a thread and choose **Browser** (or click a running dev server in the thread's **Servers** list).
- **Local vs. remote**: On the desktop app, tabs for your local environment run natively. On web, mobile, or remote environments, tabs stream from the host's headless Chromium (~120 MB one-time download; see [Browser host setup](./remote-access.md#browser-host-setup)). On desktop, tabs you open for a remote environment can also load locally over the [preview tunnel](./remote-access.md#browser-on-a-remote-environment).
- **Passkeys**: Streamed tabs can't use passkeys from the device you're viewing on. If nothing answers a passkey sign-in or registration you start, it fails after about 30 seconds. Use another sign-in method or your own browser.
- **Find on page**: Press `mod+f` inside a desktop browser tab (or use its **⋮** menu if the page intercepts `mod+f`).
- **Default browser (macOS)**: You can set the desktop app as your [default web browser](./default-browser.md).
- **From the terminal**: On Linux hosts, pages that commands in a thread's terminal open, like sign-in links, can open as tabs here. On the desktop app this follows **Open links in** ([details](./terminal.md#links-that-open-a-browser)).

## Profiles, viewports, and settings

Configure defaults in **Settings → Browser**:

- **Browser profiles**: Maintain separate cookie/storage profiles and set a **Default browser profile**. Desktop users can copy signed-in cookies from Chrome, Safari, Firefox, Zen, or Helium ([Import browser sessions](./browser-import.md)).
- **Profile scripts**: Give a profile named scripts such as `login` and `logout`, and the secrets they use, from the profile's **⋮** menu → **Scripts and secrets…** (desktop app). See [Profile scripts](#profile-scripts).
- **Viewport, zoom & appearance**: Set **Default browser viewport** (fill, freeform, or phone/tablet presets with portrait/landscape rotation), **Default browser zoom**, and **Default browser appearance** (system/light/dark).
- **Links & search**: Configure **Open links in** and **Search engine**.

## Pop a browser tab out into its own window

In the desktop app, choose **Open in its own window** in the browser toolbar or on the floating preview. The page moves as it is: form text, scroll position, and running scripts carry on.

- To bring the tab back, choose **Return to the thread's panel** in its window, or **Bring back here** in the panel. Closing the window also returns the tab, to the panel or the floating preview it came from.
- The window stays open when you switch threads. It closes with the tab and with the main window.
- [Thread windows](./thread-sidebar.md#pop-a-thread-out-into-its-own-window-beta) show their browser tabs too.
- A tab that runs on a remote environment can move too. It stays open there, so an agent can keep using it while you watch. If you had control of the tab, click **Take control** again after it moves.
- For tabs that run on this computer, the desktop app does not show a pointer where an agent is clicking.

## Pick elements, annotate, and record

- **Element picker & annotations**: Pick elements or annotate regions on the page to attach them directly into the composer as inline context chips.
- **Screen recordings**: Record browser interactions directly from the tab toolbar. Configure **Browser recording frame rate**, **Show key presses in recordings**, and **Show mouse presses in recordings** in **Settings → Browser**.

## Agent browser access

Agents can open tabs, navigate, click, type, inspect accessibility snapshots, and take screenshots using T3 Code's `preview_*` tools.

- Toggle **Settings → Browser → Agent browser access** (per environment or project override; takes effect when the next agent session starts). When it is off, T3 Code also stops turning on [Claude in Chrome](./providers-claude.md#claude-in-chrome) automatically. Your own Claude in Chrome settings, such as `--chrome`, still apply.
- **Floating preview**: By default, agent-opened tabs float over chat, and closing the right panel floats its browser tab (**Settings → Browser → Auto-show floating preview**). Turn this off to open agent tabs in the right panel instead and to close the panel without a float.
- **Take control**: Click **Take control** before interacting with an agent's tab, and release control when you want the agent to resume.

### Profile scripts

A profile script signs a browser profile in or out for an agent, so you never paste a password into a chat. Ask for something like "test as Coach" and the agent runs that profile's `login` script when it opens the page.

- A script is a few plain-language steps, one per line, such as `Sign in with {email} and {password}`. A name in braces stands for one of the profile's secrets.
- Agents see script names only. Secrets stay on the environment you saved them on. They are never shown to the agent, and never shown back to you: to change one, type a new value.
- The first run uses your Claude subscription to work out the steps, so Claude Code must be signed in on that environment. Later runs replay the same steps without a model. Saving a change makes the next run work them out again.
- Add a done condition, such as a **Sign out** button, so a profile that is already signed in skips the script.
- A script runs only when an agent asks for it. Nothing signs in on its own.
- The browser view of that tab pauses while a script runs.
