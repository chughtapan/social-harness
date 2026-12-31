/** @file Routes shareable operator views and reads the records for the active selection. */
let controller;
let readerSnapshot;
let deployment = {};
let firstView = true;

async function read(endpoint, args, signal) {
  const response = await fetch(
    `/api/${endpoint}?${new URLSearchParams(args)}`,
    { signal },
  );
  if (!response.ok) {
    if ([400, 404, 503].includes(response.status)) {
      throw new Error(await response.text());
    }
    throw new Error(`Request failed (${response.status}).`);
  }
  return response.json();
}
function statusLine() {
  const { name, revision, serving, reloadFailure, status } = deployment;
  const changed = revision && serving && String(revision) !== String(serving);
  const notice = reloadFailure
    ? "Configuration update failed"
    : changed
      ? "Published and serving revisions differ"
      : status;
  const issue =
    notice && view !== "configuration"
      ? `<a href="#configuration"><strong>${escapeHTML(notice)}</strong></a>`
      : "";
  return `<b>${escapeHTML(name)}</b><span class="host">${escapeHTML(location.host)}</span>${issue}`;
}

async function investigation(get) {
  const evidence = await get("view/alert", {
    ...pickParams(["event", "id"]),
    offset: params.get("part") || 0,
  });
  const rows = evidence.window?.items || [];
  const pick = rows.find((row) => row.event === params.get("pick"));
  // Bound the number of full conversations downloaded for a large alert.
  const ids = new Set([evidence.id]);
  if (pick) ids.add(pick.id);
  for (const { id } of rows) {
    if (ids.size >= 8) break;
    ids.add(id);
  }
  const chats = await Promise.all(
    [...ids].map((id) => get("conversation", { id })),
  );
  return { chats, evidence };
}
async function loadSelection(get) {
  if (view === "alerts" && params.has("event")) return investigation(get);
  if (["investigate", "alerts"].includes(view) && params.has("id")) {
    const ids = new Set([params.get("id")]);
    if (params.get("pair")) ids.add(params.get("pair"));
    return {
      chats: await Promise.all(
        [...ids].map((id) => get("conversation", { id })),
      ),
    };
  }
  const range = intervalFor(params);
  const paging = pickParams(["offset", "through"]);
  const compare =
    params.get("compare") === "previous" && range.start && range.end;
  const previous =
    compare && 2 * range.start >= range.end
      ? { start: 2 * range.start - range.end, end: Number(range.start) }
      : null;
  async function results(endpoint, filters) {
    const [data, before] = await Promise.all([
      get(endpoint, { ...filters, ...range, ...paging }),
      previous ? get(endpoint, { ...filters, ...previous, prior: 1 }) : null,
    ]);
    return { data, before, previous };
  }
  switch (view) {
    case "overview":
      return results("view/summary", { home: 1 });
    case "configuration":
      return {
        data: await get("view/configuration", {
          ...pickParams(["revision", "compare"]),
        }),
      };
    case "telemetry":
      return { data: await get("telemetry") };
    case "alerts":
      return results(
        "view/alerts",
        pickParams(["group", "signature", "q", "conversation"]),
      );
    default: {
      const group = resultGroup();
      const args = { ...pickParams(QUERY_FIELDS), group };
      if (group === "events") args.event = params.get("eventType") || "";
      return results("view/explore", args);
    }
  }
}
function restoreFilters() {
  params.delete("source");
  const old = params.get("filter");
  if (!old) return;
  if (Object.hasOwn(RESULT_LABELS, old)) params.set("result", old);
  if (old === "monitoring.type-inference-run") params.set("run", "recorded");
  if (old === "monitoring.alert") params.set("alerts", "yes");
  params.delete("filter");
}
function route() {
  const [key, query] = location.hash.slice(1).split("?");
  params = new URLSearchParams(query);
  restoreFilters();
  view = Object.hasOwn(PAGES, key) ? key : "overview";
  if (key === "conversations" || key === "explore") {
    view = "investigate";
    if (key === "conversations") {
      params.delete("group");
    } else if (!params.get("group")) {
      params.set("group", "messages");
    }
    history.replaceState(history.state, "", path(view));
  }
  listLinks[view] = listUrl();
  const links = [];
  const system = [];
  for (const [key, page] of Object.entries(PAGES)) {
    const link = `<a href="${listLinks[key] || `#${key}`}" ${view === key ? 'aria-current="page"' : ""}>${icon(page.icon)}${page.title}</a>`;
    (page.system ? system : links).push(link);
  }
  $("nav").innerHTML =
    links.join("") +
    `<details class="moreNav"><summary>System ${icon("down")}</summary><div>${system.join("")}</div></details>`;
  tx = null;
  points = [];
  drag = null;
  const paused =
    params.has("id") || params.has("event") || view === "configuration";
  $("#live").disabled = paused;
  $(".live").title = paused
    ? "Live refresh pauses while inspecting a record"
    : "Refresh every 15 seconds";
  document.title = `${PAGES[view].title} · Social Harness`;
}
function display({ data, chats, evidence, before, previous }, refresh) {
  if (refresh) rememberPlace();
  hideToolHint();
  tx = null;
  points = [];
  drag = null;
  const trace = chats ? collectTrace(chats) : null;
  main.innerHTML = trace
    ? conversation(trace, evidence)
    : { overview, configuration, alerts, investigate, telemetry }[view](
        data,
        before,
        previous,
      );
  if (!refresh) {
    if (!firstView) main.focus({ preventScroll: true });
    firstView = false;
    window.scrollTo(0, 0);
  }
  if (trace) locateMessage(trace, evidence);
  if (view === "overview") connectHistogram(data);
  restorePlace();
  const title = $("h1")?.textContent || PAGES[view].title;
  const titles = [title, deployment.name, location.host];
  if (view === "investigate" && !trace) {
    titles.unshift(RESULT_GROUPS[resultGroup()].title);
  }
  if (evidence) titles.unshift(`Alert ${evidence.event}`);
  document.title = titles.join(" · ");
  $("#feedback").textContent = `${document.title} loaded`;
}
async function render(refresh = false) {
  clearTimeout(savingReader);
  controller?.abort();
  controller = new AbortController();
  const { signal } = controller;
  if (!refresh) route();
  main.setAttribute("aria-busy", "true");
  const get = (url, args = {}) => read(url, args, signal);
  const timer = setTimeout(() => {
    if (!refresh) main.textContent = "Loading…";
  }, 250);
  try {
    // Selecting an event or shifting the clock keeps one inspected record stable until Refresh.
    const key =
      params.has("id") || (view === "alerts" && params.has("event"))
        ? JSON.stringify([
            view,
            params.get("id"),
            params.get("pair"),
            ...(view === "alerts"
              ? [params.get("event"), params.get("part"), params.get("pick")]
              : []),
          ])
        : null;
    if (!refresh && key && key === readerSnapshot?.key) {
      display(readerSnapshot.selection, false);
      return;
    }
    const [status, selection] = await Promise.all([
      get("deployment").catch(() => null),
      loadSelection(get),
    ]);
    if (signal.aborted) return;
    deployment = status || { name: "Deployment status unavailable" };
    $("#deployment").innerHTML = statusLine();
    display(selection, refresh);
    readerSnapshot = key ? { key, selection } : null;
    $("#updated").removeAttribute("role");
    $("#updated").textContent =
      `Updated ${new Date().toISOString().slice(11, 19)} UTC`;
  } catch (error) {
    if (signal.aborted) return;
    if (refresh && $("main h1") && !$("main [role=alert]")) {
      $("#updated").setAttribute("role", "alert");
      $("#updated").textContent = "Refresh failed · showing previous data";
      $("#feedback").textContent = error.message;
      return;
    }
    $("#updated").textContent = "Unavailable";
    main.innerHTML =
      heading(`Unable to load ${PAGES[view].title.toLowerCase()}`) +
      `<p role="alert">${escapeHTML(error.message)} <a href="#${view}">Clear selection</a> or use Refresh to retry.</p>`;
  } finally {
    clearTimeout(timer);
    if (!signal.aborted) main.removeAttribute("aria-busy");
  }
}
$(".skip").addEventListener("click", (e) => {
  e.preventDefault();
  main.focus();
});
$("#refresh").addEventListener("click", () => {
  rememberReader();
  render(true);
});
$("#share").addEventListener("click", async () => {
  try {
    rememberReader();
    const url = new URL(location.href);
    url.username = url.password = url.search = "";
    await navigator.clipboard.writeText(url.href);
    $("#share").textContent = "Copied";
    $("#feedback").textContent = "Link copied";
    setTimeout(() => ($("#share").textContent = "Copy link"), 1800);
  } catch {
    $("#feedback").textContent = $("#share").textContent =
      "Copy the address bar";
  }
});
window.addEventListener("hashchange", () => render());
setInterval(() => {
  if (
    !$("#live").checked ||
    $("#live").disabled ||
    document.hidden ||
    main.hasAttribute("aria-busy")
  ) {
    return;
  }
  if (
    (main === document.activeElement ||
      !main.contains(document.activeElement)) &&
    !$("main details[open]:not(.breakdown),form.filters.pending") &&
    !$("main .hovered")
  ) {
    render(true);
  }
}, 15000);
render();
