/** @file Inspects published revisions, file differences and the receiver’s own aggregates. */
function configNav(config) {
  const tab = params.get("tab") || "files";
  const views = [
    ["files", "Files"],
    ["changes", `Changes · ${config.changes.length}`],
    ["history", `History · ${config.history.length}`],
  ];
  return `<div class="tabs">
  ${views.map(([key, label]) => `<a href="${path(view, { tab: key, file: null })}" ${tab === key ? 'aria-current="page"' : ""}>${label}</a>`).join("")}
  <a href="#investigate?group=types">Message types ↗</a></div>`;
}
function configHistory(config) {
  const neighbors = (r) =>
    linkTo("overview", {
      start: r.timestamp - 1800000,
      end: r.timestamp + 1800000,
    });
  return table(
    ["Revision", "Published · UTC", "Parent", "Note", "Activity"],
    config.history.map((r) => [
      `<a href="${linkTo(view, { revision: r.revision })}">Revision ${r.revision} ↗</a>`,
      stamp(r.timestamp, 3),
      r.parent
        ? `<a href="${linkTo(view, { revision: r.revision, tab: "changes", compare: r.parent })}">Diff from ${r.parent}</a>`
        : "—",
      escapeHTML(r.note || "—"),
      `<a href="${neighbors(r)}">±30 min</a>`,
    ]),
    "No published revisions.",
    "historyTable",
  );
}
function signatureFile(file) {
  let signature;
  try {
    signature = JSON.parse(file.text);
  } catch {
    return "";
  }
  if (!signature?.type) return "";
  const key = file.name.replace(/\.json$/, "");
  const type = signature.messageType;
  const messages = type
    ? `<a href="${messageResults(typeFilter(type))}">Messages of this type ↗</a>`
    : "";
  return `<div class="signatureFile">${facts(signatureRows(signature))}
    <div class="fileLinks"><a href="${linkTo("alerts", { signature: key })}">Alerts for this signature ↗</a>
    ${messages}</div></div>`;
}
function configFiles(config) {
  const groups = [
    ["signatures", "Signatures"],
    ["norms", "Norms"],
    ["rules", "Rules"],
  ];
  const files = groups.flatMap(([folder]) =>
    config[folder].map((file) => ({
      ...file,
      folder,
      path: `${folder}/${file.name}`,
    })),
  );
  const selected = params.get("file") || files[0]?.path;
  const file = files.find((f) => f.path === selected);
  const tree = groups
    .map(
      ([
        folder,
        label,
      ]) => `<section><h2>${label} · ${config[folder].length}</h2>
     ${files
       .filter((f) => f.folder === folder)
       .map(
         (f) => `<a href="${path(view, { file: f.path })}"
        ${f === file ? 'aria-current="true"' : ""}>${escapeHTML(f.name)}</a>`,
       )
       .join("")}</section>`,
    )
    .join("");
  const source = file
    ? `<h2>${escapeHTML(file.path)}</h2>
     ${file.folder === "signatures" ? signatureFile(file) : ""}
     <pre>${escapeHTML(file.text)}</pre>`
    : `<p class="noData">${files.length ? "File not in this revision." : "No files in this revision."}</p>`;
  return `<div class="fileBrowser"><aside>${tree}</aside><section class="fileSource">${source}</section></div>`;
}
function changes(config) {
  if (!config.changes.length) {
    return '<p class="noData">No changes between the selected revisions.</p>';
  }
  return config.changes
    .map(({ name, status, lines }) => {
      const markup = lines
        .map((line) => {
          const kind = line.startsWith("+")
            ? "added"
            : line.startsWith("-")
              ? "removed"
              : line.startsWith("@@")
                ? "chunk"
                : "";
          return `<span class="${kind}">${escapeHTML(line.replace(/\n$/, ""))}</span>`;
        })
        .join("");
      return `<details class="fileDiff" open><summary>${escapeHTML(name)} · ${escapeHTML(status)}</summary><pre>${markup}</pre></details>`;
    })
    .join("");
}
function revisionControls(config, compare) {
  const { history, selected } = config;
  const options = history.map((r) => [r.revision, `Revision ${r.revision}`]);
  const selection = history.find((r) => r.revision === selected);
  const serving = deployment.serving;
  const current =
    serving &&
    String(serving) !== selected &&
    history.some((r) => r.revision === String(serving));
  const compareNow = current
    ? `<a href="${linkTo(view, { tab: "changes", compare: selected, revision: serving })}">Compare with serving revision ${escapeHTML(serving)} ↗</a>`
    : "";
  const choices = compare
    ? selectMenu(
        "compare",
        "Compare from",
        [["", "Parent revision"], ...options],
        config.compare || "",
      )
    : "";
  return `<form class="revisionControls">
    ${choices}${selectMenu("revision", compare ? "To" : "Viewing", options, selected)}
    <button class="go">View</button>
    <span>Published ${stamp(selection.timestamp, 3)}</span>${compareNow}
  </form>${selection.note ? `<p class="revisionNote">${escapeHTML(selection.note)}</p>` : ""}`;
}
function reloadNotice(message) {
  if (!message) return "";
  const reason = message.split(/: |\n/, 1)[0];
  const summary =
    reason && reason.length <= 100 ? ` · ${escapeHTML(reason)}` : "";
  return `<details class="source reloadNotice"><summary><strong>Update failed</strong>${summary}</summary><pre>${escapeHTML(message)}</pre></details>`;
}
function configuration(config) {
  const tab = params.get("tab") || "files";
  const { mode, revision, serving, reloadFailure: reload } = deployment;
  const revisionState =
    revision && String(revision) === String(serving)
      ? `Published and serving revision ${escapeHTML(revision)}`
      : [
          revision
            ? `Published revision ${escapeHTML(revision)}`
            : "Published revision unknown",
          serving
            ? `Serving revision ${escapeHTML(serving)}`
            : "Serving status unavailable",
        ].join(" · ");
  const headingLine = heading(
    "Configuration",
    [
      mode ? `<span class="mode">${escapeHTML(mode)}</span>` : "Mode unknown",
      revisionState,
    ].join(" · "),
  );
  const failure = reloadNotice(reload);
  if (!config.selected) {
    return (
      headingLine +
      failure +
      '<p class="noData">No published configuration available.</p>'
    );
  }
  const content =
    tab === "history"
      ? configHistory(config)
      : revisionControls(config, tab === "changes") +
        (tab === "changes" ? changes(config) : configFiles(config));
  return headingLine + failure + configNav(config) + content;
}
main.addEventListener("submit", (e) => {
  if (!e.target.matches(".revisionControls")) return;
  e.preventDefault();
  go(
    path(view, {
      file: null,
      compare: null,
      ...Object.fromEntries(new FormData(e.target)),
    }),
  );
});

function telemetry(data) {
  const { traces, metrics, lastReceived } = data;
  const q = params.get("q") || "";
  const exact = (value) =>
    `<span class="measurement" title="${escapeHTML(value)}">${value.toLocaleString("en-US", { maximumSignificantDigits: 9 })}</span>`;
  const measurement = ({ value, unit }) => {
    const factor = { s: 1000, us: 0.001, ns: 0.000001 };
    const ms = Object.hasOwn(factor, unit) ? value * factor[unit] : null;
    return (
      exact(value) +
      (ms !== null ? `<div class="detail">${countText(ms)} ms</div>` : "")
    );
  };
  const spans = data.spans.filter((s) => match(s.name, q));
  const measurements = data.measurements.filter((m) =>
    match(`${m.name} ${m.unit}`, q),
  );
  const sort = params.get("sort") || "meanMs";
  if (sort === "name") spans.sort((a, b) => a.name.localeCompare(b.name));
  else spans.sort((a, b) => b[sort] - a[sort]);
  const largest = Math.max(0, ...spans.map((s) => s.meanMs));
  const durationBar = (value) =>
    `<span class="meanDuration" style="--duration:${pc(largest ? value / largest : 0)}">${exact(value)}</span>`;
  const choices = [
    ["meanMs", "Mean duration"],
    ["count", "Count"],
    ["name", "Name"],
  ];
  const latest = lastReceived
    ? `Last received ${stamp(lastReceived)}`
    : "No data received";
  return (
    heading("Telemetry", latest) +
    `<div class="telemetryTotals">OpenTelemetry · ${plural(traces, "span")} · ${plural(metrics, "metric point")} since receiver start</div>
    <form role="search" class="filters">${searchBox("Span, metric or unit")}${selectMenu("sort", "Order spans by", choices, sort)}${buttons()}</form>
    <div class="columns">
      <section>${sectionTitle("Spans")}<p class="tableMeta">Mean duration per operation since receiver start</p>${table(
        ["Operation", "Count", "Mean (ms)"],
        spans.map((s) => [
          formatText(s.name, q),
          countText(s.count),
          durationBar(s.meanMs),
        ]),
        q ? "No matching spans." : "No spans received.",
        "spanTable",
      )}</section>
      <section>${sectionTitle("Latest measurements")}<p class="tableMeta">Latest received value for each metric and label set</p>${table(
        ["Metric", "Value", "Unit"],
        measurements.map((m) => [
          formatText(m.name, q),
          measurement(m),
          formatText(m.unit, q),
        ]),
        q ? "No matching measurements." : "No measurements received.",
        "metricTable",
      )}</section>
    </div>`
  );
}
