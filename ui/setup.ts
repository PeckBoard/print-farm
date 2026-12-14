// Setup banner: GET setup reports what Print Farm needs on this host
// (OrcaSlicer + its profiles, print-bridge, the storage directory). Print
// Farm installs nothing itself: a missing or outdated component gets a
// non-blocking banner linking to App Manager, plus "Check again". SETUP_DONE
// fires when a component turns ok, so the views reload profiles / the bridge
// state.

import { h, icon, btn, toast, errText } from "./dom";
import { get, post, openPluginPage } from "./api";
import { state, Setup, SetupItem, SETUP_DONE, SETUP_CHANGED, resetProfileCache } from "./state";

type Name = "orca" | "bridge";
/// GET setup's reply; `storage` is absent on older plugin builds.
type SetupReply = Setup & { storage?: SetupItem & { app?: string; action?: "install" | "update" } };
type Item = SetupItem & { app?: string; action?: "install" | "update" };

const LABEL: Record<Name, string> = { orca: "OrcaSlicer", bridge: "print-bridge" };
const APP: Record<Name, string> = { orca: "orca-slicer", bridge: "print-bridge" };
const RETRY_MS = 10_000;

/// A button that opens App Manager with `app` prefilled (it still asks the
/// user to confirm the install).
function appManagerButton(app: string, label: string): HTMLElement {
  const q = `install=${encodeURIComponent(app)}&from=print-farm`;
  const a = h("a", { class: "btn sm primary", href: "/plugin-page/app-manager/app-manager?" + q }, icon("ext"), label);
  a.addEventListener("click", (e) => {
    e.preventDefault();
    openPluginPage("app-manager", "app-manager", q);
  });
  return a;
}

function title(name: Name, s: Item): string {
  if (s.action === "update") return `${LABEL[name]} needs an update`;
  return name === "orca" ? "OrcaSlicer isn't installed" : "print-bridge isn't running";
}

function why(name: Name): string {
  return name === "orca"
    ? "Print Farm slices with OrcaSlicer and uses its printer profiles."
    : "Bambu printers are reached through the print-bridge helper.";
}

function itemBanner(name: Name, s: Item, recheck: (n: Name) => void): HTMLElement | null {
  if (s.status !== "failed") return null;
  const update = s.action === "update";
  return h(
    "div",
    { class: "banner warn", role: "status", "data-setup": name },
    icon("warn"),
    h(
      "div",
      { class: "grow" },
      h("b", { text: title(name, s) }),
      h("p", { text: why(name) + " " + (s.error || s.reason || "") }),
      h(
        "div",
        { class: "row" },
        appManagerButton(s.app || APP[name], update ? "Update with App Manager" : "Install with App Manager"),
        btn("Check again", { cls: "sm", icon: "refresh", onClick: () => recheck(name) }),
      ),
    ),
  );
}

function storageBanner(s: Item | undefined, recheck: () => void): HTMLElement | null {
  if (!s || s.status !== "failed") return null;
  return h(
    "div",
    { class: "banner bad", role: "alert", "data-setup": "storage" },
    icon("warn"),
    h(
      "div",
      { class: "grow" },
      h("b", { text: "Print Farm's storage directory is missing" }),
      h("p", { text: s.error || "The storage directory is not usable." }),
      h("p", { text: "Uploads, slicing and camera captures need it. Create it once on the server, then check again." }),
      h("div", { class: "row" }, btn("Check again", { cls: "sm", icon: "refresh", onClick: recheck })),
    ),
  );
}

export interface SetupWatch {
  el: HTMLElement;
  check(): Promise<void>;
}

export function setupWatch(): SetupWatch {
  const el = h("div", { class: "setup", "aria-live": "polite" });
  let prev: SetupReply | null = null;
  let timer = 0;
  const render = () => {
    const s = state.setup as SetupReply | null;
    el.replaceChildren();
    if (!s) return;
    const st = storageBanner(s.storage, () => void check());
    const o = itemBanner("orca", s.orca, recheck);
    const b = s.bridge ? itemBanner("bridge", s.bridge, recheck) : null;
    if (st) el.appendChild(st);
    if (o) el.appendChild(o);
    if (b) el.appendChild(b);
  };

  const apply = (s: SetupReply) => {
    const was = prev;
    prev = s;
    state.setup = s;
    for (const n of s.notices || []) toast(n, "ok", 8000);
    let done = false;
    if (was && was.orca.status !== "ok" && s.orca.status === "ok") {
      toast("OrcaSlicer is ready — its printer profiles are available now.", "ok");
      resetProfileCache();
      done = true;
    }
    if (was?.bridge && was.bridge.status !== "ok" && s.bridge?.status === "ok") {
      toast("print-bridge is running.", "ok");
      done = true;
    }
    if (was?.storage && was.storage.status !== "ok" && s.storage?.status === "ok") done = true;
    render();
    window.dispatchEvent(new Event(SETUP_CHANGED));
    if (done) window.dispatchEvent(new Event(SETUP_DONE));
  };

  async function check(): Promise<void> {
    clearTimeout(timer);
    try {
      apply(await get<SetupReply>("setup"));
    } catch (_e) {
      // Transient (plugin reloading): try again a little later.
      timer = window.setTimeout(check, RETRY_MS);
    }
  }
  async function recheck(name: Name) {
    try {
      const s = await post<SetupReply>(`setup/${name}/retry`);
      apply(s);
      if (s[name]?.status === "failed") toast(`${LABEL[name]} still isn't ready.`, "bad");
    } catch (e) {
      toast(`Couldn't check ${LABEL[name]}: ` + errText(e), "bad");
    }
  }

  return { el, check };
}
