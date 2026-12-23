// Client-side dashboard state + rendering glue.
//
// dash-wasm (compiled Rust) owns state and SQL generation; ggsql-wasm executes
// SQL against registered extracts and draws SVG / HTML tables in the browser.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function sanitizeTableName(model) {
  return "dash_cache_" + model.replace(/[^A-Za-z0-9_]/g, "_");
}

function csvCell(value) {
  const text = value == null ? "" : String(value);
  if (/[",\n\r]/.test(text)) {
    return '"' + text.replaceAll('"', '""') + '"';
  }
  return text;
}

function toCsv(columns, rows) {
  const lines = [columns.map(csvCell).join(",")];
  for (const row of rows) {
    lines.push(row.map(csvCell).join(","));
  }
  return lines.join("\n") + "\n";
}

// ggsql-wasm caps execute_sql at 100 rows per call. Page through larger
// results so plot marks (one per row) and click/highlight lookups see every
// row.
function queryAllRows(ctx, sql, pageSize = 100) {
  const baseSql = String(sql).replace(/;\s*$/, "");
  const first = JSON.parse(ctx.execute_sql(baseSql));
  let rows = first.rows || [];
  const columns = first.columns || [];
  const total = Number.isFinite(Number(first.total_rows))
    ? Number(first.total_rows)
    : rows.length;
  let pages = 0;
  while (rows.length < total && pages < 10000) {
    const pageSql = `SELECT * FROM (${baseSql}) AS "_dash_page" LIMIT ${pageSize} OFFSET ${rows.length}`;
    const page = JSON.parse(ctx.execute_sql(pageSql));
    if (!page.rows || page.rows.length === 0) break;
    rows = rows.concat(page.rows);
    pages += 1;
  }
  return { columns, rows };
}

export function formatMetric(raw, format) {
  const text = raw == null ? "" : String(raw).trim();
  if (text === "" || text.toLowerCase() === "null") return "—";
  const value = Number(text);
  if (!Number.isFinite(value)) return text;
  const withCommas = (number, digits) =>
    number.toLocaleString("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  switch (format) {
    case "usd":
    case "currency": {
      const sign = value < 0 ? "-" : "";
      const abs = Math.abs(value);
      const digits = Math.abs(abs - Math.trunc(abs)) < 1e-9 ? 0 : 2;
      return `${sign}$${withCommas(abs, digits)}`;
    }
    case "int":
      return `${value < 0 ? "-" : ""}${withCommas(Math.abs(value), 0)}`;
    case "percent":
      return `${(value * 100).toFixed(1)}%`;
    default:
      return text;
  }
}

/** Wrap a raw dash-wasm instance into a JSON request function. */
export function createWasmCaller(wasm) {
  return function call(request) {
    const bytes = encoder.encode(JSON.stringify(request));
    const ptr = wasm.dash_alloc(bytes.length);
    new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
    const packed = wasm.dash_call(ptr, bytes.length);
    const responsePtr = Number(packed & 0xffffffffn);
    const responseLen = Number(packed >> 32n);
    const text = decoder.decode(
      new Uint8Array(wasm.memory.buffer, responsePtr, responseLen),
    );
    const response = JSON.parse(text);
    if (!response.ok) {
      throw new Error(response.error || "dash-wasm request failed");
    }
    return response;
  };
}

export class ClientDashboard {
  constructor({ wasm, ggsqlContext, dashboard, extracts = {} }) {
    this.call = typeof wasm === "function" ? wasm : createWasmCaller(wasm);
    this.ctx = ggsqlContext;
    this.dashboard = dashboard;
    this.extracts = extracts;
    this.cacheTables = Object.fromEntries(
      Object.keys(extracts).map((model) => [model, sanitizeTableName(model)]),
    );
    this.call({ op: "init", dashboard });
    for (const [model, extract] of Object.entries(extracts)) {
      const csv = toCsv(extract.columns, extract.rows);
      this.ctx.register_csv(this.cacheTables[model], encoder.encode(csv));
    }
  }

  setParam(name, value) {
    this.call({ op: "set_param", name, value });
  }

  setSelection(name, columns, rows) {
    this.call({ op: "set_selection", name, columns, rows });
  }

  setSelectionRange(name, dimension, min, max) {
    this.call({ op: "set_selection_range", name, dimension, min, max });
  }

  clearSelection(name) {
    this.call({ op: "clear_selection", name });
  }

  clearSelections() {
    this.call({ op: "clear_selections" });
  }

  /** Current parameters and selections (`{params, selections}`). */
  getState() {
    const response = this.call({ op: "state" });
    return { params: response.params || {}, selections: response.selections || {} };
  }

  componentQuery(componentId) {
    return this.call({
      op: "component_query",
      component_id: componentId,
      cache_tables: this.cacheTables,
    });
  }

  sqlForComponent(componentId) {
    return this.componentQuery(componentId).sql;
  }

  /** Rows behind a component query, using the query's SQL part. */
  plotData(componentId) {
    const query = this.componentQuery(componentId);
    if (!query.data_sql) return null;
    return queryAllRows(this.ctx, query.data_sql);
  }

  sqlForMetric(metricName) {
    return this.call({
      op: "metric_query",
      metric_name: metricName,
      cache_tables: this.cacheTables,
    }).sql;
  }

  renderPlotWithData(componentId, width = 900, height = 420) {
    const query = this.componentQuery(componentId);
    const spec = this.ctx.execute(query.sql);
    let svg;
    try {
      svg = spec.toSvg(width, height, `${componentId}-`).svg;
    } finally {
      spec.free?.();
    }
    let data = null;
    if (query.data_sql) {
      try {
        data = queryAllRows(this.ctx, query.data_sql);
      } catch (error) {
        console.error("could not read plot data", error);
      }
    }
    return { svg, data };
  }

  renderPlot(componentId, width = 900, height = 420) {
    return this.renderPlotWithData(componentId, width, height).svg;
  }

  renderTable(componentId) {
    const spec = this.ctx.execute(this.sqlForComponent(componentId));
    try {
      return spec.html;
    } finally {
      spec.free?.();
    }
  }

  renderMetric(metricName, format = undefined) {
    const result = JSON.parse(this.ctx.execute_sql(this.sqlForMetric(metricName)));
    const raw = result.rows?.[0]?.[0] ?? "";
    return formatMetric(raw, format);
  }
}

function readJsonScript(doc, id, fallback = {}) {
  const element = doc.getElementById(id);
  if (!element) return fallback;
  try {
    return JSON.parse(element.textContent || "{}");
  } catch {
    return fallback;
  }
}

function valueText(value) {
  return value == null ? "" : String(value);
}

function toNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function compareValues(a, b) {
  const na = toNumber(a);
  const nb = toNumber(b);
  if (na !== null && nb !== null) return na - nb;
  const sa = valueText(a);
  const sb = valueText(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function rowMatchesState(state, row, columns) {
  if (!state || state.kind === "none") return false;
  if (state.kind === "tuples") {
    const indices = (state.columns || []).map((column) => columns.indexOf(column));
    if (indices.some((index) => index < 0)) return false;
    return (state.rows || []).some((selected) =>
      selected.every((value, index) => valueText(value) === valueText(row[indices[index]])),
    );
  }
  if (state.kind === "range") {
    const index = columns.indexOf(state.dimension);
    if (index < 0) return false;
    const value = row[index];
    if (state.min != null && compareValues(value, state.min) < 0) return false;
    if (state.max != null && compareValues(value, state.max) > 0) return false;
    return true;
  }
  return false;
}

function selectionStateLabel(name, state) {
  if (!state || state.kind === "none") return "";
  if (state.kind === "tuples") {
    const rows = (state.rows || []).map((row) => row.map(valueText).join(" / "));
    return `${name}: ${rows.join(", ")}`;
  }
  if (state.kind === "range") {
    const min = state.min == null ? "…" : valueText(state.min);
    const max = state.max == null ? "…" : valueText(state.max);
    return `${name}: ${min} – ${max}`;
  }
  return name;
}

function renderChips(doc, state, onClear) {
  const host = doc.querySelector("[data-selection-chips]");
  if (!host) return;
  host.textContent = "";
  for (const [name, value] of Object.entries(state?.selections || {})) {
    if (!value || value.kind === "none") continue;
    const chip = doc.createElement("span");
    chip.className = "dash-chip";
    chip.dataset.selectionChip = name;
    chip.appendChild(doc.createTextNode(selectionStateLabel(name, value)));
    const remove = doc.createElement("button");
    remove.type = "button";
    remove.dataset.clearSelection = name;
    remove.setAttribute("aria-label", `Remove ${name} selection`);
    remove.textContent = "×";
    chip.appendChild(remove);
    host.appendChild(chip);
  }
}

function selectionPayload(def, data, rowIndices) {
  const dims = Array.isArray(def.dimensions) ? def.dimensions : [];
  const columnIndices = dims.map((dimension) => data.columns.indexOf(dimension));
  if (columnIndices.length === 0 || columnIndices.some((index) => index < 0)) return null;
  const rows = [];
  const seen = new Set();
  for (const rowIndex of rowIndices) {
    const row = data.rows[rowIndex];
    if (!row) continue;
    const values = columnIndices.map((index) => row[index]);
    const key = JSON.stringify(values.map(valueText));
    if (!seen.has(key)) {
      seen.add(key);
      rows.push(values);
    }
  }
  if (rows.length === 0) return null;
  if (dims.length === 1) {
    const numbers = rows.map((row) => toNumber(row[0]));
    if (numbers.every((value) => value !== null)) {
      return {
        kind: "range",
        name: def.name,
        dimension: dims[0],
        min: Math.min(...numbers),
        max: Math.max(...numbers),
      };
    }
  }
  return { kind: "tuples", name: def.name, columns: dims, rows };
}

function ariaLabel(data, row, labelColumns) {
  const columns = labelColumns.length
    ? labelColumns
    : data.columns.slice(0, 3);
  const parts = [];
  for (const column of columns) {
    const index = data.columns.indexOf(column);
    if (index >= 0 && row) parts.push(`${column}: ${valueText(row[index])}`);
  }
  return parts.length ? parts.join(", ") : "mark";
}

function isGridShape(shape) {
  const stroke = (shape.getAttribute("stroke") || "").toLowerCase();
  const fill = (shape.getAttribute("fill") || "").toLowerCase();
  return stroke === "#ffffff" && (fill === "none" || fill === "");
}

/** Attach `data-dash-mark` indices to marks when they map 1:1 to data rows. */
function annotatePlotSvg(container, data, labelColumns) {
  const svg = container.querySelector("svg");
  if (!svg || !data || !Array.isArray(data.rows) || data.rows.length === 0) return false;
  const shapes = [];
  for (const group of svg.querySelectorAll("g[clip-path]")) {
    const children = Array.from(group.children).filter((element) =>
      ["path", "rect", "circle", "polygon", "ellipse", "line"].includes(
        element.tagName.toLowerCase(),
      ),
    );
    if (children.length === 0 || children.every(isGridShape)) continue;
    shapes.push(...children);
  }
  if (shapes.length !== data.rows.length) return false;
  shapes.forEach((shape, index) => {
    shape.setAttribute("data-dash-mark", String(index));
    shape.setAttribute("role", "button");
    shape.setAttribute("tabindex", "0");
    shape.setAttribute("aria-label", ariaLabel(data, data.rows[index], labelColumns));
  });
  return true;
}

function plotLabelColumns(selections, componentId) {
  const columns = [];
  for (const selection of Object.values(selections || {})) {
    if (selection.from !== componentId) continue;
    if (selection.on !== "click" && selection.on !== "brush") continue;
    for (const dimension of selection.dimensions || []) {
      if (!columns.includes(dimension)) columns.push(dimension);
    }
  }
  return columns;
}

/**
 * Wire a [ClientDashboard] to the rendered HTML DOM.
 *
 * Plot marks are annotated from plot data and support click, brush and hover
 * selections; table-cell clicks remain supported. Selection highlights,
 * chips, keyboard activation and the clear button are updated on every
 * rerender. Returns an object with `rerender` and `dispose`.
 */
export function bindDashboardDom(client, doc = document, options = {}) {
  const selections = readJsonScript(doc, "dash-selections");
  const embeddedPlotData = readJsonScript(doc, "dash-plot-data");
  const embeddedState = readJsonScript(doc, "dash-state", { params: {}, selections: {} });
  const plotDataById = new Map(Object.entries(embeddedPlotData || {}));
  let suppressClickUntil = 0;

  function hasClientMethod(name) {
    return typeof client[name] === "function";
  }

  function currentState() {
    if (hasClientMethod("getState")) {
      try {
        const state = client.getState();
        if (state && state.selections) return state;
      } catch {
        // fall through to the embedded/initial state
      }
    }
    return embeddedState;
  }

  function dataFor(componentId) {
    return plotDataById.get(componentId) || null;
  }

  function applyHighlight(state) {
    const defs = Object.entries(selections || {}).filter(
      ([, def]) => def.self === "highlight" && def.on !== "hover",
    );
    for (const container of doc.querySelectorAll('[data-kind="plot"]')) {
      const componentId = container.dataset.component;
      const data = dataFor(componentId);
      if (!data) continue;
      const marks = Array.from(container.querySelectorAll("[data-dash-mark]"));
      for (const mark of marks) mark.classList.remove("dash-selected", "dash-dimmed");
      const active = defs
        .filter(([, def]) => def.from === componentId)
        .map(([name]) => state?.selections?.[name])
        .filter((value) => value && value.kind !== "none");
      if (active.length === 0) continue;
      for (const mark of marks) {
        const row = data.rows[Number(mark.dataset.dashMark)];
        const matched = row && active.some((value) => rowMatchesState(value, row, data.columns));
        mark.classList.add(matched ? "dash-selected" : "dash-dimmed");
      }
    }
  }

  function clearHover() {
    for (const element of doc.querySelectorAll(".dash-hover-match, .dash-hover-dim")) {
      element.classList.remove("dash-hover-match", "dash-hover-dim");
    }
  }

  function applyHover(mark) {
    clearHover();
    const container = mark.closest('[data-kind="plot"]');
    if (!container) return;
    const componentId = container.dataset.component;
    const hoverDef = Object.entries(selections || {}).find(
      ([, def]) => def.from === componentId && def.on === "hover",
    );
    if (!hoverDef) return;
    const [, def] = hoverDef;
    const data = dataFor(componentId);
    const row = data?.rows[Number(mark.dataset.dashMark)];
    if (!data || !row) return;
    const dims = def.dimensions || [];
    const indices = dims.map((dimension) => data.columns.indexOf(dimension));
    if (indices.some((index) => index < 0)) return;
    const target = indices.map((index) => valueText(row[index]));
    for (const other of doc.querySelectorAll('[data-kind="plot"]')) {
      const otherId = other.dataset.component;
      const otherData = dataFor(otherId);
      if (!otherData) continue;
      const otherIndices = dims.map((dimension) => otherData.columns.indexOf(dimension));
      if (otherIndices.some((index) => index < 0)) continue;
      for (const otherMark of other.querySelectorAll("[data-dash-mark]")) {
        const otherRow = otherData.rows[Number(otherMark.dataset.dashMark)];
        const matched =
          otherRow &&
          otherIndices.every((index, k) => valueText(otherRow[index]) === target[k]);
        otherMark.classList.add(matched ? "dash-hover-match" : "dash-hover-dim");
      }
    }
  }

  function renderChrome() {
    const state = currentState();
    renderChips(doc, state, null);
    applyHighlight(state);
  }

  async function commitParam(name, value) {
    if (typeof options.onParam === "function") {
      const handled = await options.onParam(name, value);
      if (handled) return;
    }
    client.setParam(name, value);
    rerender();
  }

  function rerender() {
    for (const element of doc.querySelectorAll('[data-kind="plot"]')) {
      const id = element.dataset.component;
      const width = Number(element.dataset.width || 900);
      const height = Number(element.dataset.height || 420);
      let svg;
      let data = null;
      if (hasClientMethod("renderPlotWithData")) {
        const rendered = client.renderPlotWithData(id, width, height);
        svg = rendered.svg;
        data = rendered.data;
      } else {
        svg = client.renderPlot(id, width, height);
        if (hasClientMethod("plotData")) {
          try {
            data = client.plotData(id);
          } catch {
            data = null;
          }
        }
      }
      element.innerHTML = svg;
      if (data) {
        plotDataById.set(id, data);
        annotatePlotSvg(element, data, plotLabelColumns(selections, id));
      } else {
        plotDataById.delete(id);
      }
    }
    for (const element of doc.querySelectorAll('[data-kind="table"]')) {
      element.innerHTML = client.renderTable(element.dataset.component);
    }
    for (const element of doc.querySelectorAll('[data-kind="metric"]')) {
      const valueElement = element.querySelector("[data-kpi-value]");
      if (valueElement) {
        valueElement.textContent = client.renderMetric(
          element.dataset.metric,
          element.dataset.format || undefined,
        );
      }
    }
    renderChrome();
  }

  function paramValue(target) {
    if (target.matches("select[multiple]")) {
      return Array.from(target.selectedOptions).map((option) => option.value);
    }
    if (target.matches('input[type="checkbox"]')) {
      return target.checked;
    }
    if (target.matches('input[type="number"], input[type="range"]')) {
      return Number(target.value);
    }
    if (target.matches('input[type="date"][data-param-part]')) {
      const container = target.closest(".input-placeholder");
      if (container) {
        return Array.from(container.querySelectorAll('input[type="date"][data-param]')).map(
          (element) => element.value,
        );
      }
    }
    return target.value;
  }

  async function onChange(event) {
    const target = event.target;
    if (target && target.matches && target.matches("select[data-param], input[data-param]")) {
      if (target.matches('input[type="range"]')) {
        const output = target.parentElement?.querySelector("output");
        if (output) output.textContent = target.value;
      }
      await commitParam(target.dataset.param, paramValue(target));
    }
  }

  function dispatchSelection(payload) {
    if (payload.kind === "range") {
      if (hasClientMethod("setSelectionRange")) {
        client.setSelectionRange(payload.name, payload.dimension, payload.min, payload.max);
      } else {
        client.setSelection(payload.name, [payload.dimension], [[payload.min], [payload.max]]);
      }
    } else {
      client.setSelection(payload.name, payload.columns, payload.rows);
    }
    rerender();
  }

  function handleMarkActivation(mark) {
    const container = mark.closest('[data-kind="plot"]');
    if (!container) return;
    const componentId = container.dataset.component;
    const data = dataFor(componentId);
    const rowIndex = Number(mark.dataset.dashMark);
    if (!data || !data.rows[rowIndex]) return;
    for (const [name, def] of Object.entries(selections || {})) {
      if (def.from !== componentId) continue;
      if (def.on !== "click" && def.on !== "brush") continue;
      const payload = selectionPayload({ ...def, name }, data, [rowIndex]);
      if (payload) {
        dispatchSelection(payload);
        return;
      }
    }
  }

  function onClick(event) {
    const target = event.target;
    if (!target || !target.closest) return;
    if (Date.now() < suppressClickUntil) return;
    if (target.closest("[data-clear-selections]")) {
      client.clearSelections();
      rerender();
      return;
    }
    const clearButton = target.closest("[data-clear-selection]");
    if (clearButton) {
      const name = clearButton.dataset.clearSelection;
      if (hasClientMethod("clearSelection")) {
        client.clearSelection(name);
      } else {
        client.clearSelections();
      }
      rerender();
      return;
    }
    const mark = target.closest("[data-dash-mark]");
    if (mark) {
      handleMarkActivation(mark);
      return;
    }
    const cell = target.closest("td");
    const table = cell && cell.closest("table");
    if (!cell || !table) return;
    const headers = Array.from(table.querySelectorAll("thead th")).map((th) =>
      th.textContent.trim(),
    );
    const column = headers[cell.cellIndex];
    if (!column) return;
    const value = cell.textContent.trim();
    for (const [name, selection] of Object.entries(selections)) {
      if (selection.on === "brush" || selection.on === "hover") continue;
      if (Array.isArray(selection.dimensions) && selection.dimensions.includes(column)) {
        client.setSelection(name, [column], [[value]]);
        rerender();
        return;
      }
    }
  }

  function onKeyDown(event) {
    const target = event.target;
    if (!target || !target.matches || !target.matches("[data-dash-mark]")) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    handleMarkActivation(target);
  }

  function onMouseOver(event) {
    const target = event.target;
    const mark = target && target.closest ? target.closest("[data-dash-mark]") : null;
    if (mark) applyHover(mark);
  }

  function onMouseOut(event) {
    const target = event.target;
    const mark = target && target.closest ? target.closest("[data-dash-mark]") : null;
    if (mark) clearHover();
  }

  function onMouseDown(event) {
    if (event.button !== undefined && event.button !== 0) return;
    const target = event.target;
    const container = target && target.closest ? target.closest('[data-kind="plot"]') : null;
    if (!container) return;
    const componentId = container.dataset.component;
    const brushDefs = Object.entries(selections || {}).filter(
      ([, def]) => def.from === componentId && def.on === "brush",
    );
    const data = dataFor(componentId);
    if (brushDefs.length === 0 || !data) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const overlay = doc.createElement("div");
    overlay.className = "dash-brush-rect";
    doc.body.appendChild(overlay);
    const update = (clientX, clientY) => {
      overlay.style.left = `${Math.min(startX, clientX)}px`;
      overlay.style.top = `${Math.min(startY, clientY)}px`;
      overlay.style.width = `${Math.abs(clientX - startX)}px`;
      overlay.style.height = `${Math.abs(clientY - startY)}px`;
    };
    update(startX, startY);
    const move = (moveEvent) => update(moveEvent.clientX, moveEvent.clientY);
    const up = (upEvent) => {
      doc.removeEventListener("mousemove", move);
      doc.removeEventListener("mouseup", up);
      const left = Math.min(startX, upEvent.clientX);
      const right = Math.max(startX, upEvent.clientX);
      const top = Math.min(startY, upEvent.clientY);
      const bottom = Math.max(startY, upEvent.clientY);
      if (right - left < 4 && bottom - top < 4) {
        overlay.remove();
        return;
      }
      suppressClickUntil = Date.now() + 300;
      const selected = [];
      for (const mark of container.querySelectorAll("[data-dash-mark]")) {
        const box = mark.getBoundingClientRect();
        if (box.right >= left && box.left <= right && box.bottom >= top && box.top <= bottom) {
          selected.push(Number(mark.dataset.dashMark));
        }
      }
      overlay.remove();
      if (selected.length === 0) return;
      for (const [name, def] of brushDefs) {
        const payload = selectionPayload({ ...def, name }, data, selected);
        if (payload) {
          dispatchSelection(payload);
          break;
        }
      }
    };
    doc.addEventListener("mousemove", move);
    doc.addEventListener("mouseup", up);
    event.preventDefault?.();
  }

  // Searchable select comboboxes: debounced /api/choices requests with
  // AbortController cancellation of stale keystrokes.
  const comboboxes = new WeakMap();
  const debounceMs = options.debounceMs ?? 200;
  const fetchFn =
    typeof options.fetch === "function"
      ? options.fetch
      : (doc.defaultView?.fetch || fetch).bind(doc.defaultView || globalThis);

  function comboboxFor(input) {
    let state = comboboxes.get(input);
    if (state) return state;
    const container = input.closest("[data-combobox]");
    if (!container) return null;
    state = {
      input,
      container,
      list: container.querySelector(".dash-choices"),
      param: container.dataset.param,
      minChars: Number(container.dataset.minChars || 1),
      limit: Number(container.dataset.limit || 50),
      timer: null,
      controller: null,
      choices: [],
      active: -1,
    };
    comboboxes.set(input, state);
    return state;
  }

  function closeChoices(state) {
    state.list.hidden = true;
    state.list.textContent = "";
    state.input.setAttribute("aria-expanded", "false");
    state.active = -1;
    state.choices = [];
  }

  async function chooseCombo(state, value) {
    state.input.value = value;
    closeChoices(state);
    await commitParam(state.param, value);
  }

  function showChoices(state, choices) {
    state.choices = choices;
    state.active = choices.length ? 0 : -1;
    state.list.textContent = "";
    if (choices.length === 0) {
      const empty = doc.createElement("li");
      empty.className = "dash-choice-empty";
      empty.textContent = "No matches";
      state.list.appendChild(empty);
    } else {
      choices.forEach((choice, index) => {
        const item = doc.createElement("li");
        item.setAttribute("role", "option");
        item.dataset.choice = choice;
        item.textContent = choice;
        item.setAttribute("aria-selected", index === 0 ? "true" : "false");
        state.list.appendChild(item);
      });
    }
    state.list.hidden = false;
    state.input.setAttribute("aria-expanded", "true");
  }

  async function fetchChoices(state, query) {
    if (state.controller) state.controller.abort();
    const controller = new AbortController();
    state.controller = controller;
    try {
      const url =
        "/api/choices?param=" +
        encodeURIComponent(state.param) +
        "&q=" +
        encodeURIComponent(query) +
        "&limit=" +
        state.limit;
      const response = await fetchFn(url, { signal: controller.signal });
      if (!response.ok) return;
      const payload = await response.json();
      if (controller.signal.aborted) return;
      showChoices(state, Array.isArray(payload.choices) ? payload.choices : []);
    } catch (error) {
      if (error && error.name !== "AbortError") console.error(error);
    }
  }

  function onSearchInput(event) {
    const input = event.target;
    if (!input || !input.matches || !input.matches("[data-search-input]")) return;
    const state = comboboxFor(input);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    const query = input.value.trim();
    if (query.length < state.minChars) {
      closeChoices(state);
      return;
    }
    state.timer = setTimeout(() => fetchChoices(state, query), debounceMs);
  }

  function onSearchFocus(event) {
    const input = event.target;
    if (!input || !input.matches || !input.matches("[data-search-input]")) return;
    const state = comboboxFor(input);
    if (!state) return;
    const query = input.value.trim();
    if (query.length >= state.minChars) fetchChoices(state, query);
  }

  function onSearchKeyDown(event) {
    const input = event.target;
    if (!input || !input.matches || !input.matches("[data-search-input]")) return;
    const state = comboboxFor(input);
    if (!state || state.list.hidden) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (state.choices.length === 0) return;
      const count = state.choices.length;
      state.active =
        event.key === "ArrowDown"
          ? (state.active + 1) % count
          : (state.active - 1 + count) % count;
      Array.from(state.list.querySelectorAll('li[role="option"]')).forEach((item, index) => {
        item.setAttribute("aria-selected", index === state.active ? "true" : "false");
        if (index === state.active) item.scrollIntoView?.({ block: "nearest" });
      });
    } else if (event.key === "Enter") {
      if (state.active >= 0 && state.choices[state.active] !== undefined) {
        event.preventDefault();
        chooseCombo(state, state.choices[state.active]);
      }
    } else if (event.key === "Escape") {
      closeChoices(state);
    }
  }

  function onSearchClick(event) {
    const target = event.target;
    if (!target || !target.closest) return;
    const option = target.closest('.dash-choices li[role="option"]');
    if (option) {
      const container = option.closest("[data-combobox]");
      const input = container && container.querySelector("[data-search-input]");
      const state = input && comboboxFor(input);
      if (state) chooseCombo(state, option.dataset.choice);
      return;
    }
    if (!target.closest("[data-combobox]")) {
      for (const input of doc.querySelectorAll("[data-search-input]")) {
        const state = comboboxFor(input);
        if (state) closeChoices(state);
      }
    }
  }

  doc.addEventListener("change", onChange);
  doc.addEventListener("click", onClick);
  doc.addEventListener("keydown", onKeyDown);
  doc.addEventListener("mouseover", onMouseOver);
  doc.addEventListener("mouseout", onMouseOut);
  doc.addEventListener("mousedown", onMouseDown);
  doc.addEventListener("input", onSearchInput);
  doc.addEventListener("focusin", onSearchFocus);
  doc.addEventListener("keydown", onSearchKeyDown);
  doc.addEventListener("click", onSearchClick);
  renderChrome();

  return {
    rerender,
    dispose() {
      doc.removeEventListener("change", onChange);
      doc.removeEventListener("click", onClick);
      doc.removeEventListener("keydown", onKeyDown);
      doc.removeEventListener("mouseover", onMouseOver);
      doc.removeEventListener("mouseout", onMouseOut);
      doc.removeEventListener("mousedown", onMouseDown);
      doc.removeEventListener("input", onSearchInput);
      doc.removeEventListener("focusin", onSearchFocus);
      doc.removeEventListener("keydown", onSearchKeyDown);
      doc.removeEventListener("click", onSearchClick);
    },
  };
}
