import {
  BENCHES, PRODUCTS, VARIABLE_TASKS, TASK_LABELS, TASK_OPERATOR_LIMIT, FIXED_TASKS, NOTE_KEYS, SHIFT_ORDER,
  localDateString, shiftForNow, getSchedule, shiftTeamName, shiftTeamEmoji, timeText, shiftId, parseShiftId,
  defaultBenchAssignment, normalizeBenchAssignment, getBenchAssignment, getBenchProduct, getBenchSuffix,
  benchesForProduct, blankShift, normalizeTaskOperatorCount, taskOperatorCount, fixedTaskIncluded, operatorEstimate,
  getBenchResult, productBenchResult, shiftProgress, goalFor, countClass, shiftPerformance,
  getFinalizedShiftPerformance, finalizeShift,
} from "./js/board-domain.js?v=20261209-2";
import { deviceKind, deviceOperatingSystem, browserName, modelFromUserAgent, modelName } from "./js/device-label.js?v=20261201-2";

(() => {
  "use strict";

  const STORAGE_KEY = "cell-spacer-board-v1";
  const TABLE = "cell_spacer_cells";
  const ACTIVITY_TABLE = "cell_spacer_activity";
  const FALLBACK = { shifts: {}, loadedShifts: {}, currentId: null, cellTimestamps: {}, activity: [], config: null };

  let state = loadState();
  let activityItems = [...state.activity];
  let activeFilter = "ALL";
  let benchEditMode = false;
  let actualsColumnVisible = false;
  let client = null;
  let liveChannel = null;
  let activityChannel = null;
  let connected = false;
  let sharedBoardReady = false;
  let liveChannelNeedsReconnect = false;
  let sharedRefreshPromise = null;
  let sharedReconnectPromise = null;
  let lastHiddenAt = null;
  let activityLoading = false;
  let activityOffset = 0;
  let activityHasMore = false;
  let activityError = "";
  let activityLive = false;
  let activitySidebarOpen = false;
  let detectedDeviceLabel = "";
  let syncChain = Promise.resolve();
  const writeTimers = new Map();
  const countActivityTimers = new Map();
  const pendingCountActivity = new Map();
  const sessionLoadedShiftIds = new Set();
  let toastTimer = null;

  const el = (id) => document.getElementById(id);
  const dateInput = el("productionDate");
  const shiftSelect = el("shiftSelect");
  const table = el("productionTable");
  const mobileBoard = el("mobileBoard");
  const deviceId = getDeviceId();

  function getDeviceId() {
    const key = "cell-spacer-board-device-id";
    try {
      let id = localStorage.getItem(key);
      if (!id) {
        id = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        localStorage.setItem(key, id);
      }
      return id;
    } catch (error) {
      return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }
  }

  function deviceLabel() {
    if (detectedDeviceLabel) return detectedDeviceLabel;
    const ua = navigator.userAgent || "";
    const platform = navigator.userAgentData?.platform || navigator.platform || "";
    const kind = deviceKind(ua);
    const os = deviceOperatingSystem(ua, platform);
    const browser = browserName(ua, navigator.userAgentData?.brands || []);
    const model = modelName("") || modelFromUserAgent(ua);
    if (kind === "Phone") return [os, model, browser].filter(Boolean).join(" · ") || "Phone";
    if (kind === "Tablet") return [os, model || "Tablet", browser].filter(Boolean).join(" · ") || "Tablet";
    const computer = os ? `${os} computer` : "Computer";
    return [computer, browser].filter(Boolean).join(" · ");
  }

  function trackDevicePresence() {
    if (!connected || !liveChannel) return;
    liveChannel.track({ deviceId, deviceLabel: deviceLabel(), connectedAt: new Date().toISOString() })
      .then(renderPresence)
      .catch((error) => console.warn("Could not update this device's presence label", error));
  }

  async function refreshDeviceLabel() {
    const uaData = navigator.userAgentData;
    let model = "";
    if (uaData?.getHighEntropyValues) {
      try {
        const hints = await uaData.getHighEntropyValues(["model"]);
        model = modelName(hints.model);
      } catch (error) {
        console.debug("Device model hint is unavailable", error);
      }
    }
    const ua = navigator.userAgent || "";
    const platform = uaData?.platform || navigator.platform || "";
    const kind = deviceKind(ua);
    const os = deviceOperatingSystem(ua, platform);
    const browser = browserName(ua, uaData?.brands || []);
    const detectedModel = model || modelFromUserAgent(ua);
    if (kind === "Phone") detectedDeviceLabel = [os, detectedModel, browser].filter(Boolean).join(" · ") || "Phone";
    else if (kind === "Tablet") detectedDeviceLabel = [os, detectedModel || "Tablet", browser].filter(Boolean).join(" · ") || "Tablet";
    else detectedDeviceLabel = [os ? `${os} computer` : "Computer", browser].filter(Boolean).join(" · ");

    trackDevicePresence();
    renderPresence();
  }

  function loadState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (saved && typeof saved === "object") {
        return {
          ...FALLBACK,
          ...saved,
          shifts: saved.shifts && typeof saved.shifts === "object" ? saved.shifts : {},
          loadedShifts: saved.loadedShifts && typeof saved.loadedShifts === "object" ? saved.loadedShifts : Object.fromEntries(Object.keys(saved.shifts || {}).map((id) => [id, true])),
          cellTimestamps: saved.cellTimestamps && typeof saved.cellTimestamps === "object" ? saved.cellTimestamps : {},
          activity: Array.isArray(saved.activity) ? saved.activity : [],
        };
      }
    } catch (error) {
      console.warn("Could not read saved board data", error);
    }
    return structuredClone(FALLBACK);
  }

  function saveLocal() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (error) {
      setSyncState("error", "Could not save on this device");
      console.error("Could not save board locally", error);
    }
  }

  function newActivityId() {
    return globalThis.crypto?.randomUUID?.() || `${deviceId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function activitySort(rows) {
    return rows.sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0));
  }

  function mergeActivityRows(rows) {
    const byId = new Map(activityItems.map((item) => [item.id, item]));
    for (const row of rows || []) {
      if (!row?.id) continue;
      byId.set(row.id, { ...byId.get(row.id), ...row, _pending: false });
    }
    activityItems = activitySort([...byId.values()]);
    const pending = activityItems.filter((item) => item._pending);
    state.activity = [...pending, ...activityItems.filter((item) => !item._pending).slice(0, 200)].slice(0, 300);
    saveLocal();
    renderActivity();
  }

  function addActivity(shift, action, summary, details = {}) {
    const item = {
      id: newActivityId(),
      created_at: new Date().toISOString(),
      shift_id: shift.id,
      actor_label: deviceLabel(),
      action,
      summary,
      details,
      _pending: true,
    };
    mergeActivityRows([item]);
    if (connected) persistActivity(item).catch((error) => {
      activityError = activityErrorText(error);
      renderActivity();
    });
    return item;
  }

  function activityPayload(item) {
    return {
      id: item.id,
      created_at: item.created_at,
      shift_id: item.shift_id,
      actor_label: item.actor_label,
      action: item.action,
      summary: item.summary,
      details: item.details || {},
    };
  }

  async function persistActivity(item) {
    if (!connected || !client) return;
    const { error } = await client.from(ACTIVITY_TABLE).upsert(activityPayload(item), { onConflict: "id", ignoreDuplicates: true });
    if (error) throw error;
    mergeActivityRows([activityPayload(item)]);
    activityError = "";
    renderActivity();
  }

  async function flushPendingActivity() {
    if (!connected || !client) return;
    const pending = state.activity.filter((item) => item._pending);
    for (const item of pending) {
      try {
        await persistActivity(item);
      } catch (error) {
        activityError = activityErrorText(error);
        renderActivity();
        return;
      }
    }
  }

  function activityErrorText(error) {
    const message = String(error?.message || error || "Could not sync activity history.");
    return /cell_spacer_activity|schema cache|does not exist|relation/i.test(message)
      ? "The shared activity table is not installed yet. Run supabase/migrations/002_activity_log.sql once in the Supabase SQL Editor."
      : `Activity history could not sync: ${message}`;
  }

  function queueCountActivity(shift, bench, hour, previous, next) {
    const key = cellId(shift, bench, hour);
    const pending = pendingCountActivity.get(key) || { shift, bench, hour, previous };
    pending.next = next;
    pendingCountActivity.set(key, pending);
    clearTimeout(countActivityTimers.get(key));
    countActivityTimers.set(key, setTimeout(() => commitCountActivity(key), 850));
  }

  function commitCountActivity(key) {
    clearTimeout(countActivityTimers.get(key));
    countActivityTimers.delete(key);
    const pending = pendingCountActivity.get(key);
    if (!pending) return;
    pendingCountActivity.delete(key);
    if (Object.is(pending.previous, pending.next)) return;
    const from = pending.previous === null || pending.previous === undefined ? "blank" : pending.previous;
    const to = pending.next === null || pending.next === undefined ? "blank" : pending.next;
    const assignedName = getBenchAssignment(pending.shift, pending.bench);
    addActivity(pending.shift, "count", `${assignedName} · Hour ${pending.hour + 1}: ${from} → ${to}`, {
      bench: assignedName,
      hour: pending.hour + 1,
      from: pending.previous ?? null,
      to: pending.next ?? null,
    });
  }

  function flushCountActivityForInput(input) {
    const shift = activeShift();
    if (!shift) return;
    commitCountActivity(cellId(shift, input.dataset.bench, Number(input.dataset.hour)));
  }

  function updateCurrentDateTime() {
    const clock = el("currentDateTime");
    if (!clock) return;
    const now = new Date();
    clock.dateTime = now.toISOString();
    const date = new Intl.DateTimeFormat("en-GB", {
      weekday: "short",
      day: "2-digit",
      month: "short",
      year: "numeric",
    }).format(now);
    const time = new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).format(now);
    clock.textContent = `${date} · ${time}`;
  }

  function shiftNoteCellId(shift) {
    return `${shift.id}::shift-note`;
  }

  function activeShift() {
    return state.shifts[state.currentId] || null;
  }

  function cellId(shift, bench = null, hour = null) {
    if (bench === null) return `${shift.id}::meta`;
    if (hour === "note") return `${shift.id}::${bench}::note`;
    if (hour === "actual") return `${shift.id}::${bench}::actual`;
    if (hour === null) return `${shift.id}::${bench}::status`;
    return `${shift.id}::${bench}::h${hour}`;
  }

  function smokeBreakCellId(shift, scope, operatorIndex) {
    return `${shift.id}::smoke::${scope}::${operatorIndex}`;
  }

  function smokeBreakScopeCapacity(scope) {
    return scope.startsWith("bench:") && BENCHES.includes(scope.slice(6)) ? 2 : 0;
  }

  function smokeBreakPersonLabel(shift, scope, operatorIndex) {
    const bench = scope.slice(6);
    return `${getBenchAssignment(shift, bench)} operator ${operatorIndex + 1}`;
  }

  function smokeBreakChecklistMarkup(shift, scope, operatorCount, disabled = false) {
    if (shiftTeamName(shift.date, shift.shift) !== "Red" || operatorCount < 1) return "";
    const checkboxes = Array.from({ length: operatorCount }, (_, operatorIndex) => {
      const label = smokeBreakPersonLabel(shift, scope, operatorIndex);
      const checked = !!shift.smokeBreaks?.[scope]?.[operatorIndex];
      return `<label class="smoke-break-option" title="Mark the break used for ${safe(label)}"><input type="checkbox" data-action="smoke-break" data-scope="${safe(scope)}" data-operator-index="${operatorIndex}" aria-label="Break used for ${safe(label)}" ${checked ? "checked" : ""} ${disabled ? "disabled" : ""}></label>`;
    }).join("");
    return `<div class="smoke-break-checklist" aria-label="Operator break checkboxes">${checkboxes}</div>`;
  }

  function cellValue(shift, key) {
    const parts = key.split("::");
    const kind = parts[1];
    if (!shift) return undefined;
    if (kind === "smoke") {
      const operatorIndex = Number(parts[3]);
      if (parts.length !== 4 || !Number.isInteger(operatorIndex) || operatorIndex < 0 || operatorIndex >= smokeBreakScopeCapacity(parts[2])) return undefined;
      return { taken: !!shift.smokeBreaks?.[parts[2]]?.[operatorIndex] };
    }
    if (kind === "meta") {
      return {
        date: shift.date,
        shift: shift.shift,
        finalized: !!shift.finalized,
        createdAt: shift.createdAt,
        rosterVersion: Number(shift.rosterVersion) || 1,
        performance: getFinalizedShiftPerformance(shift),
        taskOperators: {
          ...Object.fromEntries(VARIABLE_TASKS.map((task) => [task, taskOperatorCount(shift, task)])),
          ...Object.fromEntries(FIXED_TASKS.map((task) => [task.key, fixedTaskIncluded(shift, task.key)])),
        },
      };
    }
    if (kind === "shift-note") return { note: String(shift.shiftNotes || "") };
    const bench = parts[1];
    if (parts[2] === "note" && NOTE_KEYS.includes(bench)) {
      return { note: String(shift.notes?.[bench] || "") };
    }
    if (parts[2] === "actual" && BENCHES.includes(bench)) {
      return { actual: shift.actualCounts?.[bench] ?? null };
    }
    if (parts[2] === "status") {
      return { singleOp: !!shift.singleOp[bench], inactive: !!shift.inactive[bench], assignment: getBenchAssignment(shift, bench) };
    }
    const index = Number(parts[2].slice(1));
    return { count: shift.entries[bench]?.[index] ?? null, disabled: !!shift.hourDisabled[bench]?.[index] };
  }

  function cellValueForKey(key) {
    const shiftIdValue = key.split("::")[0];
    return cellValue(state.shifts[shiftIdValue], key);
  }

  function shouldSyncCell(shift, key) {
    if (key === cellId(shift) || state.cellTimestamps[key]) return true;
    if (key === shiftNoteCellId(shift)) return !!String(shift.shiftNotes || "").trim();
    const parts = key.split("::");
    if (parts[1] === "smoke") {
      const operatorIndex = Number(parts[3]);
      return parts.length === 4 && Number.isInteger(operatorIndex) && operatorIndex >= 0 && operatorIndex < smokeBreakScopeCapacity(parts[2])
        ? !!shift.smokeBreaks?.[parts[2]]?.[operatorIndex]
        : false;
    }
    if (parts[2] === "status") {
      const defaultAssignment = Number(shift.rosterVersion) >= 2 ? defaultBenchAssignment(parts[1]) : parts[1];
      return !!shift.singleOp[parts[1]] || !!shift.inactive[parts[1]] || getBenchAssignment(shift, parts[1]) !== defaultAssignment;
    }
    if (parts[2] === "note" && NOTE_KEYS.includes(parts[1])) return !!shift.notes?.[parts[1]];
    if (parts[2] === "actual" && BENCHES.includes(parts[1])) return shift.actualCounts?.[parts[1]] !== null && shift.actualCounts?.[parts[1]] !== undefined;
    if (parts[2]?.startsWith("h")) {
      const index = Number(parts[2].slice(1));
      const count = shift.entries[parts[1]]?.[index];
      return (count !== null && count !== undefined) || !!shift.hourDisabled[parts[1]]?.[index];
    }
    return false;
  }

  function touchCell(shift, key) {
    const timestamp = new Date().toISOString();
    state.cellTimestamps[key] = timestamp;
    saveLocal();
    if (connected) queueWrite(key, timestamp);
  }

  function seedLocalTimestamps(shift) {
    const key = cellId(shift);
    if (!state.cellTimestamps[key]) state.cellTimestamps[key] = shift.createdAt || new Date().toISOString();
  }

  function allCellKeys(shift) {
    const schedule = getSchedule(shift.date, shift.shift);
    const keys = [cellId(shift), shiftNoteCellId(shift)];
    for (const bench of BENCHES) {
      keys.push(cellId(shift, bench));
      keys.push(cellId(shift, bench, "note"));
      keys.push(cellId(shift, bench, "actual"));
      for (let operatorIndex = 0; operatorIndex < 2; operatorIndex += 1) keys.push(smokeBreakCellId(shift, `bench:${bench}`, operatorIndex));
      for (let hour = 0; hour < schedule.length; hour += 1) keys.push(cellId(shift, bench, hour));
    }
    for (const key of NOTE_KEYS.filter((item) => item.startsWith("task:"))) keys.push(cellId(shift, key, "note"));
    return keys;
  }

  function applyCurrentBenchRoster(shift) {
    if (!shift || shift.finalized || shift.date < localDateString() || Number(shift.rosterVersion) >= 2) return false;
    const hasExistingAssignments = BENCHES.some((bench) => shift.benchAssignments?.[bench] && shift.benchAssignments[bench] !== bench);
    if (hasExistingAssignments) {
      shift.rosterVersion = 2;
      touchCell(shift, cellId(shift));
      return true;
    }
    shift.benchAssignments = Object.fromEntries(BENCHES.map((bench) => [bench, defaultBenchAssignment(bench)]));
    shift.rosterVersion = 2;
    touchCell(shift, cellId(shift));
    return true;
  }

  function ensureShift(dateText, shiftName) {
    const id = shiftId(dateText, shiftName);
    if (!state.shifts[id]) {
      const shift = blankShift(dateText, shiftName, true);
      state.shifts[id] = shift;
      state.loadedShifts[id] = true;
      if (connected) touchCell(shift, cellId(shift));
      else saveLocal();
      addActivity(shift, "shift_created", `${shiftName} shift board created`, { productionDate: dateText, shift: shiftName });
    } else {
      applyCurrentBenchRoster(state.shifts[id]);
    }
    return state.shifts[id];
  }

  function chooseShift(dateText, shiftName) {
    benchEditMode = false;
    const shift = ensureShift(dateText, shiftName);
    state.currentId = shift.id;
    saveLocal();
    render();
    if (connected && !sessionLoadedShiftIds.has(shift.id)) {
      loadShiftDetails(shift.id).catch((error) => {
        console.error("Could not load shift details", error);
        showToast("Could not load this shift from the shared board. Check your connection and try again.");
      });
    }
  }

  function confirmFutureShift(dateText, shiftName) {
    const now = new Date();
    const today = localDateString(now);
    if (dateText < today) return true;

    let isFuture = dateText > today;
    if (!isFuture) {
      const currentHour = now.getHours() + now.getMinutes() / 60;
      const schedule = getSchedule(dateText, shiftName);
      const ongoingNightShift = shiftName === "Nights" && currentHour < 6;
      isFuture = !ongoingNightShift && currentHour < schedule.start;
    }
    if (!isFuture) return true;

    const displayDate = new Intl.DateTimeFormat("en-GB", {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(new Date(`${dateText}T12:00:00`));
    const proceed = window.confirm(`You're about to enter values for ${shiftName} on ${displayDate}, a production shift that has not started yet. Are you sure?\n\nChoose OK to continue or Cancel to return to today's date and current shift.`);
    if (proceed) return true;

    const currentShift = shiftForNow(today, now);
    dateInput.value = today;
    shiftSelect.value = currentShift;
    chooseShift(today, currentShift);
    return false;
  }

  function readRemoteIntoLocal(row) {
    const parts = row.id.split("::");
    if (parts.length < 2) return null;
    const id = parts[0];
    if (!state.shifts[id]) {
      const parsed = parseShiftId(id);
      state.shifts[id] = blankShift(parsed.date, parsed.shift);
      state.loadedShifts[id] = false;
    }
    const shift = state.shifts[id];
    const value = row.value && typeof row.value === "object" ? row.value : {};
    if (parts[1] === "smoke") {
      const scope = parts[2];
      const operatorIndex = Number(parts[3]);
      if (parts.length !== 4 || !Number.isInteger(operatorIndex) || operatorIndex < 0 || operatorIndex >= smokeBreakScopeCapacity(scope)) return null;
      shift.smokeBreaks ||= {};
      shift.smokeBreaks[scope] ||= [];
      shift.smokeBreaks[scope][operatorIndex] = !!value.taken;
    } else if (parts[1] === "meta") {
      shift.finalized = !!value.finalized;
      shift.createdAt = value.createdAt || shift.createdAt;
      shift.savedPerformance = typeof value.performance === "number" && Number.isFinite(value.performance) ? value.performance : null;
      const rosterVersion = Number(value.rosterVersion) || 1;
      if (rosterVersion >= 2 && (Number(shift.rosterVersion) || 1) < 2) {
        shift.benchAssignments ||= {};
        for (const bench of BENCHES) {
          if (!shift.benchAssignments[bench] || shift.benchAssignments[bench] === bench) {
            shift.benchAssignments[bench] = defaultBenchAssignment(bench);
          }
        }
      }
      shift.rosterVersion = Math.max(Number(shift.rosterVersion) || 1, rosterVersion);
      if (value.taskOperators && typeof value.taskOperators === "object") {
        shift.taskOperators = {
          ...shift.taskOperators,
          ...Object.fromEntries(VARIABLE_TASKS.map((task) => [task, normalizeTaskOperatorCount(value.taskOperators[task])])),
          ...Object.fromEntries(FIXED_TASKS.map((task) => [
            task.key,
            value.taskOperators[task.key] === undefined ? fixedTaskIncluded(shift, task.key) : !!value.taskOperators[task.key],
          ])),
        };
      }
    } else if (parts[1] === "shift-note") {
      shift.shiftNotes = String(value.note || "");
    } else if (parts[2] === "note" && NOTE_KEYS.includes(parts[1])) {
      shift.notes ||= {};
      shift.notes[parts[1]] = String(value.note || "");
    } else if (parts[2] === "actual" && BENCHES.includes(parts[1])) {
      shift.actualCounts ||= {};
      shift.actualCounts[parts[1]] = value.actual === null || value.actual === undefined || value.actual === "" ? null : Number(value.actual);
    } else if (parts[2] === "status" && BENCHES.includes(parts[1])) {
      shift.singleOp[parts[1]] = !!value.singleOp;
      shift.inactive[parts[1]] = !!value.inactive;
      if (value.assignment) {
        shift.benchAssignments ||= {};
        shift.benchAssignments[parts[1]] = normalizeBenchAssignment(value.assignment, getBenchAssignment(shift, parts[1]));
      }
    } else if (parts[2]?.startsWith("h") && BENCHES.includes(parts[1])) {
      const index = Number(parts[2].slice(1));
      if (Number.isInteger(index) && index >= 0 && index < getSchedule(shift.date, shift.shift).length) {
        shift.entries[parts[1]][index] = value.count === null || value.count === undefined ? null : Number(value.count);
        shift.hourDisabled[parts[1]][index] = !!value.disabled;
      }
    } else {
      return null;
    }
    return { shift, key: row.id };
  }

  function formatNumber(value) {
    return Number(value).toLocaleString("en-GB");
  }

  function shortDate(dateText) {
    const date = new Date(`${dateText}T12:00:00`);
    return new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "2-digit", month: "short", year: "numeric" }).format(date);
  }

  function safe(value) {
    return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  }

  function cacheFinalizedShiftPerformance(shift) {
    if (!shift?.finalized || typeof shift.savedPerformance === "number") return false;
    const metrics = shiftPerformance(shift, getSchedule(shift.date, shift.shift));
    if (!metrics.target) return false;
    shift.savedPerformance = metrics.attainment;
    touchCell(shift, cellId(shift));
    return true;
  }

  function previousSameShiftPerformance(shift) {
    const previous = Object.values(state.shifts)
      .filter((item) => item.shift === shift.shift && item.date < shift.date && item.finalized)
      .sort((a, b) => b.date.localeCompare(a.date))[0];
    if (!previous) return { value: null, reason: `No earlier saved ${shift.shift} shift was found.` };
    if (typeof previous.savedPerformance === "number" && Number.isFinite(previous.savedPerformance)) {
      return { value: previous.savedPerformance, reason: "" };
    }
    if (state.loadedShifts[previous.id] !== true) {
      return { value: null, reason: `Open the previous saved ${shift.shift} shift once to load its comparison.` };
    }
    cacheFinalizedShiftPerformance(previous);
    const metrics = shiftPerformance(previous, getSchedule(previous.date, previous.shift));
    return metrics.target > 0
      ? { value: metrics.attainment, reason: "" }
      : { value: null, reason: "The previous saved shift has no production counts to compare." };
  }

  function formatAverage(value) {
    return Number(value).toLocaleString("en-GB", { maximumFractionDigits: 1 });
  }

  function renderShiftPerformance(shift, schedule) {
    const metrics = shiftPerformance(shift, schedule);
    const attainment = el("shiftAttainment");
    attainment.textContent = `${formatAverage(metrics.attainment)}%`;
    attainment.dataset.level = metrics.attainment >= 100 ? "green" : metrics.attainment >= 90 ? "yellow" : "red";
    const trend = el("attainmentTrend");
    const previousPerformance = previousSameShiftPerformance(shift);
    if (previousPerformance.value === null) {
      trend.textContent = "—";
      trend.dataset.direction = "unavailable";
      trend.title = previousPerformance.reason;
      trend.setAttribute("aria-label", previousPerformance.reason);
    } else {
      const delta = Math.round((metrics.attainment - previousPerformance.value) * 10) / 10;
      const direction = delta > 0 ? "up" : delta < 0 ? "down" : "same";
      const arrow = direction === "up" ? "↑" : direction === "down" ? "↓" : "→";
      const deltaText = Math.abs(delta).toLocaleString("en-GB", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
      trend.textContent = `${arrow} ${deltaText}%`;
      trend.dataset.direction = direction;
      trend.title = "Change from the previous saved shift of the same type";
      trend.setAttribute("aria-label", `${deltaText}% ${direction === "up" ? "increase" : direction === "down" ? "decrease" : "change"} from the previous saved ${shift.shift} shift`);
    }
    el("attainmentDetail").textContent = `${metrics.enteredHours} entered ${metrics.enteredHours === 1 ? "hour" : "hours"}`;

    const leaders = new Set();
    for (const product of PRODUCTS) {
      const benches = benchesForProduct(shift, product);
      const productMetrics = metrics.products[product];
      const activeBenches = benches.filter((bench) => !shift.inactive[bench]).length;
      el(`${product.toLowerCase()}BenchStatus`).textContent = `${formatNumber(productMetrics.actual)} of ${formatNumber(productMetrics.target)} target parts · ${activeBenches} active ${activeBenches === 1 ? "bench" : "benches"}`;
      const average = metrics.averages.get(product);
      el(`${product.toLowerCase()}BenchAverage`).textContent = average === null ? "—" : formatAverage(average);
      const current = benches.filter((bench) => metrics.benchPerformance.has(bench));
      if (current.length) {
        const highest = Math.max(...current.map((bench) => metrics.benchPerformance.get(bench).attainment));
        for (const bench of current) {
          if (Math.abs(metrics.benchPerformance.get(bench).attainment - highest) < 1e-9) leaders.add(bench);
        }
      }
    }
    for (const row of document.querySelectorAll("[data-bench-row]")) {
      const bench = row.dataset.benchRow;
      const isLeader = leaders.has(bench);
      const performance = metrics.benchPerformance.get(bench)?.attainment;
      const level = isLeader ? "green" : performance === undefined ? "" : performance >= 100 ? "blue" : performance >= 90 ? "yellow" : "red";
      row.classList.toggle("is-best-bench", isLeader);
      for (const color of ["green", "blue", "yellow", "red"]) row.classList.toggle(`performance-${color}`, level === color);
      const badge = row.querySelector("[data-best-bench-badge]");
      if (badge) {
        badge.hidden = !isLeader;
        badge.textContent = `TOP ${getBenchProduct(shift, bench)}`;
      }
    }
  }

  function render() {
    const shift = activeShift();
    if (!shift) return;
    if (shift.finalized) benchEditMode = false;
    const schedule = getSchedule(shift.date, shift.shift);
    dateInput.value = shift.date;
    shiftSelect.value = shift.shift;
    el("dateDay").textContent = new Intl.DateTimeFormat("en-GB", { weekday: "long" }).format(new Date(`${shift.date}T12:00:00`));
    el("shiftTime").textContent = `${timeText(schedule.start)} — ${timeText(schedule.end)}`;
    el("shiftHours").innerHTML = `${schedule.length} hours <span>·</span> Hour 5 break`;
    el("allBenchCount").textContent = BENCHES.length;
    el("mlaBenchCount").textContent = benchesForProduct(shift, "MLA").length;
    el("emaBenchCount").textContent = benchesForProduct(shift, "EMA").length;
    el("shiftNotes").value = String(shift.shiftNotes || "");
    el("shiftNotes").disabled = !!shift.finalized;
    renderActualsToggle();
    const team = shiftTeamName(shift.date, shift.shift);
    const teamChip = el("shiftTeam");
    teamChip.className = `shift-team-chip team-${team.toLowerCase()}`;
    teamChip.setAttribute("aria-label", `${team} shift`);
    el("shiftTeamLabel").textContent = `${team} Shift`;
    renderHistory(shift);
    renderStatus(shift);
    renderTables(shift, schedule);
    refreshSummaries();
    el("shareButton").hidden = !connected;
    renderPresence();
    renderActivity();
  }

  function renderStatus(shift) {
    const status = el("shiftStatus");
    if (shift.finalized) {
      status.className = "shift-status finalized";
      status.innerHTML = '<span class="status-pulse"></span><span>SHIFT SAVED</span>';
    } else {
      status.className = "shift-status";
      status.innerHTML = '<span class="status-pulse"></span><span>IN PROGRESS</span>';
    }
    el("productionDate").disabled = false;
    el("shiftSelect").disabled = false;
  }

  function renderHistory(shift) {
    const select = el("historySelect");
    const ordered = Object.values(state.shifts).filter(shiftHasData).sort((a, b) => {
      const byDate = b.date.localeCompare(a.date);
      if (byDate) return byDate;
      return SHIFT_ORDER.indexOf(b.shift) - SHIFT_ORDER.indexOf(a.shift);
    });
    select.innerHTML = '<option value="">Shift history</option>' + ordered.map((item) => {
      const flag = item.finalized ? "Saved" : "In progress";
      const team = shiftTeamName(item.date, item.shift);
      const text = `${shortDate(item.date)} · ${item.shift} · ${shiftTeamEmoji(team)} ${team} · ${flag}`;
      return `<option value="${safe(item.id)}">${safe(text)}</option>`;
    }).join("");
    select.value = shift.id;
  }

  function renderTaskStaffing(shift) {
    for (const input of document.querySelectorAll("[data-note-key]")) {
      const key = input.dataset.noteKey;
      input.value = String(shift.notes?.[key] || "");
      const benchOff = BENCHES.includes(key) && !!shift.inactive[key];
      const taskKey = key.startsWith("task:") ? key.slice(5).split(":")[0] : "";
      const taskOff = VARIABLE_TASKS.includes(taskKey)
        ? taskOperatorCount(shift, taskKey) === 0
        : FIXED_TASKS.some((task) => task.key === taskKey) && !fixedTaskIncluded(shift, taskKey);
      input.hidden = benchOff || taskOff;
      input.disabled = !!shift.finalized;
    }
    for (const input of document.querySelectorAll("[data-task-count]")) {
      const task = input.dataset.taskCount;
      input.value = taskOperatorCount(shift, task);
      input.disabled = !!shift.finalized;
    }
    for (const button of document.querySelectorAll("[data-task-step]")) {
      const task = button.dataset.task;
      const next = taskOperatorCount(shift, task) + Number(button.dataset.taskStep);
      button.disabled = !!shift.finalized || next < 0 || next > TASK_OPERATOR_LIMIT;
    }
    for (const input of document.querySelectorAll("[data-fixed-task]")) {
      const task = input.dataset.fixedTask;
      const details = FIXED_TASKS.find((item) => item.key === task);
      if (!details) continue;
      const included = fixedTaskIncluded(shift, task);
      input.checked = included;
      input.disabled = !!shift.finalized;
      input.setAttribute("aria-label", `Include ${details.operators} ${task.toUpperCase()} operator${details.operators === 1 ? "" : "s"} in this shift`);
      const status = document.querySelector(`[data-fixed-task-state="${task}"]`);
      if (status) {
        status.textContent = included ? "Included" : "Not scheduled";
        status.classList.toggle("not-scheduled", !included);
      }
    }
  }

  function statusInput(bench, status, checked, disabled, label, displayName = bench) {
    const statusHelp = status === "single" ? "One operator for every hour of this shift; halves the target" : "Take this bench out of the entire shift";
    return `<label class="status-toggle ${status === "inactive" ? "disabled-toggle" : ""}" title="${statusHelp}"><input type="checkbox" data-action="${status}" data-bench="${safe(bench)}" ${checked ? "checked" : ""} ${disabled ? "disabled" : ""} aria-label="${safe(displayName)} ${safe(label)}: ${statusHelp}"><span>${label}</span></label>`;
  }

  function benchAssignmentInput(shift, bench, disabled) {
    const assignment = getBenchAssignment(shift, bench);
    const product = getBenchProduct(shift, bench);
    const suffix = getBenchSuffix(shift, bench);
    return `<div class="bench-assignment-control" role="group" aria-label="Bench identity for ${safe(assignment)}"><select class="bench-product-select" data-action="bench-product" data-bench="${safe(bench)}" aria-label="Product type for ${safe(assignment)}" ${disabled ? "disabled" : ""}><option value="MLA" ${product === "MLA" ? "selected" : ""}>MLA</option><option value="EMA" ${product === "EMA" ? "selected" : ""}>EMA</option></select><input class="bench-name-input" type="text" maxlength="8" autocomplete="off" value="${safe(suffix)}" data-action="bench-name" data-bench="${safe(bench)}" aria-label="Bench number or code for ${safe(assignment)}" title="Change this bench label" ${disabled ? "disabled" : ""}></div>`;
  }

  function benchIdentityMarkup(shift, bench, disabled, mobile = false) {
    if (benchEditMode && !disabled) return benchAssignmentInput(shift, bench, disabled);
    const assignment = safe(getBenchAssignment(shift, bench));
    return mobile ? `<strong class="bench-id">${assignment}</strong>` : `<span class="bench-id">${assignment}</span>`;
  }

  function renderActualsToggle() {
    const button = el("actualsToggle");
    if (!button) return;
    button.textContent = actualsColumnVisible ? "Hide actuals" : "Show actuals";
    button.setAttribute("aria-pressed", String(actualsColumnVisible));
    button.title = actualsColumnVisible ? "Hide the scanner actuals column" : "Show the scanner actuals column";
  }

  function actualComparison(shift, bench) {
    const rawActual = shift.actualCounts?.[bench];
    if (!shift.finalized || rawActual === null || rawActual === undefined || rawActual === "") return null;
    const result = getBenchResult(shift, bench);
    if (!result.complete) return null;
    const reported = result.inactive ? 0 : Number(result.total ?? result.partialTotal ?? 0);
    const actual = Number(rawActual);
    if (!Number.isFinite(actual)) return null;
    const difference = actual - reported;
    const assignedName = getBenchAssignment(shift, bench);
    if (difference < 0) {
      const amount = Math.abs(difference);
      return { difference, className: "is-missing", label: `-${formatNumber(amount)} missing`, title: `${assignedName}: reported count exceeds the actual scan by ${formatNumber(amount)} parts` };
    }
    if (difference > 0) {
      return { difference, className: "is-extra", label: `+${formatNumber(difference)} extra`, title: `${assignedName}: actual scan exceeds the reported count by ${formatNumber(difference)} parts` };
    }
    return { difference, className: "is-matched", label: "Matched", title: `${assignedName}: reported and actual counts match` };
  }

  function updateActualVarianceDisplay(shift, bench) {
    const comparison = actualComparison(shift, bench);
    for (const label of document.querySelectorAll("[data-actual-variance]")) {
      if (label.dataset.actualVariance !== bench) continue;
      label.hidden = !comparison;
      label.textContent = comparison?.label || "";
      label.title = comparison?.title || "";
      label.classList.toggle("is-missing", comparison?.className === "is-missing");
      label.classList.toggle("is-extra", comparison?.className === "is-extra");
      label.classList.toggle("is-matched", comparison?.className === "is-matched");
    }
  }

  function actualVarianceMarkup(bench) {
    return `<span class="actual-variance" data-actual-variance="${safe(bench)}" hidden></span>`;
  }

  function actualInputMarkup(shift, bench) {
    if (!actualsColumnVisible) return "";
    const value = shift.actualCounts?.[bench];
    const disabled = shift.finalized ? "" : " disabled";
    const placeholder = shift.finalized ? "—" : "Save shift first";
    return `<td class="actual-col"><input class="actual-count-input" type="text" inputmode="numeric" pattern="[0-9]{1,5}" maxlength="5" autocomplete="off" value="${value === null || value === undefined ? "" : safe(value)}" placeholder="${placeholder}" data-action="actual-count" data-bench="${safe(bench)}" aria-label="${safe(getBenchAssignment(shift, bench))} actual scanner count, enter 0 to 99999" title="${shift.finalized ? "Final scanner count for this bench" : "Finalize the shift before entering actual scanner counts"}"${disabled}></td>`;
  }

  function mobileActualInputMarkup(shift, bench, assignedName) {
    if (!actualsColumnVisible) return "";
    const value = shift.actualCounts?.[bench];
    const disabled = shift.finalized ? "" : " disabled";
    const placeholder = shift.finalized ? "—" : "Save shift first";
    const id = `actual-${safe(bench).replace(/\s+/g, "-")}`;
    return `<div class="mobile-actual-row"><label for="${id}">Actual scanned</label><input class="actual-count-input" id="${id}" type="text" inputmode="numeric" pattern="[0-9]{1,5}" maxlength="5" autocomplete="off" value="${value === null || value === undefined ? "" : safe(value)}" placeholder="${placeholder}" data-action="actual-count" data-bench="${safe(bench)}" aria-label="${safe(assignedName)} actual scanner count, enter 0 to 99999" title="${shift.finalized ? "Final scanner count for this bench" : "Finalize the shift before entering actual scanner counts"}"${disabled}></div>`;
  }

  function benchEditButton(shift) {
    const editing = benchEditMode && !shift.finalized;
    return `<button type="button" class="bench-edit-button" data-action="toggle-bench-edit" aria-pressed="${editing}" aria-label="${editing ? "Finish editing bench identities" : "Edit bench identities"}" title="${shift.finalized ? "Reopen the shift to edit bench identities" : editing ? "Finish editing" : "Edit bench identities"}" ${shift.finalized ? "disabled" : ""}>${editing ? "Done" : '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M11.8 2.2 13.8 4.2M2.5 13.5l2.9-.6 7.9-7.9a1.4 1.4 0 0 0-2-2l-7.9 7.9-.9 2.6Z"/></svg>'}</button>`;
  }

  function operatorNoteInput(shift, key, label, disabled, className = "", hidden = false) {
    const value = String(shift.notes?.[key] || "");
    return `<input class="operator-note ${className}" type="text" autocomplete="off" value="${safe(value)}" placeholder="Operator names" data-note-key="${safe(key)}" data-note-label="${safe(label)}" aria-label="Operator names for ${safe(label)}" title="Operator names" ${disabled ? "disabled" : ""} ${hidden ? "hidden" : ""}>`;
  }

  function renderTables(shift, schedule) {
    table.classList.toggle("with-actuals", actualsColumnVisible);
    const columns = 3 + schedule.length + (actualsColumnVisible ? 1 : 0);
    let html = '<colgroup><col style="width:220px"><col style="width:142px">';
    for (let i = 0; i < schedule.length; i += 1) html += '<col style="width:90px">';
    html += `<col style="width:96px">${actualsColumnVisible ? '<col class="actual-col" style="width:128px">' : ""}</colgroup><thead><tr><th><div class="bench-heading"><span class="table-heading-label">BENCH / OPS NOTE</span>${benchEditButton(shift)}</div></th><th>OPERATOR STATUS</th>`;
    for (const hour of schedule.hours) {
      html += `<th class="hour-col"><span class="hour-heading">Hour ${hour.index + 1}</span><span class="hour-time">${timeText(hour.from)}–${timeText(hour.to)}</span>${hour.break ? '<span class="break-label">BREAK</span>' : ""}</th>`;
    }
    html += `<th class="total-col">SHIFT TOTAL</th>${actualsColumnVisible ? '<th class="actual-col">ACTUAL<br>SCANNED</th>' : ""}</tr></thead><tbody>`;

    for (const product of PRODUCTS) {
      const benches = benchesForProduct(shift, product);
      html += `<tr class="group-row" data-product="${product}"><td colspan="${columns}">${product} BENCHES<span class="group-total-note">${benches.length} benches · 120 target / hr</span></td></tr>`;
      for (const bench of benches) {
        const result = getBenchResult(shift, bench);
        const disabled = !!shift.finalized;
        const off = !!shift.inactive[bench];
        const assignedName = getBenchAssignment(shift, bench);
        const partialValue = result.done ? formatNumber(result.partialTotal) : "—";
        html += `<tr class="bench-row ${off ? "off-shift" : ""}" data-product="${product}" data-bench-row="${safe(bench)}"><td class="bench-cell ${result.complete && !off ? "completed" : ""}"><div class="bench-name-line">${benchIdentityMarkup(shift, bench, disabled)}<span class="best-bench-badge" data-best-bench-badge hidden>TOP ${product}</span><span class="bench-completion" data-completion="${safe(bench)}">${off ? "OFF SHIFT" : `${result.done}/${result.required} hrs`}</span></div>${actualVarianceMarkup(bench)}${operatorNoteInput(shift, bench, assignedName, disabled, "bench-operator-note", off)}</td>`;
        const smokeCount = off ? 0 : shift.singleOp[bench] ? 1 : 2;
        html += `<td class="status-cell"><div class="status-cell-stack"><div class="status-controls">${statusInput(bench, "single", !!shift.singleOp[bench], disabled || off, "1 op", assignedName)}${statusInput(bench, "inactive", off, disabled, "Off shift", assignedName)}</div>${smokeBreakChecklistMarkup(shift, `bench:${bench}`, smokeCount, disabled || off)}</div></td>`;
        for (const hour of schedule.hours) {
          const count = shift.entries[bench][hour.index];
          const hourDisabled = !!shift.hourDisabled[bench][hour.index];
          if (hourDisabled) {
            html += `<td class="count-cell hour-off"><div class="hour-control"><span>OFF</span><button type="button" class="hour-off-button is-off" data-action="hour-off" data-bench="${safe(bench)}" data-hour="${hour.index}" ${disabled || off ? "disabled" : ""} aria-label="Enable ${safe(assignedName)} hour ${hour.index + 1}">ON</button></div></td>`;
          } else {
          html += `<td class="count-cell"><div class="hour-control"><input class="count-input ${countClass(shift, bench, hour.index, count)}" type="text" inputmode="numeric" pattern="[0-9]{1,3}" autocomplete="off" value="${count === null ? "" : safe(count)}" placeholder="—" data-action="count" data-bench="${safe(bench)}" data-hour="${hour.index}" aria-label="${safe(assignedName)}, hour ${hour.index + 1}, target ${goalFor(shift, bench, hour.index)}, enter 0 to 999" ${disabled || off ? "disabled" : ""}><button type="button" class="hour-off-button" data-action="hour-off" data-bench="${safe(bench)}" data-hour="${hour.index}" ${disabled || off ? "disabled" : ""} aria-label="Exclude ${safe(assignedName)} hour ${hour.index + 1}" title="Exclude this hour">−</button></div></td>`;
          }
        }
        html += `<td class="total-cell ${off || !result.done ? "pending" : ""}" data-total-bench="${safe(bench)}">${off ? "OFF" : `<span class="bench-total-value">${partialValue}</span><small class="bench-total-progress">${result.done}/${result.required} hrs</small>`}</td>${actualInputMarkup(shift, bench)}</tr>`;
      }
      html += `<tr class="product-total-row" data-product="${product}"><td colspan="2">${product} HOURLY TOTAL</td>`;
      for (const hour of schedule.hours) html += `<td class="product-total-hour" data-hour-total="${product}:${hour.index}">0</td>`;
      html += `<td class="product-total-grand pending" data-grand-product="${product}">INCOMPLETE</td>${actualsColumnVisible ? '<td class="actual-col"></td>' : ""}</tr>`;
    }
    html += "</tbody>";
    table.innerHTML = html;

    let mobile = `<div class="mobile-bench-edit-toolbar"><span>BENCH / OPS NOTE</span>${benchEditButton(shift)}</div>`;
    for (const product of PRODUCTS) {
      const benches = benchesForProduct(shift, product);
      mobile += `<section class="mobile-group" data-product="${product}"><div class="mobile-group-head"><span>${product} BENCHES</span><span>${benches.length} benches · 120 / hr</span></div>`;
      for (const bench of benches) {
        const result = getBenchResult(shift, bench);
        const off = !!shift.inactive[bench];
        const disabled = !!shift.finalized;
        const partialValue = result.done ? formatNumber(result.partialTotal) : "—";
        const assignedName = getBenchAssignment(shift, bench);
        const smokeCount = off ? 0 : shift.singleOp[bench] ? 1 : 2;
        mobile += `<article class="mobile-bench-card ${off ? "off-shift" : ""}" data-product="${product}" data-bench-row="${safe(bench)}"><div class="mobile-bench-head"><div class="mobile-bench-info"><div class="mobile-bench-title">${benchIdentityMarkup(shift, bench, disabled, true)}<span class="best-bench-badge" data-best-bench-badge hidden>TOP ${product}</span><span data-completion="${safe(bench)}">${off ? "OFF SHIFT" : `${result.done}/${result.required} hrs`}</span></div>${actualVarianceMarkup(bench)}${operatorNoteInput(shift, bench, assignedName, disabled, "bench-operator-note", off)}</div><div class="mobile-status-stack"><div class="mobile-status-controls">${statusInput(bench, "single", !!shift.singleOp[bench], disabled || off, "1 op", assignedName)}${statusInput(bench, "inactive", off, disabled, "Off shift", assignedName)}</div>${smokeBreakChecklistMarkup(shift, `bench:${bench}`, smokeCount, disabled || off)}</div></div><div class="mobile-hours">`;
        for (const hour of schedule.hours) {
          const count = shift.entries[bench][hour.index];
          const hourOff = !!shift.hourDisabled[bench][hour.index];
          const goal = goalFor(shift, bench, hour.index);
          if (hourOff) {
            mobile += `<div class="mobile-hour-cell hour-off"><div class="mobile-hour-meta">H${hour.index + 1} ${hour.break ? '<span class="break-label">BRK</span>' : ""}</div><span class="mobile-hour-off-label">OFF</span><button type="button" class="hour-off-button is-off" data-action="hour-off" data-bench="${safe(bench)}" data-hour="${hour.index}" ${disabled || off ? "disabled" : ""} aria-label="Enable ${safe(bench)} hour ${hour.index + 1}">ON</button></div>`;
          } else {
            mobile += `<div class="mobile-hour-cell"><div class="mobile-hour-meta"><span>H${hour.index + 1} · ${timeText(hour.from)}</span>${hour.break ? '<span class="break-label">BRK</span>' : ""}</div><div class="mobile-hour-input-row"><input class="count-input ${countClass(shift, bench, hour.index, count)}" type="text" inputmode="numeric" pattern="[0-9]{1,3}" autocomplete="off" value="${count === null ? "" : safe(count)}" placeholder="—" data-action="count" data-bench="${safe(bench)}" data-hour="${hour.index}" aria-label="${safe(bench)}, hour ${hour.index + 1}, target ${goal}, enter 0 to 999" ${disabled || off ? "disabled" : ""}><button type="button" class="hour-off-button" data-action="hour-off" data-bench="${safe(bench)}" data-hour="${hour.index}" ${disabled || off ? "disabled" : ""} aria-label="Exclude ${safe(bench)} hour ${hour.index + 1}" title="Exclude this hour">−</button></div></div>`;
          }
        }
        const totalText = off ? "OFF SHIFT" : `<span class="bench-total-value">${partialValue}</span><small class="bench-total-progress">parts · ${result.done}/${result.required} hrs</small>`;
        mobile += `</div><div class="mobile-bench-foot"><span>Shift total</span><strong class="${off || !result.done ? "pending" : ""}" data-total-bench="${safe(bench)}">${totalText}</strong></div>${mobileActualInputMarkup(shift, bench, assignedName)}</article>`;
      }
      mobile += `<div class="mobile-hourly-totals"><strong>${product} hourly totals</strong><div class="mobile-total-grid">`;
      for (const hour of schedule.hours) {
        mobile += `<div class="mobile-total-item"><span>H${hour.index + 1}${hour.break ? " · break" : ""}</span><b data-hour-total="${product}:${hour.index}">0</b></div>`;
      }
      mobile += `</div></div>`;
      mobile += `<div class="mobile-product-total"><span>${product} SHIFT TOTAL</span><span class="pending" data-grand-product="${product}">INCOMPLETE</span></div></section>`;
    }
    mobileBoard.innerHTML = mobile;
    applyFilter();
    renderFinalizeState();
  }

  function applyFilter() {
    for (const button of document.querySelectorAll(".filter-button")) {
      const selected = button.dataset.filter === activeFilter;
      button.classList.toggle("active", selected);
      button.setAttribute("aria-selected", String(selected));
    }
    for (const item of document.querySelectorAll("[data-product]")) {
      item.hidden = activeFilter !== "ALL" && item.dataset.product !== activeFilter;
    }
  }

  function refreshSummaries() {
    const shift = activeShift();
    if (!shift) return;
    const schedule = getSchedule(shift.date, shift.shift);
    const progress = shiftProgress(shift);
    const operators = operatorEstimate(shift);
    el("operatorTotal").textContent = operators.total;
    el("operatorBreakdown").textContent = `${operators.benchOperators} at benches · ${operators.taskOperators} on other tasks`;
    renderTaskStaffing(shift);
    el("completionNote").classList.toggle("complete", progress.complete);
    el("completionNote").querySelector("span:last-child").textContent = progress.complete ? "All active hours are complete" : "Complete every active hour to unlock final shift totals";
    renderShiftPerformance(shift, schedule);

    for (const bench of BENCHES) {
      const result = getBenchResult(shift, bench);
      for (const label of document.querySelectorAll(`[data-completion="${bench}"]`)) {
        label.textContent = result.inactive ? "OFF SHIFT" : `${result.done}/${result.required} hrs`;
      }
      for (const label of document.querySelectorAll(`[data-total-bench="${bench}"]`)) {
        if (result.inactive) {
          label.textContent = label.closest(".mobile-bench-foot") ? "OFF SHIFT" : "OFF";
        } else {
          const amount = result.done ? formatNumber(result.partialTotal) : "—";
          const mobile = !!label.closest(".mobile-bench-foot");
          label.innerHTML = `<span class="bench-total-value">${amount}</span><small class="bench-total-progress">${mobile ? "parts · " : ""}${result.done}/${result.required} hrs</small>`;
        }
        label.classList.toggle("pending", !result.done || result.inactive);
      }
      updateActualVarianceDisplay(shift, bench);
    }

    let allProductsComplete = true;
    for (const product of PRODUCTS) {
      const summary = productBenchResult(shift, product);
      allProductsComplete &&= summary.complete;
      el(`${product.toLowerCase()}GrandTotal`).textContent = summary.complete ? formatNumber(summary.total) : "—";
      for (const hour of schedule.hours) {
        const hourly = benchesForProduct(shift, product).reduce((sum, bench) => {
          if (shift.inactive[bench] || shift.hourDisabled[bench][hour.index]) return sum;
          return sum + Number(shift.entries[bench][hour.index] || 0);
        }, 0);
        for (const total of document.querySelectorAll(`[data-hour-total="${product}:${hour.index}"]`)) total.textContent = formatNumber(hourly);
      }
      for (const total of document.querySelectorAll(`[data-grand-product="${product}"]`)) {
        total.textContent = summary.complete ? formatNumber(summary.total) : "INCOMPLETE";
        total.classList.toggle("pending", !summary.complete);
      }
    }

    for (const input of document.querySelectorAll('[data-action="count"]')) {
      const bench = input.dataset.bench;
      const index = Number(input.dataset.hour);
      input.classList.remove("is-target", "is-amber", "is-under");
      const statusClass = countClass(shift, bench, index, shift.entries[bench][index]);
      if (statusClass) input.classList.add(statusClass);
      const value = shift.entries[bench][index];
      input.value = value === null ? "" : value;
    }
    renderFinalizeState(progress, allProductsComplete);
  }

  function renderFinalizeState(progress = null) {
    const shift = activeShift();
    if (!shift) return;
    const result = progress || shiftProgress(shift);
    const allComplete = result.complete;
    const button = el("finalizeButton");
    const title = el("finalizeTitle");
    const message = el("finalizeMessage");
    if (shift.finalized) {
      title.textContent = "This shift is saved";
      message.textContent = "Final totals are saved in shift history. Reopen the shift to make a correction.";
      button.innerHTML = 'Reopen shift <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M15.5 7A6 6 0 0 0 5 5.5L3.5 7M3.5 7V3.5M3.5 7H7M4.5 13A6 6 0 0 0 15 14.5l1.5-1.5M16.5 13v3.5M16.5 13H13" /></svg>';
      button.disabled = false;
      button.className = "button button-quiet";
    } else {
      title.textContent = allComplete ? "All active counts are in" : "Ready when all counts are in";
      message.textContent = allComplete ? "Review the hourly totals, then save this shift to history." : `Complete all active bench hours to unlock final shift totals. ${result.done} of ${result.required} entries are in.`;
      button.innerHTML = 'Finalize shift <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m7 4 6 6-6 6" /></svg>';
      button.disabled = !allComplete;
      button.className = "button button-primary";
    }
  }

  function setSyncState(kind, label) {
    const root = el("syncState");
    root.className = `sync-state ${kind === "online" ? "is-online" : kind === "syncing" ? "is-syncing" : kind === "error" ? "is-error" : ""}`;
    el("syncLabel").textContent = label;
    el("footerSync").textContent = connected ? (kind === "error" ? "Sync needs attention" : kind === "syncing" ? "Syncing changes across devices…" : "Changes are live across devices") : "Changes save automatically on this device";
  }

  function renderPresence() {
    const button = el("presenceButton");
    if (!button) return;
    let devices = [];
    if (connected && liveChannel) {
      const presenceState = liveChannel.presenceState() || {};
      devices = Object.entries(presenceState).map(([key, metadata]) => {
        const latest = Array.isArray(metadata) ? metadata[metadata.length - 1] : metadata;
        return { key, label: latest?.deviceLabel || `Device · ${key.slice(-4).toUpperCase()}`, current: key === deviceId };
      }).sort((a, b) => Number(b.current) - Number(a.current) || a.label.localeCompare(b.label));
    }
    el("presenceCount").textContent = connected ? String(devices.length) : "—";
    el("presencePopoverCount").textContent = connected ? String(devices.length) : "—";
    button.title = connected ? `${devices.length} device${devices.length === 1 ? "" : "s"} connected` : "Connect the shared board to see devices";
    const list = el("presenceList");
    if (!connected) {
      list.innerHTML = '<li class="presence-empty">Connect the shared board to see devices.</li>';
    } else if (!devices.length) {
      list.innerHTML = '<li class="presence-empty">Waiting for connected devices…</li>';
    } else {
      list.innerHTML = devices.map((device) => `<li><span>${safe(device.label)}</span>${device.current ? "<small>THIS DEVICE</small>" : ""}</li>`).join("");
    }
  }

  function activityDateHeading(timestamp) {
    const date = new Date(timestamp);
    const today = new Date();
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    if (localDateString(date) === localDateString(today)) return "Today";
    if (localDateString(date) === localDateString(yesterday)) return "Yesterday";
    return new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(date);
  }

  function activityTime(timestamp) {
    const date = new Date(timestamp);
    return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" }).format(date);
  }

  function renderActivity() {
    const status = el("activityStatus");
    const list = el("activityList");
    if (!status || !list) return;
    status.classList.toggle("is-error", !!activityError);
    if (activityError) status.textContent = activityError;
    else if (!connected) status.textContent = "Showing activity saved in this browser. Connect the shared board for live group history.";
    else if (activityLoading) status.textContent = "Loading shared activity…";
    else if (activityLive) status.textContent = "Live · new changes appear here";
    else status.textContent = activityItems.length ? "Recent shared activity" : "No shared activity recorded yet.";

    const rows = activitySort([...activityItems]);
    if (!rows.length) {
      list.innerHTML = `<li class="activity-empty">${connected ? "Changes made to the board will appear here." : "Changes on this device will appear here."}</li>`;
    } else {
      let previousDate = "";
      list.innerHTML = rows.map((row) => {
        const group = activityDateHeading(row.created_at);
        const heading = group === previousDate ? "" : `<li class="activity-day-heading">${safe(group)}</li>`;
        previousDate = group;
        const shift = state.shifts[row.shift_id];
        const parsedShift = parseShiftId(row.shift_id);
        const shiftDate = shift?.date || parsedShift.date;
        const shiftName = shift?.shift || parsedShift.shift;
        const team = shiftTeamName(shiftDate, shiftName);
        const shiftLabel = `${shortDate(shiftDate)} · ${shiftName} · ${shiftTeamEmoji(team)} ${team}`;
        const pendingLabel = row._pending ? " · waiting to sync" : "";
        return `${heading}<li class="activity-entry"><span class="activity-marker" aria-hidden="true"></span><button class="activity-entry-button" type="button" data-activity-shift="${safe(row.shift_id)}" title="Open ${safe(shiftLabel)}"><span class="activity-entry-main"><strong>${safe(row.summary || "Board updated")}</strong><time datetime="${safe(row.created_at)}" title="${safe(new Date(row.created_at).toLocaleString())}">${safe(activityTime(row.created_at))}</time></span><span class="activity-entry-meta">${safe(shiftLabel)} · ${safe(row.actor_label || "Device")}${safe(pendingLabel)}</span></button></li>`;
      }).join("");
    }
    const more = el("activityMoreButton");
    more.hidden = !connected || !activityHasMore;
    more.disabled = activityLoading;
    more.textContent = activityLoading ? "Loading…" : "Load older activity";
  }

  function startActivityRealtime() {
    if (!connected || !client || activityChannel) return;
    const suffix = `${deviceId.slice(-5)}-${Math.random().toString(36).slice(2, 6)}`;
    activityChannel = client.channel(`cell-spacer-activity-${suffix}`)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: ACTIVITY_TABLE }, (payload) => {
        if (payload.new?.id) mergeActivityRows([payload.new]);
      })
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          activityLive = true;
          activityError = "";
          renderActivity();
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          activityLive = false;
          activityError = "Live activity updates are unavailable. The log can still be refreshed when you reopen it.";
          renderActivity();
        }
      });
  }

  async function loadActivityPage(reset = false) {
    if (!connected || !client || activityLoading) {
      renderActivity();
      return;
    }
    if (reset) {
      activityOffset = 0;
      activityHasMore = false;
      activityItems = [...state.activity];
    }
    activityLoading = true;
    activityError = "";
    renderActivity();
    const start = activityOffset;
    try {
      const { data, error } = await client.from(ACTIVITY_TABLE)
        .select("id,created_at,shift_id,actor_label,action,summary,details")
        .order("created_at", { ascending: false })
        .range(start, start + 49);
      if (error) throw error;
      mergeActivityRows(data || []);
      activityOffset += (data || []).length;
      activityHasMore = (data || []).length === 50;
    } catch (error) {
      activityError = activityErrorText(error);
    } finally {
      activityLoading = false;
      renderActivity();
    }
  }

  function openActivitySidebar() {
    if (activitySidebarOpen) return;
    activitySidebarOpen = true;
    const sidebar = el("activitySidebar");
    const backdrop = el("activityBackdrop");
    sidebar.inert = false;
    sidebar.setAttribute("aria-hidden", "false");
    sidebar.classList.add("is-open");
    backdrop.hidden = false;
    requestAnimationFrame(() => backdrop.classList.add("is-open"));
    el("activityButton").setAttribute("aria-expanded", "true");
    document.body.classList.add("activity-open");
    renderActivity();
    el("activityCloseButton").focus();
    if (connected) {
      startActivityRealtime();
      loadActivityPage(true);
      flushPendingActivity();
    }
  }

  function closeActivitySidebar() {
    if (!activitySidebarOpen) return;
    activitySidebarOpen = false;
    const sidebar = el("activitySidebar");
    const backdrop = el("activityBackdrop");
    sidebar.classList.remove("is-open");
    sidebar.setAttribute("aria-hidden", "true");
    sidebar.inert = true;
    backdrop.classList.remove("is-open");
    setTimeout(() => { if (!activitySidebarOpen) backdrop.hidden = true; }, 240);
    el("activityButton").setAttribute("aria-expanded", "false");
    document.body.classList.remove("activity-open");
    activityChannel?.unsubscribe();
    activityChannel = null;
    activityLive = false;
    el("activityButton").focus();
  }

  function openShiftFromActivity(id) {
    benchEditMode = false;
    let shift = state.shifts[id];
    if (!shift) {
      const parsed = parseShiftId(id);
      shift = blankShift(parsed.date, parsed.shift);
      state.shifts[id] = shift;
      state.loadedShifts[id] = false;
    }
    state.currentId = id;
    saveLocal();
    render();
    closeActivitySidebar();
    if (connected && !sessionLoadedShiftIds.has(id)) {
      loadShiftDetails(id).catch((error) => {
        console.error("Could not load shift from activity history", error);
        showToast("Could not load this shift from the shared board. Check your connection and try again.");
      });
    }
  }

  function showToast(message) {
    const toast = el("toast");
    toast.textContent = message;
    toast.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("visible"), 3400);
  }

  function queueWrite(key, timestamp) {
    if (!client || !connected) return;
    setSyncState("syncing", "Syncing live board…");
    clearTimeout(writeTimers.get(key));
    const timer = setTimeout(() => {
      writeTimers.delete(key);
      const row = { id: key, value: cellValueForKey(key), updated_at: state.cellTimestamps[key] || timestamp };
      syncChain = syncChain.then(async () => {
        if (!client || !connected) return;
        const { error } = await client.from(TABLE).upsert(row, { onConflict: "id" });
        if (error) throw error;
      }).then(() => {
        if (writeTimers.size === 0) setSyncState("online", "Live · all devices");
      }).catch((error) => {
        console.error("Board sync failed", error);
        setSyncState("error", "Sync issue · tap to reconnect");
      });
    }, 300);
    writeTimers.set(key, timer);
  }

  async function fetchCells(pattern = null) {
    const pageSize = 1000;
    const rows = [];
    for (let offset = 0; ; offset += pageSize) {
      let query = client.from(TABLE).select("id,value,updated_at");
      if (pattern !== null) query = query.like("id", pattern);
      const { data, error } = await query.range(offset, offset + pageSize - 1);
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < pageSize) return rows;
    }
  }

  function fetchShiftMetadata() {
    return fetchCells("%::meta");
  }

  function fetchShiftCells(id) {
    return fetchCells(`${id}::%`);
  }

  function fetchAllCells() {
    return fetchCells();
  }

  function mergeRemoteRows(rows) {
    const remote = new Map((rows || []).map((row) => [row.id, row]));
    for (const row of rows || []) {
      const localTime = state.cellTimestamps[row.id] ? Date.parse(state.cellTimestamps[row.id]) : 0;
      const remoteTime = Date.parse(row.updated_at || "1970-01-01T00:00:00Z");
      if (remoteTime > localTime || !state.cellTimestamps[row.id]) {
        const applied = readRemoteIntoLocal(row);
        if (applied) state.cellTimestamps[row.id] = row.updated_at || new Date().toISOString();
      }
    }
    return remote;
  }

  async function syncLocalShiftCells(shift, remoteRows) {
    if (!client || !connected) return;
    const remote = new Map((remoteRows || []).map((row) => [row.id, row]));
    seedLocalTimestamps(shift);
    const pending = [];
    for (const key of allCellKeys(shift)) {
      if (!shouldSyncCell(shift, key)) continue;
      const existing = remote.get(key);
      const localTime = Date.parse(state.cellTimestamps[key] || "1970-01-01T00:00:00Z");
      const remoteTime = existing ? Date.parse(existing.updated_at || "1970-01-01T00:00:00Z") : 0;
      if (!existing || localTime > remoteTime) pending.push({ id: key, value: cellValue(shift, key), updated_at: state.cellTimestamps[key] });
    }
    for (let start = 0; start < pending.length; start += 500) {
      const rows = pending.slice(start, start + 500).map((row) => {
        const latestTimestamp = state.cellTimestamps[row.id];
        return latestTimestamp && Date.parse(latestTimestamp) > Date.parse(row.updated_at)
          ? { id: row.id, value: cellValueForKey(row.id), updated_at: latestTimestamp }
          : row;
      });
      const { error } = await client.from(TABLE).upsert(rows, { onConflict: "id" });
      if (error) throw error;
    }
    saveLocal();
  }

  async function loadShiftDetails(id) {
    if (!connected || !client || sessionLoadedShiftIds.has(id)) return;
    const shift = state.shifts[id];
    if (!shift) return;
    const rows = await fetchShiftCells(id);
    mergeRemoteRows(rows);
    state.loadedShifts[id] = true;
    sessionLoadedShiftIds.add(id);
    await syncLocalShiftCells(shift, rows);
    cacheFinalizedShiftPerformance(shift);
    if (state.currentId === id) render();
  }

  function refreshSharedBoardData() {
    if (!connected || !client || !state.currentId) return Promise.resolve();
    if (sharedRefreshPromise) return sharedRefreshPromise;
    const currentId = state.currentId;
    setSyncState("syncing", "Refreshing live board…");
    const refresh = (async () => {
      const [metadataRows, currentRows] = await Promise.all([
        fetchShiftMetadata(),
        fetchShiftCells(currentId),
      ]);
      mergeRemoteRows(metadataRows || []);
      mergeRemoteRows(currentRows || []);
      const shift = state.shifts[currentId];
      if (shift) {
        state.loadedShifts[currentId] = true;
        sessionLoadedShiftIds.add(currentId);
        await syncLocalShiftCells(shift, currentRows || []);
        cacheFinalizedShiftPerformance(shift);
      }
      saveLocal();
      if (state.currentId === currentId) render();
      if (activitySidebarOpen) {
        startActivityRealtime();
        loadActivityPage(true);
      }
      if (connected && client && !liveChannelNeedsReconnect) setSyncState("online", "Live · all devices");
    })();
    sharedRefreshPromise = refresh
      .catch((error) => {
        liveChannelNeedsReconnect = true;
        console.error("Could not refresh the shared board", error);
        setSyncState("error", "Sync issue · reconnecting…");
      })
      .finally(() => { sharedRefreshPromise = null; });
    return sharedRefreshPromise;
  }

  function reconnectSharedBoard() {
    if (!state.config || !navigator.onLine) return Promise.resolve();
    if (sharedReconnectPromise) return sharedReconnectPromise;
    sharedReconnectPromise = connectToCloud(state.config)
      .catch((error) => {
        console.error("Could not restore the shared board connection", error);
        stopCloudConnection();
        setSyncState("error", "Connection lost · tap to reconnect");
      })
      .finally(() => { sharedReconnectPromise = null; });
    return sharedReconnectPromise;
  }

  function stopCloudConnection() {
    connected = false;
    sharedBoardReady = false;
    liveChannelNeedsReconnect = false;
    liveChannel?.unsubscribe();
    liveChannel = null;
    activityChannel?.unsubscribe();
    activityChannel = null;
    activityLive = false;
    client = null;
    renderPresence();
    renderActivity();
  }

  async function connectToCloud(config) {
    if (!window.supabase?.createClient) throw new Error("The Supabase client did not load. Check your internet connection and refresh the page.");
    if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(config.url)) throw new Error("Enter a valid Supabase Project URL, such as https://your-project.supabase.co.");
    if (!config.key || config.key.length < 10) throw new Error("Enter the public anon or publishable key for this Supabase project.");
    state.config = config;
    saveLocal();
    setSyncState("syncing", "Connecting to shared board…");
    connected = false;
    sharedBoardReady = false;
    liveChannelNeedsReconnect = false;
    liveChannel?.unsubscribe();
    liveChannel = null;
    activityChannel?.unsubscribe();
    activityChannel = null;
    activityLive = false;
    client = window.supabase.createClient(config.url, config.key, { auth: { persistSession: false, autoRefreshToken: false } });
    let resolveRealtime;
    let rejectRealtime;
    let initialSubscriptionComplete = false;
    const realtimeReady = new Promise((resolve, reject) => { resolveRealtime = resolve; rejectRealtime = reject; });
    const realtimeTimer = setTimeout(() => rejectRealtime(new Error("Realtime did not connect. Check that cell_spacer_cells is in the Supabase Realtime publication.")), 12000);
    liveChannel = client.channel("cell-spacer-live-board", { config: { presence: { key: deviceId } } })
      .on("presence", { event: "sync" }, renderPresence)
      .on("presence", { event: "join" }, renderPresence)
      .on("presence", { event: "leave" }, renderPresence)
      .on("postgres_changes", { event: "*", schema: "public", table: TABLE }, (payload) => {
        const row = payload.new;
        if (!row?.id) return;
        const localTime = state.cellTimestamps[row.id] ? Date.parse(state.cellTimestamps[row.id]) : 0;
        const remoteTime = Date.parse(row.updated_at || "1970-01-01T00:00:00Z");
        if (remoteTime <= localTime) return;
        const applied = readRemoteIntoLocal(row);
        if (!applied) return;
        state.cellTimestamps[row.id] = row.updated_at;
        saveLocal();
        if (applied.shift.id === state.currentId) render();
      }).subscribe((status) => {
      if (status === "SUBSCRIBED") {
        liveChannelNeedsReconnect = false;
        if (!initialSubscriptionComplete) {
          initialSubscriptionComplete = true;
          resolveRealtime();
        }
        if (connected) trackDevicePresence();
        if (connected && sharedBoardReady) refreshSharedBoardData();
      }
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        if (sharedBoardReady) {
          liveChannelNeedsReconnect = true;
          setSyncState("error", "Live connection interrupted · reconnecting…");
        }
        else rejectRealtime(new Error("Realtime could not subscribe. Check the Supabase Realtime publication and table permissions."));
      }
    });
    try {
      await realtimeReady;
    } finally {
      clearTimeout(realtimeTimer);
    }
    connected = true;
    trackDevicePresence();
    renderPresence();
    let metadataRows;
    let activeRows;
    try {
      [metadataRows, activeRows] = await Promise.all([fetchShiftMetadata(), fetchShiftCells(state.currentId)]);
    } catch (error) {
      throw new Error(error.message.includes("does not exist") ? "The shared board table is missing. Run supabase/migrations/001_shared_board.sql in your project's SQL editor first." : error.message);
    }
    const remoteMetadata = mergeRemoteRows(metadataRows || []);
    mergeRemoteRows(activeRows || []);
    const activeId = state.currentId;
    state.loadedShifts[activeId] = true;
    sessionLoadedShiftIds.add(activeId);
    const pendingMetadata = [];
    for (const shift of Object.values(state.shifts)) {
      seedLocalTimestamps(shift);
      if (shift.id === activeId) continue;
      const key = cellId(shift);
      const existing = remoteMetadata.get(key);
      const localTime = Date.parse(state.cellTimestamps[key] || "1970-01-01T00:00:00Z");
      const remoteTime = existing ? Date.parse(existing.updated_at || "1970-01-01T00:00:00Z") : 0;
      if (!existing || localTime > remoteTime) pendingMetadata.push({ id: key, value: cellValue(shift, key), updated_at: state.cellTimestamps[key] });
    }
    saveLocal();
    if (pendingMetadata.length) {
      const { error: pushError } = await client.from(TABLE).upsert(pendingMetadata, { onConflict: "id" });
      if (pushError) throw new Error(pushError.message);
    }
    await syncLocalShiftCells(state.shifts[activeId], activeRows || []);
    sharedBoardReady = true;
    setSyncState("online", "Live · all devices");
    el("shareButton").hidden = false;
    render();
    flushPendingActivity();
    if (activitySidebarOpen) {
      startActivityRealtime();
      loadActivityPage(true);
    }
    return { shifts: metadataRows?.length || 0, currentCells: activeRows?.length || 0 };
  }

  function configFromHash() {
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const url = hash.get("supabase");
    const key = hash.get("key");
    return url && key ? { url, key } : null;
  }

  function makeShareLink() {
    const base = `${window.location.origin}${window.location.pathname}${window.location.search}`;
    return `${base}#supabase=${encodeURIComponent(state.config.url)}&key=${encodeURIComponent(state.config.key)}`;
  }

  async function copyShareLink() {
    try {
      await navigator.clipboard.writeText(makeShareLink());
      showToast("Live board link copied. Anyone with the link can view and edit counts.");
    } catch (error) {
      showToast(makeShareLink());
    }
  }

  function nextShift() {
    let dateText = activeShift().date;
    let shiftName = activeShift().shift;
    for (let attempts = 0; attempts < 12; attempts += 1) {
      const index = SHIFT_ORDER.indexOf(shiftName);
      if (index < SHIFT_ORDER.length - 1) shiftName = SHIFT_ORDER[index + 1];
      else {
        const date = new Date(`${dateText}T12:00:00`);
        date.setDate(date.getDate() + 1);
        dateText = localDateString(date);
        shiftName = "AM";
      }
      const existing = state.shifts[shiftId(dateText, shiftName)];
      if (!existing || !existing.finalized) {
        if (!confirmFutureShift(dateText, shiftName)) return;
        chooseShift(dateText, shiftName);
        showToast(existing ? "Opened the saved shift in progress." : "New shift board is ready.");
        return;
      }
    }
    showToast("No new shift slot was found. Choose a date and shift manually.");
  }

  function handleCountInput(input) {
    delete input.dataset.arrowSelected;
    const shift = activeShift();
    if (!shift || shift.finalized) return;
    const bench = input.dataset.bench;
    const index = Number(input.dataset.hour);
    if (shift.inactive[bench] || shift.hourDisabled[bench][index]) return;
    const raw = input.value;
    if (raw !== "" && !/^\d{1,3}$/.test(raw)) return;
    const count = raw === "" ? null : Number(raw);
    const previous = shift.entries[bench][index] ?? null;
    if (Object.is(previous, count)) return;
    shift.entries[bench][index] = Number.isFinite(count) ? count : null;
    touchCell(shift, cellId(shift, bench, index));
    queueCountActivity(shift, bench, index, previous, Number.isFinite(count) ? count : null);
    refreshSummaries();
  }

  function handleActualCountInput(input) {
    delete input.dataset.arrowSelected;
    const shift = activeShift();
    const bench = input.dataset.bench;
    if (!shift?.finalized || !BENCHES.includes(bench)) return;
    const raw = input.value;
    if (raw !== "" && !/^\d{1,5}$/.test(raw)) return;
    const actual = raw === "" ? null : Number(raw);
    const previous = shift.actualCounts?.[bench] ?? null;
    if (Object.is(previous, actual)) return;
    shift.actualCounts ||= {};
    shift.actualCounts[bench] = actual;
    touchCell(shift, cellId(shift, bench, "actual"));
    for (const matchingInput of document.querySelectorAll('[data-action="actual-count"]')) {
      if (matchingInput.dataset.bench === bench) matchingInput.value = actual === null ? "" : String(actual);
    }
    updateActualVarianceDisplay(shift, bench);
  }

  function sanitizeActualInput(input) {
    if (/^\d{0,5}$/.test(input.value)) return;
    const shift = activeShift();
    const current = shift?.actualCounts?.[input.dataset.bench];
    input.value = current === null || current === undefined ? "" : String(current);
  }

  function logActualCountChange(input) {
    const shift = activeShift();
    if (!shift) return;
    const beforeText = input.dataset.actualBefore;
    delete input.dataset.actualBefore;
    if (beforeText === undefined) return;
    const before = beforeText === "" ? null : Number(beforeText);
    const after = shift.actualCounts?.[input.dataset.bench] ?? null;
    if (Object.is(before, after)) return;
    const assignedName = getBenchAssignment(shift, input.dataset.bench);
    const beforeLabel = before === null ? "blank" : formatNumber(before);
    const afterLabel = after === null ? "blank" : formatNumber(after);
    addActivity(shift, "actual_count", `${assignedName} actual scanner count: ${beforeLabel} → ${afterLabel}`, {
      bench: assignedName,
      from: before,
      to: after,
    });
  }

  function sanitizeCountInput(input) {
    const raw = input.value;
    if (!/^\d{0,3}$/.test(raw)) {
      const shift = activeShift();
      const count = shift?.entries[input.dataset.bench]?.[Number(input.dataset.hour)];
      input.value = count === null || count === undefined ? "" : String(count);
    }
  }

  function countInputForHour(row, hourIndex) {
    return [...row.querySelectorAll('input[data-action="count"]')]
      .find((candidate) => Number(candidate.dataset.hour) === hourIndex && !candidate.disabled) || null;
  }

  function adjacentCountInput(input, key) {
    const root = table.contains(input) ? table : mobileBoard;
    const shift = activeShift();
    if (!shift) return null;
    const rows = [...root.querySelectorAll("[data-bench-row]")]
      .filter((row) => !row.hidden && !row.closest("[hidden]"));
    const rowIndex = rows.indexOf(input.closest("[data-bench-row]"));
    const hourCount = getSchedule(shift.date, shift.shift).hours.length;
    const currentHour = Number(input.dataset.hour);
    if (rowIndex < 0 || !Number.isInteger(currentHour)) return null;

    if (key === "ArrowUp" || key === "ArrowDown") {
      const step = key === "ArrowUp" ? -1 : 1;
      for (let index = rowIndex + step; index >= 0 && index < rows.length; index += step) {
        const candidate = countInputForHour(rows[index], currentHour);
        if (candidate) return candidate;
      }
      return null;
    }

    const step = key === "ArrowLeft" ? -1 : 1;
    let benchIndex = rowIndex;
    let hourIndex = currentHour + step;
    while (benchIndex >= 0 && benchIndex < rows.length) {
      while (hourIndex >= 0 && hourIndex < hourCount) {
        const candidate = countInputForHour(rows[benchIndex], hourIndex);
        if (candidate) return candidate;
        hourIndex += step;
      }
      benchIndex += step;
      hourIndex = step > 0 ? 0 : hourCount - 1;
    }
    return null;
  }

  function adjacentActualInput(input, key) {
    const root = table.contains(input) ? table : mobileBoard;
    const rows = [...root.querySelectorAll("[data-bench-row]")]
      .filter((row) => !row.hidden && !row.closest("[hidden]"));
    const rowIndex = rows.indexOf(input.closest("[data-bench-row]"));
    if (rowIndex < 0) return null;
    const step = key === "ArrowUp" || key === "ArrowLeft" ? -1 : 1;
    for (let index = rowIndex + step; index >= 0 && index < rows.length; index += step) {
      const candidate = rows[index].querySelector('input[data-action="actual-count"]');
      if (candidate && !candidate.disabled) return candidate;
    }
    return null;
  }

  function handleCountArrowNavigation(event) {
    const input = event.target;
    if (!input.matches('input[data-action="count"]')) return;
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
      delete input.dataset.arrowSelected;
      return;
    }
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;

    if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && input.dataset.arrowSelected !== "true") {
      const start = input.selectionStart;
      const end = input.selectionEnd;
      if (start !== end) return;
      if (event.key === "ArrowLeft" && start > 0) return;
      if (event.key === "ArrowRight" && end < input.value.length) return;
    }

    const target = adjacentCountInput(input, event.key);
    if (!target) return;
    event.preventDefault();
    target.focus();
    target.select();
    target.dataset.arrowSelected = "true";
  }

  function handleActualArrowNavigation(event) {
    const input = event.target;
    if (!input.matches('input[data-action="actual-count"]')) return;
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
      delete input.dataset.arrowSelected;
      return;
    }
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;

    if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && input.dataset.arrowSelected !== "true") {
      const start = input.selectionStart;
      const end = input.selectionEnd;
      if (start !== end) return;
      if (event.key === "ArrowLeft" && start > 0) return;
      if (event.key === "ArrowRight" && end < input.value.length) return;
    }

    const target = adjacentActualInput(input, event.key);
    if (!target) return;
    event.preventDefault();
    target.focus();
    target.select();
    target.dataset.arrowSelected = "true";
  }

  function csvCell(value) {
    const text = value === null || value === undefined ? "" : String(value);
    return `"${text.replace(/"/g, '""')}"`;
  }

  function csvLine(values) {
    return values.map(csvCell).join(",");
  }

  function shiftHasData(shift) {
    return shift.finalized || String(shift.shiftNotes || "").trim() || Object.values(shift.notes || {}).some((note) => String(note || "").trim()) || VARIABLE_TASKS.some((task) => taskOperatorCount(shift, task) > 0) || FIXED_TASKS.some((task) => !fixedTaskIncluded(shift, task.key)) || BENCHES.some((bench) => shift.inactive[bench] || shift.singleOp[bench]
      || shift.hourDisabled[bench]?.some(Boolean)
      || shift.entries[bench]?.some((count) => count !== null && count !== undefined));
  }

  function exportRowsForShift(shift) {
    const schedule = getSchedule(shift.date, shift.shift);
    const headers = ["Record type", "Production date", "Weekday", "Shift", "Shift team", "Saved", "Shift notes", "Product", "Bench", "Operators", "Operator names", "Bench status", "Hours complete", "Required hours", "Shift total"];
    for (let index = 0; index < 8; index += 1) headers.push(`Hour ${index + 1} time`, `Hour ${index + 1} count`, `Hour ${index + 1} target`, `Hour ${index + 1} result`);
    headers.push("Task", "Task operators", "Estimated shift operators", "Task operator names", "Break cover", "Actual scanned", "Actual minus reported");
    const lines = [csvLine(headers)];
    const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "short" }).format(new Date(`${shift.date}T12:00:00`));
    const base = [shift.date, weekday, shift.shift, shiftTeamName(shift.date, shift.shift), shift.finalized ? "Yes" : "No", shift.shiftNotes || ""];

    const exportBenches = PRODUCTS.flatMap((product) => benchesForProduct(shift, product));
    for (const bench of exportBenches) {
      const product = getBenchProduct(shift, bench);
      const assignedName = getBenchAssignment(shift, bench);
      const result = getBenchResult(shift, bench);
      const hours = [];
      for (let index = 0; index < 8; index += 1) {
        const hour = schedule.hours[index];
        if (!hour) {
          hours.push("", "", "", "");
          continue;
        }
        const count = shift.entries[bench][index];
        const off = !!shift.inactive[bench] || !!shift.hourDisabled[bench][index];
        const status = shift.inactive[bench] ? "Off shift" : shift.hourDisabled[bench][index] ? "Disabled" : count === null || count === undefined ? "Missing" : Number(count) >= goalFor(shift, bench, index) ? "On target" : "Under target";
        hours.push(`${timeText(hour.from)}–${timeText(hour.to)}${hour.break ? " (break)" : ""}`, off || count === null || count === undefined ? "" : count, off ? "" : goalFor(shift, bench, index), off ? status : count === null || count === undefined ? "" : status);
      }
      const benchStatus = result.inactive ? "Off shift" : result.complete ? "Complete" : "Incomplete";
      const comparison = actualComparison(shift, bench);
      const actual = shift.actualCounts?.[bench] ?? "";
      lines.push(csvLine(["Bench", ...base, product, assignedName, shift.singleOp[bench] ? "1" : "2", shift.notes?.[bench] || "", benchStatus, result.done, result.required, result.inactive ? "" : result.partialTotal, ...hours, "", "", "", "", actual, comparison?.difference ?? "", ""]));
    }

    for (const product of PRODUCTS) {
      const benches = benchesForProduct(shift, product);
      const totals = schedule.hours.map((hour) => benches.reduce((sum, bench) => shift.inactive[bench] || shift.hourDisabled[bench][hour.index] ? sum : sum + Number(shift.entries[bench][hour.index] || 0), 0));
      const complete = productBenchResult(shift, product);
      const hourlyCells = [];
      for (let index = 0; index < 8; index += 1) {
        const hour = schedule.hours[index];
        hourlyCells.push(hour ? `${timeText(hour.from)}–${timeText(hour.to)}${hour.break ? " (break)" : ""}` : "", hour ? totals[index] : "", "", "");
      }
      lines.push(csvLine(["Product hourly total", ...base, product, ...Array(7).fill(""), ...hourlyCells, ...Array(7).fill("")]));
      lines.push(csvLine(["Product shift total", ...base, product, "", "", "", complete.complete ? "Complete" : "Incomplete", "", "", complete.complete ? complete.total : "", ...Array(32).fill(""), ...Array(7).fill("")]));
    }
    const estimatedOperators = operatorEstimate(shift).total;
    for (const task of [
      { name: TASK_LABELS.firewall, key: "firewall", operators: taskOperatorCount(shift, "firewall") },
      { name: TASK_LABELS.xray, key: "xray", operators: taskOperatorCount(shift, "xray") },
      { name: "CS01", key: "cs01", operators: fixedTaskIncluded(shift, "cs01") ? 2 : 0 },
      { name: "CS02", key: "cs02", operators: fixedTaskIncluded(shift, "cs02") ? 1 : 0 },
    ]) {
      lines.push(csvLine(["Task staffing", ...base, "", ...Array(7).fill(""), ...Array(32).fill(""), task.name, task.operators, estimatedOperators, shift.notes?.[`task:${task.key}`] || "", shift.notes?.[`task:${task.key}:break-cover`] || "", "", ""]));
    }
    return lines.join("\r\n");
  }

  function updateTaskOperators(task, value) {
    const shift = activeShift();
    if (!shift || shift.finalized || !VARIABLE_TASKS.includes(task)) return;
    const previous = taskOperatorCount(shift, task);
    const next = normalizeTaskOperatorCount(value);
    if (previous === next) {
      renderTaskStaffing(shift);
      return;
    }
    shift.taskOperators ||= { firewall: 0, xray: 0 };
    shift.taskOperators[task] = next;
    touchCell(shift, cellId(shift));
    const label = TASK_LABELS[task] || task;
    addActivity(shift, "task_staffing", `${label} operators: ${previous} → ${next}`, { task: label, from: previous, to: next });
    refreshSummaries();
    renderHistory(shift);
  }

  function updateFixedTask(task, included) {
    const shift = activeShift();
    const details = FIXED_TASKS.find((item) => item.key === task);
    if (!shift || shift.finalized || !details) return;
    const previous = fixedTaskIncluded(shift, task);
    if (previous === included) return;
    shift.taskOperators ||= { firewall: 0, xray: 0, cs01: true, cs02: true };
    shift.taskOperators[task] = included;
    touchCell(shift, cellId(shift));
    addActivity(shift, "task_staffing", `${task.toUpperCase()} ${included ? "included in" : "removed from"} shift staffing (${included ? details.operators : 0} operators)`, {
      task: task.toUpperCase(),
      from: previous ? details.operators : 0,
      to: included ? details.operators : 0,
    });
    refreshSummaries();
    renderHistory(shift);
  }

  function updateOperatorNote(input) {
    const shift = activeShift();
    const key = input.dataset.noteKey;
    if (!shift || shift.finalized || !NOTE_KEYS.includes(key)) return;
    const next = input.value;
    shift.notes ||= {};
    const previous = String(shift.notes[key] || "");
    if (previous === next) return;
    shift.notes[key] = next;
    touchCell(shift, cellId(shift, key, "note"));
  }

  function logOperatorNoteChange(input) {
    const shift = activeShift();
    if (!shift) return;
    const previous = input.dataset.noteBefore;
    const current = String(shift.notes?.[input.dataset.noteKey] || "");
    delete input.dataset.noteBefore;
    if (previous === undefined || previous === current) return;
    const label = input.dataset.noteLabel || input.dataset.noteKey;
    const isBreakCover = input.dataset.noteType === "break-cover";
    addActivity(shift, isBreakCover ? "break_cover" : "operator_note", `${isBreakCover ? "Break cover" : "Operator names"} updated for ${label}`, { item: label });
  }

  function downloadCsv(filename, content) {
    const blob = new Blob(["\uFEFF", content], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportFilename(shifts, all = false) {
    const suffix = localDateString();
    if (all) return `cell-spacer-all-shifts-${suffix}.csv`;
    const shift = shifts[0];
    return `cell-spacer-${shift.date}-${shift.shift.toLowerCase()}.csv`;
  }

  function reportCountLevel(count, target) {
    const attainment = Number(count) / target * 100;
    if (attainment >= 100) return "blue";
    return attainment >= 90 ? "amber" : "red";
  }

  function drawRoundedRect(context, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);
    context.beginPath();
    context.moveTo(x + r, y);
    context.lineTo(x + width - r, y);
    context.quadraticCurveTo(x + width, y, x + width, y + r);
    context.lineTo(x + width, y + height - r);
    context.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
    context.lineTo(x + r, y + height);
    context.quadraticCurveTo(x, y + height, x, y + height - r);
    context.lineTo(x, y + r);
    context.quadraticCurveTo(x, y, x + r, y);
    context.closePath();
  }

  function drawShiftReport(shift) {
    const schedule = getSchedule(shift.date, shift.shift);
    const orderedBenches = PRODUCTS.flatMap((product) => benchesForProduct(shift, product));
    const margin = 58;
    const metaBottom = 126;
    const legendY = 165;
    const tableY = 210;
    const headerHeight = 58;
    const rowHeight = 35;
    const subtotalHeight = 43;
    const tableHeight = headerHeight + orderedBenches.length * rowHeight + PRODUCTS.length * subtotalHeight;
    const height = tableY + tableHeight + 48;
    const width = height;
    const contentWidth = width - margin * 2;
    const benchWidth = contentWidth * 0.22;
    const totalWidth = contentWidth * 0.16;
    const hourWidth = (contentWidth - benchWidth - totalWidth) / schedule.hours.length;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("Could not create the report image.");

    const palette = {
      blue: { fill: "#e7f3fb", border: "#4f91c7", text: "#1f69a6" },
      amber: { fill: "#f5e1be", border: "#bd7a25", text: "#744a1f" },
      red: { fill: "#ffe6e5", border: "#d36a6a", text: "#a52e35" },
    };
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);

    const date = new Date(`${shift.date}T12:00:00`);
    const dateLabel = new Intl.DateTimeFormat("en-GB", {
      weekday: "long", day: "2-digit", month: "short", year: "numeric",
    }).format(date);
    const team = shiftTeamName(shift.date, shift.shift);
    const teamColors = { Red: "#b44145", Blue: "#3176a8", Green: "#28815e" };
    const shiftMetaX = margin + contentWidth * 0.6;
    const teamMetaX = margin + contentWidth * 0.8;
    context.textBaseline = "alphabetic";
    context.fillStyle = "#81918d";
    context.font = "700 15px 'Segoe UI', Arial, sans-serif";
    context.fillText("PRODUCTION DATE", margin, 43);
    context.fillText("SHIFT", shiftMetaX, 43);
    context.fillText("SHIFT TEAM", teamMetaX, 43);
    context.fillStyle = "#2d4b49";
    context.font = "700 27px 'Segoe UI', Arial, sans-serif";
    context.fillText(dateLabel, margin, 82);
    context.fillText(shift.shift, shiftMetaX, 82);
    context.beginPath();
    context.arc(teamMetaX + 7, 73, 8, 0, Math.PI * 2);
    context.fillStyle = teamColors[team] || "#526b67";
    context.fill();
    context.fillStyle = teamColors[team] || "#526b67";
    context.fillText(team, teamMetaX + 25, 82);
    context.strokeStyle = "#d9e2df";
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(margin, metaBottom);
    context.lineTo(width - margin, metaBottom);
    context.stroke();

    const legend = [
      { label: "≥100% target", level: "blue" },
      { label: "90–99%", level: "amber" },
      { label: "<90%", level: "red" },
    ];
    let legendX = margin;
    context.textBaseline = "middle";
    context.font = "600 17px 'Segoe UI', Arial, sans-serif";
    for (const item of legend) {
      const colors = palette[item.level];
      drawRoundedRect(context, legendX, legendY - 10, 25, 20, 4);
      context.fillStyle = colors.fill;
      context.fill();
      context.strokeStyle = colors.border;
      context.lineWidth = 1.5;
      context.stroke();
      context.fillStyle = "#637873";
      context.fillText(item.label, legendX + 34, legendY);
      legendX += 34 + context.measureText(item.label).width + 34;
    }

    const columns = [
      { label: "BENCH", x: margin, width: benchWidth, align: "left" },
      ...schedule.hours.map((hour) => ({ label: `HOUR ${hour.index + 1}`, hour, x: 0, width: hourWidth, align: "center" })),
      { label: "SHIFT TOTAL", x: 0, width: totalWidth, align: "center" },
    ];
    let columnX = margin + benchWidth;
    for (let index = 1; index < columns.length - 1; index += 1) {
      columns[index].x = columnX;
      columnX += hourWidth;
    }
    columns[columns.length - 1].x = margin + benchWidth + schedule.hours.length * hourWidth;

    const drawGridCell = (x, y, cellWidth, cellHeight, fill = "#ffffff") => {
      context.fillStyle = fill;
      context.fillRect(x, y, cellWidth, cellHeight);
      context.strokeStyle = "#dbe3e1";
      context.lineWidth = 1;
      context.strokeRect(x + 0.5, y + 0.5, cellWidth, cellHeight);
    };
    for (const column of columns) {
      drawGridCell(column.x, tableY, column.width, headerHeight, "#f0f5f3");
      context.fillStyle = "#4f6a66";
      context.textAlign = column.align;
      context.textBaseline = "middle";
      if (column.hour?.break) {
        context.font = "700 17px 'Segoe UI', Arial, sans-serif";
        context.fillText(column.label, column.x + column.width / 2, tableY + 24);
        context.font = "500 14px 'Segoe UI', Arial, sans-serif";
        context.fillStyle = "#8a9a96";
        context.fillText("BREAK", column.x + column.width / 2, tableY + 43);
      } else if (column.label === "SHIFT TOTAL") {
        context.font = "700 16px 'Segoe UI', Arial, sans-serif";
        context.fillText("SHIFT", column.x + column.width / 2, tableY + 22);
        context.fillText("TOTAL", column.x + column.width / 2, tableY + 42);
      } else {
        context.font = "700 17px 'Segoe UI', Arial, sans-serif";
        context.fillText(column.label, column.align === "left" ? column.x + 12 : column.x + column.width / 2, tableY + headerHeight / 2);
      }
    }

    let rowY = tableY + headerHeight;
    for (const product of PRODUCTS) {
      const benches = benchesForProduct(shift, product);
      let productTotal = 0;
      for (const bench of benches) {
        const result = getBenchResult(shift, bench);
        const inactive = !!shift.inactive[bench];
        productTotal += inactive ? 0 : result.partialTotal;
        const rowFill = inactive ? "#edf0ef" : "#ffffff";
        drawGridCell(margin, rowY, benchWidth, rowHeight, rowFill);
        context.fillStyle = inactive ? "#75817e" : "#355250";
        context.font = "700 18px 'Segoe UI', Arial, sans-serif";
        context.textAlign = "left";
        context.textBaseline = "middle";
        context.fillText(getBenchAssignment(shift, bench), margin + 12, rowY + rowHeight / 2);

        let enteredActual = 0;
        let enteredTarget = 0;
        for (const hour of schedule.hours) {
          const x = margin + benchWidth + hour.index * hourWidth;
          drawGridCell(x, rowY, hourWidth, rowHeight, rowFill);
          const count = shift.entries[bench][hour.index];
          if (inactive) continue;
          if (shift.hourDisabled[bench][hour.index]) {
            context.fillStyle = "#85918e";
            context.font = "600 13px 'Segoe UI', Arial, sans-serif";
            context.textAlign = "center";
            context.fillText("OFF", x + hourWidth / 2, rowY + rowHeight / 2);
            continue;
          }
          if (count === null || count === undefined || count === "") continue;
          const numericCount = Number(count);
          enteredActual += numericCount;
          enteredTarget += goalFor(shift, bench, hour.index);
          const level = reportCountLevel(numericCount, goalFor(shift, bench, hour.index));
          const colors = palette[level];
          const inset = 6;
          drawRoundedRect(context, x + inset, rowY + 5, hourWidth - inset * 2, rowHeight - 10, 5);
          context.fillStyle = colors.fill;
          context.fill();
          context.strokeStyle = colors.border;
          context.lineWidth = 1.5;
          context.stroke();
          context.fillStyle = colors.text;
          context.font = "700 18px 'Segoe UI', Arial, sans-serif";
          context.textAlign = "center";
          context.textBaseline = "middle";
          context.fillText(formatNumber(numericCount), x + hourWidth / 2, rowY + rowHeight / 2);
        }

        const totalX = margin + benchWidth + schedule.hours.length * hourWidth;
        drawGridCell(totalX, rowY, totalWidth, rowHeight, rowFill);
        context.textAlign = "center";
        context.textBaseline = "middle";
        if (inactive) {
          context.fillStyle = "#75817e";
          context.font = "700 14px 'Segoe UI', Arial, sans-serif";
          context.fillText("OFF", totalX + totalWidth / 2, rowY + rowHeight / 2);
        } else if (result.done > 0 && enteredTarget > 0) {
          const level = reportCountLevel(enteredActual, enteredTarget);
          context.fillStyle = palette[level].text;
          context.font = "800 19px 'Segoe UI', Arial, sans-serif";
          context.fillText(formatNumber(result.partialTotal), totalX + totalWidth / 2, rowY + rowHeight / 2);
        }
        rowY += rowHeight;
      }

      const totalX = margin + benchWidth + schedule.hours.length * hourWidth;
      context.fillStyle = "#f3f8f6";
      context.fillRect(margin, rowY, contentWidth, subtotalHeight);
      context.strokeStyle = "#dbe3e1";
      context.lineWidth = 1;
      context.strokeRect(margin + 0.5, rowY + 0.5, contentWidth, subtotalHeight);
      context.fillStyle = "#315e59";
      context.textAlign = "left";
      context.textBaseline = "middle";
      context.font = "800 16px 'Segoe UI', Arial, sans-serif";
      context.fillText(`${product} SHIFT TOTAL`, margin + 12, rowY + subtotalHeight / 2);
      context.fillStyle = "#244f4a";
      context.textAlign = "center";
      context.font = "800 20px 'Segoe UI', Arial, sans-serif";
      context.fillText(`${formatNumber(productTotal)} parts`, totalX + totalWidth / 2, rowY + subtotalHeight / 2);
      rowY += subtotalHeight;
    }
    return canvas;
  }

  async function exportCurrentShiftImage() {
    const current = activeShift();
    if (!current) return;
    const shiftIdToExport = current.id;
    if (connected) await loadShiftDetails(shiftIdToExport);
    const shift = state.shifts[shiftIdToExport];
    if (!shift) throw new Error("The selected shift could not be loaded.");
    const canvas = drawShiftReport(shift);
    const blob = await new Promise((resolve, reject) => {
      if (!canvas.toBlob) {
        reject(new Error("This browser cannot create a PNG image."));
        return;
      }
      canvas.toBlob((result) => result ? resolve(result) : reject(new Error("The PNG image could not be created.")), "image/png");
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `cell-spacer-${shift.date}-${shift.shift.toLowerCase()}.png`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("Current shift report downloaded as a PNG image.");
  }

  async function exportCurrentShift() {
    const shift = activeShift();
    if (!shift) return;
    if (connected) await loadShiftDetails(shift.id);
    downloadCsv(exportFilename([shift]), exportRowsForShift(shift));
    showToast("Current shift exported as CSV for Excel.");
  }

  async function exportAllShifts() {
    if (connected) {
      const rows = await fetchAllCells();
      mergeRemoteRows(rows);
      for (const shift of Object.values(state.shifts)) {
        state.loadedShifts[shift.id] = true;
        sessionLoadedShiftIds.add(shift.id);
      }
      saveLocal();
      render();
    }
    const shifts = Object.values(state.shifts).filter(shiftHasData).sort((a, b) => a.date.localeCompare(b.date) || SHIFT_ORDER.indexOf(a.shift) - SHIFT_ORDER.indexOf(b.shift));
    if (!shifts.length) {
      showToast("There are no shifts with saved counts to export yet.");
      return;
    }
    const csv = [
      ...exportRowsForShift(shifts[0]).split("\r\n").slice(0, 1),
      ...shifts.flatMap((shift) => exportRowsForShift(shift).split("\r\n").slice(1)),
    ].join("\r\n");
    downloadCsv(exportFilename(shifts, true), csv);
    showToast(`${shifts.length} shift${shifts.length === 1 ? "" : "s"} exported as CSV for Excel.`);
  }

  function closePresence() {
    el("presenceControl").classList.remove("open");
    el("presenceButton").setAttribute("aria-expanded", "false");
  }

  function togglePresence() {
    const control = el("presenceControl");
    const open = control.classList.toggle("open");
    el("presenceButton").setAttribute("aria-expanded", String(open));
  }

  function handleActionClick(event) {
    const editButton = event.target.closest('[data-action="toggle-bench-edit"]');
    if (editButton) {
      const shift = activeShift();
      if (!shift || shift.finalized) return;
      benchEditMode = !benchEditMode;
      render();
      return;
    }
    const stepper = event.target.closest("[data-task-step]");
    if (stepper) {
      const task = stepper.dataset.task;
      updateTaskOperators(task, taskOperatorCount(activeShift(), task) + Number(stepper.dataset.taskStep));
      return;
    }
    const button = event.target.closest('[data-action="hour-off"]');
    if (!button) return;
    const shift = activeShift();
    if (!shift || shift.finalized) return;
    const bench = button.dataset.bench;
    if (shift.inactive[bench]) return;
    const index = Number(button.dataset.hour);
    const wasDisabled = !!shift.hourDisabled[bench][index];
    shift.hourDisabled[bench][index] = !shift.hourDisabled[bench][index];
    touchCell(shift, cellId(shift, bench, index));
    const assignedName = getBenchAssignment(shift, bench);
    addActivity(shift, "hour_status", `${assignedName} · Hour ${index + 1} ${wasDisabled ? "returned to totals" : "excluded from totals"}`, { bench: assignedName, hour: index + 1, wasDisabled, isDisabled: !wasDisabled });
    render();
  }

  function handleStatusChange(input) {
    const shift = activeShift();
    if (!shift || shift.finalized) return;
    const bench = input.dataset.bench;
    const assignedName = getBenchAssignment(shift, bench);
    const action = input.dataset.action;
    if (action === "single") {
      if (shift.inactive[bench]) return;
      const previous = !!shift.singleOp[bench];
      shift.singleOp[bench] = input.checked;
      touchCell(shift, cellId(shift, bench));
      addActivity(shift, "operator", `${assignedName} operator target: ${previous ? "1" : "2"} → ${input.checked ? "1" : "2"} for this shift`, { bench: assignedName, from: previous ? 1 : 2, to: input.checked ? 1 : 2 });
    } else if (action === "inactive") {
      const wasInactive = !!shift.inactive[bench];
      shift.inactive[bench] = input.checked;
      touchCell(shift, cellId(shift, bench));
      addActivity(shift, "bench_status", `${assignedName} ${input.checked ? "taken out of" : "returned to"} the shift`, { bench: assignedName, wasInactive, isInactive: input.checked });
    } else return;
    render();
  }

  function handleSmokeBreakChange(input) {
    const shift = activeShift();
    if (!shift || shift.finalized || shiftTeamName(shift.date, shift.shift) !== "Red") return;
    const scope = input.dataset.scope || "";
    const operatorIndex = Number(input.dataset.operatorIndex);
    const bench = scope.startsWith("bench:") ? scope.slice(6) : "";
    const operatorCount = BENCHES.includes(bench) && !shift.inactive[bench] ? (shift.singleOp[bench] ? 1 : 2) : 0;
    if (!Number.isInteger(operatorIndex) || operatorIndex < 0 || operatorIndex >= operatorCount || operatorIndex >= smokeBreakScopeCapacity(scope)) return;
    shift.smokeBreaks ||= {};
    shift.smokeBreaks[scope] ||= [];
    const previous = !!shift.smokeBreaks[scope][operatorIndex];
    const next = !!input.checked;
    if (previous === next) return;
    shift.smokeBreaks[scope][operatorIndex] = next;
    touchCell(shift, smokeBreakCellId(shift, scope, operatorIndex));
    for (const checkbox of document.querySelectorAll('[data-action="smoke-break"]')) {
      if (checkbox.dataset.scope === scope && Number(checkbox.dataset.operatorIndex) === operatorIndex) checkbox.checked = next;
    }
    const person = smokeBreakPersonLabel(shift, scope, operatorIndex);
    addActivity(shift, "smoke_break", `${person} break ${next ? "marked used" : "unmarked"}`, {
      person,
      scope,
      operator: operatorIndex + 1,
      taken: next,
    });
  }

  function handleBenchAssignmentChange(input) {
    const shift = activeShift();
    const bench = input.dataset.bench;
    if (!shift || shift.finalized || !BENCHES.includes(bench)) return;
    const previous = getBenchAssignment(shift, bench);
    const previousProduct = previous.startsWith("MLA ") ? "MLA" : "EMA";
    const previousSuffix = previous.slice(4);
    const product = input.dataset.action === "bench-product" ? input.value : previousProduct;
    const suffix = input.dataset.action === "bench-name" ? input.value.trim().toUpperCase() : previousSuffix;
    if (!/^(MLA|EMA)$/.test(product) || !/^[A-Z0-9_-]{1,8}$/.test(suffix)) {
      showToast("Enter a bench code using 1–8 letters, numbers, dashes, or underscores.");
      render();
      return;
    }
    const next = `${product} ${suffix}`;
    const duplicate = BENCHES.some((other) => other !== bench && getBenchAssignment(shift, other).toUpperCase() === next.toUpperCase());
    if (duplicate) {
      showToast(`${next} is already assigned to another bench. Choose a unique label.`);
      render();
      return;
    }
    if (previous === next) return;
    shift.benchAssignments ||= {};
    shift.benchAssignments[bench] = next;
    touchCell(shift, cellId(shift, bench));
    addActivity(shift, "bench_assignment", `Bench changed from ${previous} to ${next}`, { bench: next, from: previous, to: next });
    render();
  }

  function updateShiftNote() {
    const shift = activeShift();
    if (!shift || shift.finalized) return;
    const next = el("shiftNotes").value;
    if (String(shift.shiftNotes || "") === next) return;
    shift.shiftNotes = next;
    touchCell(shift, shiftNoteCellId(shift));
  }

  function logShiftNoteChange() {
    const shift = activeShift();
    if (!shift) return;
    const before = el("shiftNotes").dataset.noteBefore;
    const current = String(shift.shiftNotes || "");
    delete el("shiftNotes").dataset.noteBefore;
    if (before === undefined || before === current) return;
    addActivity(shift, "shift_note", "Shift notes updated");
    renderHistory(shift);
  }

  function setupEvents() {
    dateInput.addEventListener("change", () => {
      const dateText = dateInput.value || localDateString();
      const shiftName = shiftSelect.value;
      if (confirmFutureShift(dateText, shiftName)) chooseShift(dateText, shiftName);
    });
    shiftSelect.addEventListener("change", () => {
      const dateText = dateInput.value || localDateString();
      const shiftName = shiftSelect.value;
      if (confirmFutureShift(dateText, shiftName)) chooseShift(dateText, shiftName);
    });
    el("historySelect").addEventListener("change", (event) => {
      const id = event.target.value;
      if (id && state.shifts[id]) {
        const shift = state.shifts[id];
        if (!confirmFutureShift(shift.date, shift.shift)) return;
        benchEditMode = false;
        state.currentId = id;
        saveLocal();
        render();
        if (connected && !sessionLoadedShiftIds.has(id)) {
          showToast(`Loading ${shift.shift} shift details…`);
          loadShiftDetails(id).catch((error) => {
            console.error("Could not load shift details", error);
            showToast("Could not load this shift from the shared board. Check your connection and try again.");
          });
        }
      }
    });
    el("newShiftButton").addEventListener("click", nextShift);
    el("actualsToggle").addEventListener("click", () => {
      actualsColumnVisible = !actualsColumnVisible;
      render();
    });
    for (const root of [table, mobileBoard, el("taskStaffing")]) {
      root.addEventListener("focusin", (event) => {
        if (event.target.matches("[data-note-key]")) event.target.dataset.noteBefore = event.target.value;
      });
      root.addEventListener("input", (event) => {
        if (event.target.matches("[data-note-key]")) updateOperatorNote(event.target);
      });
      root.addEventListener("change", (event) => {
        if (event.target.matches("[data-note-key]")) logOperatorNoteChange(event.target);
      });
    }
    for (const root of [table, mobileBoard]) {
      root.addEventListener("keydown", handleCountArrowNavigation);
      root.addEventListener("keydown", handleActualArrowNavigation);
      root.addEventListener("focusout", (event) => {
        if (event.target.matches('input[data-action="count"], input[data-action="actual-count"]')) delete event.target.dataset.arrowSelected;
      });
      root.addEventListener("pointerdown", (event) => {
        if (event.target.matches('input[data-action="count"], input[data-action="actual-count"]')) delete event.target.dataset.arrowSelected;
      });
    }
    table.addEventListener("focusin", (event) => { if (event.target.matches('[data-action="actual-count"]')) event.target.dataset.actualBefore = event.target.value; });
    mobileBoard.addEventListener("focusin", (event) => { if (event.target.matches('[data-action="actual-count"]')) event.target.dataset.actualBefore = event.target.value; });
    table.addEventListener("input", (event) => {
      if (event.target.matches('[data-action="count"]')) { sanitizeCountInput(event.target); handleCountInput(event.target); }
      else if (event.target.matches('[data-action="actual-count"]')) { sanitizeActualInput(event.target); handleActualCountInput(event.target); }
    });
    mobileBoard.addEventListener("input", (event) => {
      if (event.target.matches('[data-action="count"]')) { sanitizeCountInput(event.target); handleCountInput(event.target); }
      else if (event.target.matches('[data-action="actual-count"]')) { sanitizeActualInput(event.target); handleActualCountInput(event.target); }
    });
    table.addEventListener("change", (event) => {
      if (event.target.matches('[data-action="count"]')) flushCountActivityForInput(event.target);
      else if (event.target.matches('[data-action="actual-count"]')) logActualCountChange(event.target);
      else if (event.target.matches('[data-action="bench-product"], [data-action="bench-name"]')) handleBenchAssignmentChange(event.target);
      else if (event.target.matches('input[type="checkbox"][data-action="smoke-break"]')) handleSmokeBreakChange(event.target);
      else if (event.target.matches('input[type="checkbox"][data-action]')) handleStatusChange(event.target);
    });
    mobileBoard.addEventListener("change", (event) => {
      if (event.target.matches('[data-action="count"]')) flushCountActivityForInput(event.target);
      else if (event.target.matches('[data-action="actual-count"]')) logActualCountChange(event.target);
      else if (event.target.matches('[data-action="bench-product"], [data-action="bench-name"]')) handleBenchAssignmentChange(event.target);
      else if (event.target.matches('input[type="checkbox"][data-action="smoke-break"]')) handleSmokeBreakChange(event.target);
      else if (event.target.matches('input[type="checkbox"][data-action]')) handleStatusChange(event.target);
    });
    table.addEventListener("click", handleActionClick);
    mobileBoard.addEventListener("click", handleActionClick);
    el("taskStaffing").addEventListener("click", handleActionClick);
    el("taskStaffing").addEventListener("change", (event) => {
      if (event.target.matches("[data-task-count]")) updateTaskOperators(event.target.dataset.taskCount, event.target.value);
      else if (event.target.matches("[data-fixed-task]")) updateFixedTask(event.target.dataset.fixedTask, event.target.checked);
    });
    el("shiftNotes").addEventListener("focusin", () => { el("shiftNotes").dataset.noteBefore = el("shiftNotes").value; });
    el("shiftNotes").addEventListener("input", updateShiftNote);
    el("shiftNotes").addEventListener("change", logShiftNoteChange);
    for (const button of document.querySelectorAll(".filter-button")) {
      button.addEventListener("click", () => { activeFilter = button.dataset.filter; applyFilter(); });
    }
    el("finalizeButton").addEventListener("click", () => {
      const shift = activeShift();
      if (!shift) return;
      const wasFinalized = !!shift.finalized;
      if (shift.finalized) {
        if (!window.confirm("Reopen this saved shift? The shift will be editable again.")) return;
        shift.finalized = false;
        shift.savedPerformance = null;
      } else {
        if (!finalizeShift(shift)) return;
      }
      touchCell(shift, cellId(shift));
      addActivity(shift, shift.finalized ? "shift_finalized" : "shift_reopened", `${shift.shift} shift ${shift.finalized ? "finalized" : "reopened"}`, { wasFinalized, isFinalized: shift.finalized });
      render();
      showToast(shift.finalized ? "Shift totals saved to history." : "Shift reopened for editing.");
    });
    el("connectButton").addEventListener("click", () => {
      el("supabaseUrl").value = state.config?.url || "";
      el("supabaseKey").value = state.config?.key || "";
      el("connectionError").textContent = "";
      el("connectModal").showModal();
    });
    el("shareButton").addEventListener("click", copyShareLink);
    el("presenceButton").addEventListener("click", togglePresence);
    el("activityButton").addEventListener("click", () => activitySidebarOpen ? closeActivitySidebar() : openActivitySidebar());
    el("activityCloseButton").addEventListener("click", closeActivitySidebar);
    el("activityBackdrop").addEventListener("click", closeActivitySidebar);
    el("activityMoreButton").addEventListener("click", () => loadActivityPage(false));
    el("activityList").addEventListener("click", (event) => {
      const entry = event.target.closest("[data-activity-shift]");
      if (entry) openShiftFromActivity(entry.dataset.activityShift);
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        lastHiddenAt = Date.now();
        for (const key of [...pendingCountActivity.keys()]) commitCountActivity(key);
        return;
      }

      updateCurrentDateTime();
      if (!state.config) return;
      if (!navigator.onLine) {
        liveChannelNeedsReconnect = true;
        setSyncState("error", "Offline · changes saved on this device");
        return;
      }

      const hiddenDuration = lastHiddenAt === null ? 0 : Date.now() - lastHiddenAt;
      lastHiddenAt = null;
      if (hiddenDuration >= 15000 || !connected || !sharedBoardReady || liveChannelNeedsReconnect) {
        reconnectSharedBoard();
      } else {
        refreshSharedBoardData();
      }
    });
    window.addEventListener("online", () => {
      if (state.config) reconnectSharedBoard();
    });
    window.addEventListener("offline", () => {
      if (!state.config) return;
      liveChannelNeedsReconnect = true;
      setSyncState("error", "Offline · changes saved on this device");
    });
    document.addEventListener("click", (event) => {
      if (!el("presenceControl").contains(event.target)) closePresence();
      if (!el("exportWrap").contains(event.target)) {
        el("exportMenu").hidden = true;
        el("exportButton").setAttribute("aria-expanded", "false");
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      closePresence();
      closeActivitySidebar();
      el("exportMenu").hidden = true;
      el("exportButton").setAttribute("aria-expanded", "false");
    });
    el("exportButton").addEventListener("click", () => {
      const menu = el("exportMenu");
      menu.hidden = !menu.hidden;
      el("exportButton").setAttribute("aria-expanded", String(!menu.hidden));
    });
    el("exportImageButton").addEventListener("click", async () => {
      el("exportMenu").hidden = true;
      el("exportButton").setAttribute("aria-expanded", "false");
      try {
        await exportCurrentShiftImage();
      } catch (error) {
        console.error("Could not export shift image", error);
        showToast("Could not create the shift report image. Check your connection and try again.");
      }
    });
    el("exportCurrentButton").addEventListener("click", async () => {
      el("exportMenu").hidden = true;
      el("exportButton").setAttribute("aria-expanded", "false");
      try {
        await exportCurrentShift();
      } catch (error) {
        console.error("Could not export current shift", error);
        showToast("Could not load or export this shift. Check your connection and try again.");
      }
    });
    el("exportAllButton").addEventListener("click", async () => {
      el("exportMenu").hidden = true;
      el("exportButton").setAttribute("aria-expanded", "false");
      try {
        await exportAllShifts();
      } catch (error) {
        console.error("Could not export shifts", error);
        showToast("Could not load or export shift history. Check your connection and try again.");
      }
    });
    el("saveConnectionButton").addEventListener("click", async () => {
      const error = el("connectionError");
      error.textContent = "";
      const config = { url: el("supabaseUrl").value.trim().replace(/\/$/, ""), key: el("supabaseKey").value.trim() };
      el("saveConnectionButton").disabled = true;
      el("saveConnectionButton").textContent = "Connecting…";
      try {
        await connectToCloud(config);
        el("connectModal").close();
        showToast("Shared board connected. Use Share to copy the live link.");
      } catch (connectionError) {
        stopCloudConnection();
        error.textContent = connectionError.message || "Could not connect to this Supabase project.";
        setSyncState("error", "Could not connect");
      } finally {
        el("saveConnectionButton").disabled = false;
        el("saveConnectionButton").textContent = "Connect board";
      }
    });
    el("disconnectButton").addEventListener("click", () => {
      stopCloudConnection();
      state.config = null;
      saveLocal();
      el("shareButton").hidden = true;
      setSyncState("local", "Saved on this device");
      el("connectModal").close();
      showToast("This device will save changes locally.");
    });
  }

  async function start() {
    setupEvents();
    refreshDeviceLabel();
    updateCurrentDateTime();
    window.setInterval(updateCurrentDateTime, 1000);
    const linkedConfig = configFromHash();
    const config = linkedConfig || state.config;
    const today = localDateString();
    const initialShift = shiftForNow(today);
    if (!state.currentId || !state.shifts[state.currentId]) {
      const shift = ensureShift(today, initialShift);
      state.currentId = shift.id;
    }
    applyCurrentBenchRoster(activeShift());
    render();
    saveLocal();
    if (config) {
      el("shareButton").hidden = true;
      try {
        await connectToCloud(config);
      } catch (error) {
        stopCloudConnection();
        console.error("Could not connect to the shared board", error);
        setSyncState("error", "Shared board offline · tap to reconnect");
      }
    }
  }

  start();
})();
