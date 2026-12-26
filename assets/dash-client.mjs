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
function queryAllRows(ctx, sql, pageSize = 100, maxRows = null) {
  const baseSql = String(sql).replace(/;\s*$/, "");
  const first = JSON.parse(ctx.execute_sql(baseSql));
  let rows = first.rows || [];
  const columns = first.columns || [];
  const total = Number.isFinite(Number(first.total_rows))
    ? Number(first.total_rows)
    : rows.length;
  if (maxRows !== null && total > maxRows) {
    throw new Error(
      `Data export exceeds the ${maxRows} row limit; narrow filters or raise export.max_rows`,
    );
  }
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

function parseNumberFormatSpec(format) {
  if (typeof format !== "string") return null;
  const spec = format.trim();
  if (!spec) return null;
  const match = /^([^0-9.,#+%]*)(\+)?(0)?(,)?(?:\.(\d+))?([fd%])$/.exec(spec);
  if (!match) return null;
  const precision = match[5] !== undefined ? Number(match[5]) : null;
  if (precision !== null && precision > 6) return null;
  return {
    prefix: match[1],
    grouping: Boolean(match[4]),
    precision,
    kind: match[6],
  };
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
    default: {
      const spec = parseNumberFormatSpec(format);
      if (!spec) return text;
      const digits = spec.precision ?? (spec.kind === "f" ? 2 : spec.kind === "%" ? 1 : 0);
      const scaled = spec.kind === "%" ? value * 100 : value;
      const abs = Math.abs(scaled);
      const number = spec.grouping ? withCommas(abs, digits) : abs.toFixed(digits);
      const negative = scaled < 0 && /[1-9]/.test(number);
      return `${negative ? "-" : ""}${spec.prefix}${number}${spec.kind === "%" ? "%" : ""}`;
    }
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

  setParam(name, value, mode = "replace") {
    this.call({ op: "set_param", name, value, mode });
  }

  resetParams() {
    this.call({ op: "reset_params" });
  }

  applyAction(action) {
    this.call({ op: "action", action });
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

  renderMetricRaw(metricName) {
    const result = JSON.parse(this.ctx.execute_sql(this.sqlForMetric(metricName)));
    return result.rows?.[0]?.[0] ?? null;
  }

  /** Rows behind an `.image` component's `areas_model` query. */
  imageAreas(componentId) {
    const response = this.call({
      op: "image_areas",
      component_id: componentId,
      cache_tables: this.cacheTables,
    });
    if (!response.sql) return { columns: [], rows: [] };
    return queryAllRows(this.ctx, response.sql);
  }

  /** SQL plan + result sets for an `.pivot` component. */
  pivotMatrix(componentId) {
    const plan = this.call({
      op: "pivot_query",
      component_id: componentId,
      cache_tables: this.cacheTables,
    });
    const cell = queryAllRows(this.ctx, plan.cell_sql);
    const rowTotals = plan.row_total_sql ? queryAllRows(this.ctx, plan.row_total_sql) : null;
    const colTotals = plan.col_total_sql ? queryAllRows(this.ctx, plan.col_total_sql) : null;
    const grandTotal = plan.grand_total_sql ? queryAllRows(this.ctx, plan.grand_total_sql) : null;
    const subtotals = (plan.subtotal_sql || []).map((entry) => ({
      prefix: entry.prefix,
      result: queryAllRows(this.ctx, entry.sql),
    }));
    return { plan, cell, rowTotals, colTotals, grandTotal, subtotals };
  }

  encodeTable(format, table) {
    const response = this.call({ op: "encode_table", format, table });
    return base64ToBytes(response.bytes_base64);
  }

  exportMaxRows() {
    const setting = this.dashboard && this.dashboard.export;
    if (setting && typeof setting === "object" && setting.max_rows !== undefined) {
      const value = Number(setting.max_rows);
      if (Number.isInteger(value) && value > 0) return value;
    }
    return 100000;
  }

  renderMetric(metricName, format = undefined) {
    return formatMetric(this.renderMetricRaw(metricName), format);
  }
}

function base64ToBytes(text) {
  const binary = atob(text || "");
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function downloadBlob(filename, payload, contentType) {
  const blob = payload instanceof Blob ? payload : new Blob([payload], { type: contentType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function normalizeExportCell(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw);
  if (text === "null" || text === "NULL") return null;
  return text;
}

function numericCell(text) {
  const trimmed = String(text).trim();
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) return null;
  const number = Number(trimmed);
  if (!Number.isFinite(number)) return null;
  if (Number.isInteger(number) && !Number.isSafeInteger(number)) return null;
  return number;
}

function typedMetricValue(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw);
  if (text === "" || text === "null" || text === "NULL") return null;
  if (text === "true") return true;
  if (text === "false") return false;
  const number = numericCell(text);
  return number === null ? text : number;
}

function tableFromQueryResult(result) {
  const columns = result.columns || [];
  const rawRows = result.rows || [];
  const normalized = rawRows.map((row) =>
    columns.map((_, index) => normalizeExportCell(row[index])),
  );
  const kinds = columns.map((_, index) => {
    let kind = null;
    for (const row of normalized) {
      const value = row[index];
      if (value === null) continue;
      if (value === "true" || value === "false") {
        if (kind && kind !== "bool") return "text";
        kind = "bool";
      } else if (numericCell(value) !== null) {
        if (kind && kind !== "number") return "text";
        kind = "number";
      } else {
        return "text";
      }
    }
    return kind || "text";
  });
  const rows = normalized.map((row) =>
    row.map((value, index) => {
      if (value === null) return null;
      if (kinds[index] === "bool") return value === "true";
      if (kinds[index] === "number") return numericCell(value);
      return value;
    }),
  );
  return { columns, rows };
}

function pivotValueName(def) {
  if (def.label && String(def.label).trim() !== "") return String(def.label);
  if (def.column && String(def.column).trim() !== "") return String(def.column);
  return def.agg || "value";
}

function pivotExportTable(plan, model) {
  const rowDims = plan.rows || [];
  const valueDefs = plan.values || [];
  const valueCount = Math.max(1, valueDefs.length);
  const showRows = plan.totals === "rows" || plan.totals === "both";
  const showCols = plan.totals === "columns" || plan.totals === "both";
  const showGrand = plan.totals === "both";
  const emptyValues = Array(valueCount).fill(null);
  const colLabel = (key) => (key === "" ? "—" : key);
  const headers = rowDims.slice();
  for (const colKey of model.colKeys) {
    if (valueDefs.length <= 1) headers.push(colLabel(colKey));
    else for (const def of valueDefs) headers.push(`${colLabel(colKey)} · ${pivotValueName(def)}`);
  }
  if (showRows) {
    if (valueDefs.length <= 1) headers.push("Total");
    else for (const def of valueDefs) headers.push(`Total · ${pivotValueName(def)}`);
  }
  const expand = (values) => {
    const list = values || emptyValues;
    if (valueDefs.length <= 1) return [list[0] ?? null];
    return Array.from({ length: valueDefs.length }, (_, index) => list[index] ?? null);
  };
  const rows = [];
  model.rowKeys.forEach((rk, rowIndex) => {
    const keyText = JSON.stringify(rk);
    const rowValues = model.rowJson.get(keyText) || [];
    const row = rowDims.map((_, index) =>
      index < rowValues.length && rowValues[index] !== undefined ? rowValues[index] : rk[index],
    );
    for (const colKey of model.colKeys) {
      const cellKey = JSON.stringify([rk, colKey]);
      const entries = model.cells.get(cellKey) || null;
      if (entries) row.push(...expand(entries));
      else row.push(...expand(null));
    }
    if (showRows) row.push(...expand(model.rowTotals.get(keyText)));
    rows.push(row);
    if (plan.subtotals && rowDims.length >= 2) {
      const next = model.rowKeys[rowIndex + 1] || null;
      for (let k = rowDims.length - 1; k >= 1; k -= 1) {
        const boundary = !next || rk.slice(0, k).some((part, index) => part !== next[index]);
        if (!boundary) continue;
        const prefixKey = rk.slice(0, k);
        const table = model.subtotals.get(k);
        const subtotal = (table && table.get(JSON.stringify(prefixKey))) || emptyValues;
        const label = `${prefixKey.map((part) => (part === "" ? "—" : part)).join(" / ")} subtotal`;
        const subRow = [label];
        for (let index = 1; index < rowDims.length; index += 1) subRow.push(null);
        for (let index = 0; index < model.colKeys.length; index += 1) subRow.push(...expand(subtotal));
        if (showRows) subRow.push(...expand(subtotal));
        rows.push(subRow);
      }
    }
  });
  if (showCols) {
    const row = ["Total"];
    for (let index = 1; index < rowDims.length; index += 1) row.push(null);
    for (const colKey of model.colKeys) row.push(...expand(model.colTotals.get(colKey)));
    if (showGrand) row.push(...expand(model.grandTotal.length ? model.grandTotal : emptyValues));
    else if (showRows) for (let index = 0; index < valueCount; index += 1) row.push(null);
    rows.push(row);
  }
  return { columns: headers, rows };
}

function rasterizeSvgStringToPng(svg, width, height) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * 2));
      canvas.height = Math.max(1, Math.round(height * 2));
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Could not encode PNG"));
      }, "image/png");
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not rasterise plot SVG"));
    };
    image.src = url;
  });
}

/** Install the offline/hybrid export hook used by the shared export menu. */
export function installDashboardExport(client, doc = document, options = {}) {
  const win = doc.defaultView || window;
  const serverMode = Boolean(options.serverMode);
  function hidePdf() {
    if (serverMode) return;
    for (const item of doc.querySelectorAll('[data-dash-export-format="pdf"]')) {
      const group = item.closest(".dash-export-group");
      item.remove();
      if (group && !group.querySelector(".dash-export-item")) group.remove();
    }
  }
  function findPlot(root, component) {
    let current = root && root.parentElement;
    while (current) {
      const matches = Array.from(current.querySelectorAll('[data-kind="plot"]')).filter(
        (node) => node.getAttribute("data-component") === component,
      );
      if (matches.length === 1) return matches[0];
      current = current.parentElement;
    }
    return null;
  }
  function findFunnel(root, component) {
    let current = root && root.parentElement;
    while (current) {
      const matches = Array.from(current.querySelectorAll('[data-kind="funnel"]')).filter(
        (node) => node.getAttribute("data-component") === component,
      );
      if (matches.length === 1) return matches[0];
      current = current.parentElement;
    }
    return null;
  }
  hidePdf();
  win.dashExportRequest = async function (component, format, context) {
    const root = context && context.root;
    const basename = (root && root.getAttribute("data-dash-export-basename")) || "dashboard-component";
    const kind = (root && root.getAttribute("data-dash-export-kind")) || "plot";
    if (serverMode && format !== "png") {
      const response = await fetch(
        "/api/export?component=" + encodeURIComponent(component) + "&format=" + encodeURIComponent(format),
        { credentials: "same-origin", cache: "no-store" },
      );
      if (!response.ok) throw new Error((await response.text()) || `Export failed (${response.status})`);
      const blob = await response.blob();
      let filename = `${basename}.${format}`;
      const match = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") || "");
      if (match) filename = match[1];
      downloadBlob(filename, blob, blob.type);
      return;
    }
    if (format === "pdf") throw new Error("PDF export is not available offline");
    if (format === "svg" || format === "png") {
      const container = findPlot(root, component);
      if (!container) throw new Error("Plot is not available for export");
      const width = Number(container.getAttribute("data-width") || 900);
      const height = Number(container.getAttribute("data-height") || 420);
      const svg = client.renderPlot(component, width, height);
      if (format === "svg") {
        downloadBlob(`${basename}.svg`, svg, "image/svg+xml;charset=utf-8");
        return;
      }
      const blob = await rasterizeSvgStringToPng(svg, width, height);
      downloadBlob(`${basename}.png`, blob);
      return;
    }
    if (format !== "csv" && format !== "xlsx") throw new Error("Unsupported export format");
    const limit = Number(client.exportMaxRows());
    let table;
    if (kind === "plot" || kind === "table") {
      const query = client.componentQuery(component);
      if (!query.data_sql) throw new Error("No data query for this component");
      const result = queryAllRows(client.ctx, query.data_sql, 100, limit);
      table = tableFromQueryResult(result);
    } else if (kind === "kpi" || kind === "gauge") {
      const metric = (root && root.getAttribute("data-dash-export-metric")) || "";
      if (!metric) throw new Error("Metric name is missing");
      table = {
        columns: ["metric", "value"],
        rows: [[metric, typedMetricValue(client.renderMetricRaw(metric))]],
      };
    } else if (kind === "funnel") {
      const funnel = findFunnel(root, component);
      const stages = funnel
        ? Array.from(funnel.querySelectorAll('[data-kind="funnel-stage"]'))
        : [];
      table = {
        columns: ["stage", "metric", "value"],
        rows: stages.map((stage) => {
          const metric = stage.getAttribute("data-metric") || "";
          const labelNode = stage.querySelector(".dash-funnel-label");
          const label = labelNode ? labelNode.textContent.trim() : metric;
          return [label, metric, typedMetricValue(client.renderMetricRaw(metric))];
        }),
      };
    } else if (kind === "pivot") {
      const matrix = client.pivotMatrix(component);
      const model = buildPivotModel(matrix.plan, matrix);
      table = pivotExportTable(matrix.plan, model);
    } else {
      throw new Error("Data export is not available for this component");
    }
    if ((table.rows || []).length > limit) {
      throw new Error(
        `Data export exceeds the ${limit} row limit; narrow filters or raise export.max_rows`,
      );
    }
    const bytes = client.encodeTable(format, table);
    const type =
      format === "csv" ? "text/csv;charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    downloadBlob(`${basename}.${format}`, bytes, type);
  };
  return { hidePdf };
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

function tuplesFromValues(valuesMap, dims) {
  if (!valuesMap || !Array.isArray(dims) || dims.length === 0) return null;
  const lists = [];
  for (const dim of dims) {
    if (!Object.prototype.hasOwnProperty.call(valuesMap, dim)) return null;
    const raw = valuesMap[dim];
    const items = Array.isArray(raw) ? raw.slice() : [raw];
    if (items.length === 0 || items.some((item) => item === null || item === undefined)) return null;
    lists.push(items);
  }
  let rows = [[]];
  for (const items of lists) {
    const next = [];
    for (const row of rows) {
      for (const item of items) next.push(row.concat([item]));
    }
    rows = next;
  }
  return rows;
}

function parseJsonAttr(element, name, fallback) {
  try {
    const raw = element.dataset ? element.dataset[name] : element.getAttribute(`data-${name}`);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function thresholdColor(name) {
  switch (name) {
    case "ok":
      return "#15803d";
    case "warning":
      return "#b45309";
    case "danger":
      return "#b42318";
    case "accent":
      return "#2563eb";
    default:
      return "#64748b";
  }
}

function openAllowedUrl(url, win) {
  if (typeof url !== "string") return;
  const match = /^(https?:\/\/|mailto:)/i.exec(url.trim());
  if (!match) return;
  (win || window).open(url, "_blank", "noopener,noreferrer");
}

function activateDashTab(tabId, doc) {
  if (!tabId) return;
  const win = doc.defaultView || window;
  if (typeof win.dashActivateTab === "function") {
    win.dashActivateTab(tabId);
    return;
  }
  const button = doc.querySelector(`[data-dash-tab-target="${String(tabId).replace(/"/g, '\\"')}"]`);
  if (button && typeof button.click === "function") button.click();
}

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function pivotMissingText(agg, format) {
  return agg === "sum" || agg === "count" ? formatMetric("0", format) : "—";
}

function pivotValueText(value) {
  return value == null ? "" : String(value);
}

function pivotFormatValue(def, value) {
  if (value === null || value === undefined) return pivotMissingText(def.agg, def.format);
  if (def.agg === "concat") {
    let text = pivotValueText(value);
    if ([...text].length > 200) text = [...text].slice(0, 199).join("") + "…";
    return text;
  }
  return formatMetric(value, def.format);
}

function pivotValuesHtml(values, defs) {
  return defs
    .map((def, index) => {
      const value = values && index < values.length ? values[index] : null;
      return `<span class="dash-pivot-value">${escapeHtml(pivotFormatValue(def, value))}</span>`;
    })
    .join(" · ");
}

function pivotColumnIndex(result, column) {
  return result && Array.isArray(result.columns) ? result.columns.indexOf(column) : -1;
}

function pivotJsonCell(result, column, rowIndex) {
  const index = pivotColumnIndex(result, column);
  if (index < 0 || !result.rows[rowIndex]) return null;
  const raw = result.rows[rowIndex][index];
  if (raw === null || raw === undefined) return null;
  const text = String(raw);
  if (text === "" || text === "NULL" || text === "null") return null;
  const number = Number(text);
  if (text.trim() !== "" && Number.isFinite(number)) return number;
  return text;
}

function pivotSelectionDef(selections, componentId, gesture, available) {
  for (const [name, def] of Object.entries(selections || {})) {
    if (!def || def.from !== componentId || def.on !== gesture) continue;
    const dims = Array.isArray(def.dimensions) ? def.dimensions : [];
    if (dims.length === 0) continue;
    if (dims.every((dim) => available.includes(dim))) return { name, dims };
  }
  return null;
}

function pivotSelectionValues(dims, rowDims, rowValues, colDim, colValue) {
  const map = {};
  for (const dim of dims) {
    const rowIndex = rowDims.indexOf(dim);
    if (rowIndex >= 0) {
      const value = rowValues ? rowValues[rowIndex] : null;
      if (value === null || value === undefined) return null;
      map[dim] = value;
    } else if (dim === colDim) {
      if (colValue === null || colValue === undefined) return null;
      map[dim] = colValue;
    } else {
      return null;
    }
  }
  return JSON.stringify(map);
}

function pivotSelectionButton(selection, valuesJson, inner) {
  if (!selection || !valuesJson) return inner;
  return `<button type="button" class="dash-pivot-click" data-selection="${escapeHtml(selection.name)}" data-values="${escapeHtml(valuesJson)}" aria-pressed="false">${inner}</button>`;
}

function buildPivotModel(plan, data) {
  const rowDims = plan.rows || [];
  const valueDefs = plan.values || [];
  const columns = data.cell.columns || [];
  const colKeys = [];
  const colJson = new Map();
  const rowKeys = [];
  const rowJson = new Map();
  const cells = new Map();
  const rawRows = data.cell.rows || [];
  for (let r = 0; r < rawRows.length; r += 1) {
    const rowValues = rowDims.map((_, index) => pivotJsonCell(data.cell, `r${index}`, r));
    const rowKey = rowValues.map(pivotValueText);
    const rowKeyText = JSON.stringify(rowKey);
    const colValue = pivotJsonCell(data.cell, "c0", r);
    const colKey = pivotValueText(colValue);
    const values = valueDefs.map((_, index) => pivotJsonCell(data.cell, `v${index}`, r));
    if (!colKeys.includes(colKey)) {
      colKeys.push(colKey);
      colJson.set(colKey, colValue);
    }
    if (!rowKeys.some((key) => JSON.stringify(key) === rowKeyText)) {
      rowKeys.push(rowKey);
      rowJson.set(rowKeyText, rowValues);
    }
    cells.set(JSON.stringify([rowKey, colKey]), values);
  }
  colKeys.sort();
  rowKeys.sort((a, b) => {
    const left = JSON.stringify(a);
    const right = JSON.stringify(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const readGrouped = (result, rowCount, withCol) => {
    const byRows = new Map();
    const byCols = new Map();
    if (!result) return { byRows, byCols };
    for (let r = 0; r < (result.rows || []).length; r += 1) {
      const values = valueDefs.map((_, index) => pivotJsonCell(result, `v${index}`, r));
      if (withCol) {
        const colKey = pivotValueText(pivotJsonCell(result, "c0", r));
        byCols.set(colKey, values);
      } else {
        const key = [];
        for (let index = 0; index < rowCount; index += 1) {
          key.push(pivotValueText(pivotJsonCell(result, `r${index}`, r)));
        }
        byRows.set(JSON.stringify(key), values);
      }
    }
    return { byRows, byCols };
  };
  const rowTotals = data.rowTotals ? readGrouped(data.rowTotals, rowDims.length, false).byRows : new Map();
  const colTotals = data.colTotals ? readGrouped(data.colTotals, 0, true).byCols : new Map();
  let grandTotal = [];
  if (data.grandTotal && (data.grandTotal.rows || []).length > 0) {
    grandTotal = valueDefs.map((_, index) => pivotJsonCell(data.grandTotal, `v${index}`, 0));
  }
  const subtotals = new Map();
  for (const entry of data.subtotals || []) {
    subtotals.set(entry.prefix, readGrouped(entry.result, entry.prefix, false).byRows);
  }
  return { colKeys, colJson, rowKeys, rowJson, cells, rowTotals, colTotals, grandTotal, subtotals };
}

function renderPivotTable(plan, model, selections) {
  const rowDims = plan.rows || [];
  const colDim = plan.columns || "";
  const valueDefs = plan.values || [];
  const showRows = plan.totals === "rows" || plan.totals === "both";
  const showCols = plan.totals === "columns" || plan.totals === "both";
  const showGrand = plan.totals === "both";
  const emptyValues = valueDefs.map(() => null);
  const cellAvailable = rowDims.concat([colDim]);
  const bodySelection = pivotSelectionDef(selections, plan.id, "click", cellAvailable);
  const rowSelection = pivotSelectionDef(selections, plan.id, "row_click", rowDims);
  const colSelection = pivotSelectionDef(selections, plan.id, "column_click", [colDim]);

  const columnHeader = model.colKeys
    .map((key) => {
      const inner = key === "" ? "—" : escapeHtml(key);
      const colValue = model.colJson.has(key) ? model.colJson.get(key) : null;
      const values = colSelection
        ? pivotSelectionValues(colSelection.dims, [], [], colDim, colValue)
        : null;
      return `<th scope="col">${pivotSelectionButton(colSelection, values, inner)}</th>`;
    })
    .join("");
  const headerCells = rowDims
    .map((dim) => `<th scope="col" data-row-dim="${escapeHtml(dim)}">${escapeHtml(dim)}</th>`)
    .join("");

  let body = "";
  model.rowKeys.forEach((rowKey, rowIndex) => {
    const rowKeyText = JSON.stringify(rowKey);
    const rowValues = model.rowJson.get(rowKeyText) || [];
    body += "<tr>";
    rowKey.forEach((value, dimIndex) => {
      const inner = value === "" ? "—" : escapeHtml(value);
      const values = rowSelection
        ? pivotSelectionValues(rowSelection.dims, rowDims, rowValues, colDim, null)
        : null;
      body += `<th scope="row" data-row-dim="${escapeHtml(rowDims[dimIndex])}">${pivotSelectionButton(rowSelection, values, inner)}</th>`;
    });
    for (const colKey of model.colKeys) {
      const cellKey = JSON.stringify([rowKey, colKey]);
      const entries = model.cells.has(cellKey) ? model.cells.get(cellKey) : null;
      const values = entries || emptyValues;
      const colValue = model.colJson.has(colKey) ? model.colJson.get(colKey) : null;
      let selectionValues = null;
      if (entries && bodySelection) {
        const combined = pivotSelectionValues(bodySelection.dims, rowDims, rowValues, colDim, colValue);
        if (combined && values.every((value) => value !== null && value !== undefined)) {
          selectionValues = combined;
        }
      }
      const inner = pivotValuesHtml(values, valueDefs);
      const content = pivotSelectionButton(bodySelection, selectionValues, inner);
      const missingClass = entries ? "" : " dash-pivot-missing-cell";
      body += `<td class="dash-pivot-cell${missingClass}">${content}</td>`;
    }
    if (showRows) {
      const values = model.rowTotals.has(rowKeyText) ? model.rowTotals.get(rowKeyText) : emptyValues;
      body += `<td class="dash-pivot-total">${pivotValuesHtml(values, valueDefs)}</td>`;
    }
    body += "</tr>";
    if (plan.subtotals && rowDims.length >= 2) {
      const next = model.rowKeys[rowIndex + 1] || null;
      for (let k = rowDims.length - 1; k >= 1; k -= 1) {
        const boundary = !next || rowKey.slice(0, k).some((part, index) => part !== next[index]);
        if (!boundary) continue;
        const prefixKey = rowKey.slice(0, k);
        const table = model.subtotals.get(k);
        const mapKey = JSON.stringify(prefixKey);
        const values = table && table.has(mapKey) ? table.get(mapKey) : emptyValues;
        const label = `${prefixKey.map((part) => (part === "" ? "—" : part)).join(" / ")} subtotal`;
        body += '<tr class="dash-pivot-subtotal">';
        body += `<th scope="rowgroup" colspan="${k}">${escapeHtml(label)}</th>`;
        for (let index = k; index < rowDims.length; index += 1) body += "<th></th>";
        for (let index = 0; index < model.colKeys.length; index += 1) {
          body += `<td class="dash-pivot-total">${pivotValuesHtml(values, valueDefs)}</td>`;
        }
        if (showRows) {
          body += `<td class="dash-pivot-total">${pivotValuesHtml(values, valueDefs)}</td>`;
        }
        body += "</tr>";
      }
    }
  });
  if (model.rowKeys.length === 0) {
    const colspan = rowDims.length + Math.max(1, model.colKeys.length) + (showRows ? 1 : 0);
    body += `<tr><td colspan="${colspan}" class="dash-pivot-missing">No data</td></tr>`;
  }
  if (showCols) {
    body += '<tr class="dash-pivot-total-row">';
    body += '<th scope="row">Total</th>';
    for (let index = 1; index < rowDims.length; index += 1) body += "<th></th>";
    for (const colKey of model.colKeys) {
      const values = model.colTotals.has(colKey) ? model.colTotals.get(colKey) : emptyValues;
      body += `<td class="dash-pivot-total">${pivotValuesHtml(values, valueDefs)}</td>`;
    }
    if (showGrand) {
      const values = model.grandTotal.length ? model.grandTotal : emptyValues;
      body += `<td class="dash-pivot-total">${pivotValuesHtml(values, valueDefs)}</td>`;
    }
    body += "</tr>";
  }
  return `<table class="dash-pivot-table"><thead><tr>${headerCells}${columnHeader}</tr></thead><tbody>${body}</tbody></table>`;
}

function renderPivotElement(element, matrix, selections) {
  const plan = matrix.plan;
  const model = buildPivotModel(plan, matrix);
  element.innerHTML =
    `<div class="dash-pivot-title">${escapeHtml(plan.title || "Pivot")}</div>` +
    renderPivotTable(plan, model, selections);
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
  const embeddedDashboard = readJsonScript(doc, "dash-dashboard", {});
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
    // Funnel stages, pivot cells/headers and image areas carry
    // data-selection/data-values and highlight/dim like plot marks.
    for (const element of doc.querySelectorAll(
      '[data-selection][data-values]:not([data-dash-mark])',
    )) {
      const name = element.dataset.selection;
      const def = (selections || {})[name];
      if (!def) continue;
      element.classList.remove("dash-selected", "dash-dimmed");
      element.setAttribute("aria-pressed", "false");
      if (def.self !== "highlight" && def.self !== "filter") continue;
      const active = state?.selections?.[name];
      if (!active || active.kind === "none") continue;
      const values = parseJsonAttr(element, "values", {});
      const dims = Array.isArray(def.dimensions) && def.dimensions.length
        ? def.dimensions
        : Object.keys(values);
      const combos = tuplesFromValues(values, dims) || [];
      const selected =
        active.kind === "tuples" &&
        combos.some((combo) =>
          (active.rows || []).some(
            (row) =>
              Array.isArray(row) &&
              row.length === combo.length &&
              row.every((value, index) => valueText(value) === valueText(combo[index])),
          ),
        );
      element.classList.add(selected ? "dash-selected" : "dash-dimmed");
      element.setAttribute("aria-pressed", selected ? "true" : "false");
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

  async function commitParam(name, value, mode = "replace") {
    if (typeof options.onParam === "function") {
      const handled = await options.onParam(name, value, mode);
      if (handled) return;
    }
    client.setParam(name, value, mode);
    rerender();
  }

  async function dispatchAction(action) {
    if (!action || typeof action !== "object") return;
    const type = action.type;
    if (type === "switch_tab") {
      activateDashTab(action.tab, doc);
      return;
    }
    if (type === "open_url") {
      openAllowedUrl(action.url, doc.defaultView || null);
      return;
    }
    if (typeof options.onAction === "function") {
      const handled = await options.onAction(action);
      if (handled) return;
    }
    if (typeof client.applyAction === "function") {
      try {
        client.applyAction(action);
        rerender();
        return;
      } catch (error) {
        console.error("action failed", error);
        return;
      }
    }
    if (type === "reset_selections") {
      client.clearSelections();
      rerender();
    } else if (type === "reset_params") {
      if (typeof client.resetParams === "function") {
        client.resetParams();
        rerender();
      }
    } else if (type === "set_param") {
      await commitParam(action.name, action.value, action.mode || "replace");
    }
  }

  function refreshGauges() {
    if (typeof client.renderMetricRaw !== "function") return;
    for (const element of doc.querySelectorAll('[data-kind="gauge"]')) {
      const metric = element.dataset.metric;
      if (!metric) continue;
      let raw;
      try {
        raw = client.renderMetricRaw(metric);
      } catch {
        continue;
      }
      element.dataset.value = raw == null ? "" : String(raw);
      const value = toNumber(raw);
      const min = Number(element.dataset.min ?? 0);
      const max = Number(element.dataset.max ?? 100);
      const span = max > min ? max - min : 1;
      const ratio = value == null ? 0 : Math.min(1, Math.max(0, (value - min) / span));
      const formatted = formatMetric(raw, element.dataset.format || undefined);
      const thresholds = parseJsonAttr(element, "thresholds", []);
      let color = "#2563eb";
      for (const item of thresholds) {
        if (value != null && value <= Number(item.to)) {
          color = thresholdColor(item.color);
          break;
        }
      }
      const valueElement = element.querySelector("[data-gauge-value]");
      if (valueElement) valueElement.textContent = formatted;
      const arc = element.querySelector("[data-gauge-arc]");
      if (arc) {
        const radius = Number(arc.getAttribute("r") || 70);
        const circumference = 2 * Math.PI * radius;
        arc.setAttribute("stroke-dasharray", `${(circumference * ratio).toFixed(2)} ${circumference.toFixed(2)}`);
        arc.setAttribute("stroke", color);
      }
      const title = element.dataset.title || metric;
      element.setAttribute("aria-label", `${title}: ${formatted}`);
    }
  }

  function refreshFunnels() {
    if (typeof client.renderMetricRaw !== "function") return;
    for (const funnel of doc.querySelectorAll('[data-kind="funnel"]')) {
      let first = null;
      let previous = null;
      for (const stage of funnel.querySelectorAll("[data-kind='funnel-stage'][data-metric]")) {
        let raw;
        try {
          raw = client.renderMetricRaw(stage.dataset.metric);
        } catch {
          continue;
        }
        const value = Math.max(0, toNumber(raw) ?? 0);
        if (first === null) first = value;
        const formatted = formatMetric(raw, stage.dataset.format || undefined);
        const pctFirst = (value / Math.max(first, 1e-9)) * 100;
        const conversion = previous === null ? null : previous > 0 ? (value / previous) * 100 : 0;
        const bar = stage.querySelector("[data-funnel-bar]");
        if (bar) bar.style.width = `${Math.min(100, Math.max(0, pctFirst)).toFixed(1)}%`;
        const valueElement = stage.querySelector("[data-funnel-value]");
        if (valueElement) {
          valueElement.textContent = `${formatted} · ${pctFirst.toFixed(1)}%${
            conversion === null ? "" : ` · ${conversion.toFixed(1)}% prev`
          }`;
        }
        previous = value;
      }
    }
  }

  function refreshImageAreas() {
    if (typeof client.imageAreas !== "function") return;
    for (const figure of doc.querySelectorAll('[data-kind="image"][data-areas-model]')) {
      const componentId = figure.dataset.component;
      const container = figure.querySelector(".dash-image-areas");
      if (!componentId || !container) continue;
      let result;
      try {
        result = client.imageAreas(componentId);
      } catch (error) {
        console.error("image areas failed", error);
        continue;
      }
      if (!result || !Array.isArray(result.rows)) continue;
      const columns = result.columns || [];
      const colIndex = (name) => columns.indexOf(name);
      const shape = figure.dataset.areaShape || "rect";
      const selectionName = figure.dataset.selection || "";
      const def = selections[selectionName];
      const dims = def && Array.isArray(def.dimensions) ? def.dimensions : [];
      container.textContent = "";
      for (const row of result.rows.slice(0, 500)) {
        const num = (name) => {
          const index = colIndex(name);
          const value = index >= 0 ? toNumber(row[index]) : null;
          return value == null ? 0 : value;
        };
        let style;
        if (shape === "circle") {
          const cx = num("cx");
          const cy = num("cy");
          const r = num("r");
          style = `left:${(cx - r).toFixed(2)}%;top:${(cy - r).toFixed(2)}%;width:${(2 * r).toFixed(2)}%;height:${(2 * r).toFixed(2)}%;border-radius:50%;`;
        } else {
          style = `left:${num("x").toFixed(2)}%;top:${num("y").toFixed(2)}%;width:${num("w").toFixed(2)}%;height:${num("h").toFixed(2)}%;`;
        }
        const labelIndex = colIndex("label");
        const label = labelIndex >= 0 && row[labelIndex] != null ? String(row[labelIndex]) : "Area";
        const values = {};
        let valid = true;
        for (const dim of dims) {
          const index = colIndex(dim);
          const value = index >= 0 ? row[index] : null;
          if (value == null || value === "") {
            valid = false;
            break;
          }
          values[dim] = value;
        }
        if (!valid) continue;
        const button = doc.createElement("button");
        button.type = "button";
        button.className = "dash-image-area";
        button.dataset.kind = "image-area";
        button.dataset.areaShape = shape;
        button.style.cssText = style;
        button.setAttribute("aria-label", label);
        button.setAttribute("title", label);
        button.setAttribute("aria-pressed", "false");
        if (selectionName) {
          button.dataset.selection = selectionName;
          button.dataset.values = JSON.stringify(values);
        }
        container.appendChild(button);
      }
    }
  }

  function refreshPivots() {
    if (typeof client.pivotMatrix !== "function") return;
    for (const element of doc.querySelectorAll('[data-kind="pivot"]')) {
      const componentId = element.dataset.component;
      if (!componentId) continue;
      let matrix;
      try {
        matrix = client.pivotMatrix(componentId);
      } catch (error) {
        console.error("pivot query failed", error);
        continue;
      }
      if (matrix) renderPivotElement(element, matrix, selections);
    }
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
    refreshGauges();
    refreshFunnels();
    refreshImageAreas();
    refreshPivots();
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

  function activateSelectionElement(element) {
    const name = element.dataset.selection;
    if (!name || typeof client.setSelection !== "function") return;
    const values = parseJsonAttr(element, "values", {});
    const def = selections[name];
    const dims =
      def && Array.isArray(def.dimensions) && def.dimensions.length
        ? def.dimensions
        : Object.keys(values);
    const rows = tuplesFromValues(values, dims);
    if (!rows) return;
    client.setSelection(name, dims, rows);
    rerender();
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
    const selectionElement = target.closest("[data-selection][data-values]");
    if (selectionElement) {
      activateSelectionElement(selectionElement);
      return;
    }
    const actionElement = target.closest("[data-action]");
    if (actionElement) {
      const action = parseJsonAttr(actionElement, "action", null);
      if (action) void dispatchAction(action);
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
