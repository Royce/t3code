(() => {
  const cap = 2000;
  const rootId = "root";
  // Ids read `n<document><counter>`, all digits after the n: a model copies that shape whole. With `<random>-3` haiku
  // called tap("n3") first, the shape of the ids in the step tools' own examples, and lost a round trip per page.
  const reg = (window.__t3ProfileScript ??= {
    doc: 10_000 + Math.floor(Math.random() * 90_000),
    ids: new WeakMap(),
    els: new Map(),
    next: 1,
  });
  const idOf = (el) => {
    let id = reg.ids.get(el);
    if (id === undefined) {
      id = `n${reg.doc}${String(reg.next++).padStart(3, "0")}`;
      reg.ids.set(el, id);
      reg.els.set(id, new WeakRef(el));
    }
    return id;
  };
  const clean = (text, limit) => (text ?? "").replace(/\s+/g, " ").trim().slice(0, limit);
  const INPUT_ROLES = {
    checkbox: "checkbox",
    radio: "radio",
    button: "button",
    submit: "button",
    reset: "button",
    image: "button",
    number: "spinbutton",
    range: "slider",
    search: "searchbox",
  };
  const TAG_ROLES = {
    button: "button",
    textarea: "textbox",
    option: "option",
    img: "image",
    nav: "navigation",
    main: "main",
    form: "form",
    ul: "list",
    ol: "list",
    li: "listitem",
    p: "paragraph",
    dialog: "dialog",
    table: "table",
    tr: "row",
    td: "cell",
    th: "columnheader",
    summary: "button",
  };
  const roleOf = (el, tag) => {
    const explicit = el.getAttribute("role")?.trim().split(/\s+/)[0];
    // e2e names this role `image` and rewrites a query for `img` to it.
    if (explicit) return explicit === "img" ? "image" : explicit;
    if (tag === "input") return INPUT_ROLES[el.type] ?? "textbox";
    if (tag === "a") return el.hasAttribute("href") ? "link" : undefined;
    if (tag === "select") return el.multiple ? "listbox" : "combobox";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (el.isContentEditable && el.parentElement?.isContentEditable !== true) return "textbox";
    return TAG_ROLES[tag];
  };
  const NAMED_BY_CONTENT = new Set([
    "button",
    "link",
    "heading",
    "option",
    "tab",
    "menuitem",
    "checkbox",
    "radio",
    "switch",
  ]);
  const nameOf = (el, tag, role) => {
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const text = by
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");
      if (clean(text, 256)) return clean(text, 256);
    }
    const aria = el.getAttribute("aria-label");
    if (aria && clean(aria, 256)) return clean(aria, 256);
    if (el.labels?.length)
      return clean([...el.labels].map((label) => label.textContent).join(" "), 256);
    if (tag === "input" && role === "button")
      return clean(el.value || el.getAttribute("alt") || el.type, 256);
    if (tag === "img") return clean(el.getAttribute("alt"), 256);
    if (NAMED_BY_CONTENT.has(role)) return clean(el.textContent, 256);
    return clean(el.getAttribute("placeholder") || el.getAttribute("title"), 256);
  };
  const purposeOf = (el, tag) => {
    if (tag !== "input" && tag !== "textarea") return undefined;
    const auto = (el.getAttribute("autocomplete") ?? "").toLowerCase();
    if (el.type === "password") return "password";
    if (auto.includes("one-time-code")) return "one-time-code";
    if (el.type === "email" || /\b(username|email)\b/.test(auto)) return "username";
    return "none";
  };
  const SKIP = new Set([
    "script",
    "style",
    "head",
    "noscript",
    "template",
    "meta",
    "link",
    "title",
    "br",
    "hr",
  ]);
  let count = 0;
  let truncated = false;
  const walk = (el) => {
    const tag = el.localName;
    if (SKIP.has(tag) || (tag === "input" && el.type === "hidden")) return [];
    if (count >= cap) {
      truncated = true;
      return [];
    }
    const children = [];
    for (const child of [...(el.shadowRoot?.children ?? []), ...el.children])
      children.push(...walk(child));
    const role = roleOf(el, tag);
    const text = clean(
      [...el.childNodes]
        .filter((n) => n.nodeType === 3)
        .map((n) => n.nodeValue)
        .join(" "),
      512,
    );
    if (role === undefined && text === "") return children; // a wrapper: lift its children
    count += 1;
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const secure = tag === "input" && el.type === "password";
    const control = tag === "input" || tag === "textarea" || tag === "select";
    const states = {
      hidden:
        box.width === 0 ||
        box.height === 0 ||
        style.visibility !== "visible" ||
        style.display === "none",
      focused: document.activeElement === el,
    };
    if (control || tag === "button") states.disabled = el.disabled === true;
    if (el.getAttribute("aria-disabled") === "true") states.disabled = true;
    if (secure) states.secure = true;
    if (role === "checkbox" || role === "radio" || role === "switch")
      states.checked = tag === "input" ? el.checked : el.getAttribute("aria-checked") === "true";
    if (el.hasAttribute("aria-expanded"))
      states.expanded = el.getAttribute("aria-expanded") === "true";
    if (el.hasAttribute("aria-pressed"))
      states.pressed = el.getAttribute("aria-pressed") === "true";
    if (tag === "option") states.selected = el.selected;
    else if (el.hasAttribute("aria-selected"))
      states.selected = el.getAttribute("aria-selected") === "true";
    if (tag === "input" || tag === "textarea") states.readonly = el.readOnly;
    const attributes = {};
    for (const name of ["type", "placeholder", "href", "autocomplete", "title"]) {
      const value = el.getAttribute(name);
      if (value !== null) attributes[name] = value.slice(0, 512);
    }
    const name = nameOf(el, tag, role);
    const purpose = purposeOf(el, tag);
    const testId = el.getAttribute("data-testid");
    const node = {
      ref: { id: idOf(el), revision: "" },
      states,
      attributes,
      rect: { x: box.x, y: box.y, width: box.width, height: box.height },
    };
    if (role !== undefined) node.role = role;
    if (name !== "") node.name = name;
    if (text !== "") node.text = text;
    if (control && !secure) node.value = String(el.value ?? "").slice(0, 512); // a password value never leaves the page
    if (purpose !== undefined) node.inputPurpose = purpose;
    if (testId !== null) node.testId = testId;
    if (role === "heading" && /^h[1-6]$/.test(tag)) node.level = Number(tag[1]);
    if (children.length > 0) node.children = children;
    return [node];
  };
  const children = document.body === null ? [] : walk(document.body);
  return {
    location: location.href,
    root: {
      ref: { id: rootId, revision: "" },
      role: "document",
      name: document.title.slice(0, 256),
      children,
    },
    viewport: { width: window.innerWidth, height: window.innerHeight },
    truncated,
  };
})();
