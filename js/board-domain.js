// Shared board rules used by the app and the automated checks.
export const BENCHES = [
    ...Array.from({ length: 16 }, (_, i) => `MLA ${i + 1}`), "MLA D1", "MLA D2",
    ...Array.from({ length: 4 }, (_, i) => `EMA ${i + 1}`),
  ];
export const PRODUCTS = ["MLA", "EMA"];
export const VARIABLE_TASKS = ["firewall", "xray"];
export const TASK_LABELS = { firewall: "Indirect", xray: "X-ray/MD", cs01: "CS01", cs02: "CS02" };
export const TASK_OPERATOR_LIMIT = 99;
export const FIXED_TASKS = [{ key: "cs01", operators: 2 }, { key: "cs02", operators: 1 }];
export const NOTE_KEYS = [
    ...BENCHES,
    ...VARIABLE_TASKS.map((task) => `task:${task}`),
    ...FIXED_TASKS.map((task) => `task:${task.key}`),
    ...FIXED_TASKS.map((task) => `task:${task.key}:break-cover`),
  ];
export const SHIFT_ORDER = ["AM", "PM", "Nights"];
export const SHIFT_COLOR_ANCHOR = "2026-10-26";

  function localDateString(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function dayNumber(dateText) {
    return new Date(`${dateText}T12:00:00`).getDay();
  }

  function shiftForNow(dateText, now = new Date()) {
    const hour = now.getHours();
    const day = dayNumber(dateText);
    if (day === 5) {
      if (hour < 13) return "AM";
      if (hour < 20) return "PM";
      return "Nights";
    }
    if (day === 0) {
      if (hour >= 23 || hour < 6) return "Nights";
      if (hour < 14) return "AM";
      if (hour < 22) return "PM";
      return "Nights";
    }
    if (hour >= 22 || hour < 6) return "Nights";
    if (hour < 14) return "AM";
    return "PM";
  }

  function getSchedule(dateText, shiftName) {
    const day = dayNumber(dateText);
    let start;
    let length;
    if (shiftName === "AM") {
      start = 6;
      length = day === 5 ? 7 : 8;
    } else if (shiftName === "PM") {
      start = day === 5 ? 13 : 14;
      length = day === 5 ? 7 : 8;
    } else {
      start = day === 0 ? 23 : 22;
      length = day === 0 ? 7 : 8;
    }
    const hours = Array.from({ length }, (_, index) => {
      const from = (start + index) % 24;
      const to = (from + 1) % 24;
      return { index, from, to, break: index === 4 };
    });
    return { start, end: (start + length) % 24, length, hours };
  }

  function shiftTeamName(dateText, shiftName) {
    if (shiftName === "Nights") return "Green";
    const [year, month, day] = dateText.split("-").map(Number);
    const dateUtc = Date.UTC(year, month - 1, day);
    const weekday = new Date(dateUtc).getUTCDay();
    const mondayUtc = dateUtc - ((weekday + 6) % 7) * 86400000;
    const [anchorYear, anchorMonth, anchorDay] = SHIFT_COLOR_ANCHOR.split("-").map(Number);
    const anchorUtc = Date.UTC(anchorYear, anchorMonth - 1, anchorDay);
    const weekOffset = Math.floor((mondayUtc - anchorUtc) / (7 * 86400000));
    const anchorWeek = ((weekOffset % 2) + 2) % 2 === 0;
    const isRed = shiftName === "PM" ? anchorWeek : !anchorWeek;
    return isRed ? "Red" : "Blue";
  }

  function shiftTeamEmoji(team) {
    return team === "Red" ? "🔴" : team === "Blue" ? "🔵" : "🟢";
  }

  function timeText(hour) {
    return `${String(hour).padStart(2, "0")}:00`;
  }


  function shiftId(dateText, shiftName) {
    return `${dateText}_${shiftName}`;
  }

  function parseShiftId(id) {
    const underscore = id.indexOf("_");
    return { date: id.slice(0, underscore), shift: id.slice(underscore + 1) };
  }

  function defaultBenchAssignment(bench) {
    if (bench === "MLA 15") return "EMA 5";
    if (bench === "MLA 16") return "EMA 6";
    return bench;
  }

  function normalizeBenchAssignment(value, fallback) {
    const match = String(value || "").trim().match(/^(MLA|EMA)\s+([A-Za-z0-9_-]{1,8})$/i);
    if (!match) return fallback;
    const product = match[1].toUpperCase();
    const name = match[2].toUpperCase();
    return `${product} ${name}`;
  }

  function getBenchAssignment(shift, bench) {
    return normalizeBenchAssignment(shift?.benchAssignments?.[bench], bench);
  }

  function getBenchProduct(shift, bench) {
    return getBenchAssignment(shift, bench).startsWith("MLA ") ? "MLA" : "EMA";
  }

  function getBenchSuffix(shift, bench) {
    return getBenchAssignment(shift, bench).slice(4);
  }

  function benchesForProduct(shift, product) {
    return BENCHES.filter((bench) => getBenchProduct(shift, bench) === product)
      .sort((a, b) => getBenchSuffix(shift, a).localeCompare(getBenchSuffix(shift, b), "en", { numeric: true, sensitivity: "base" }) || a.localeCompare(b, "en", { numeric: true, sensitivity: "base" }));
  }


  function blankShift(dateText, shiftName, useCurrentRoster = false) {
    const schedule = getSchedule(dateText, shiftName);
    return {
      id: shiftId(dateText, shiftName),
      date: dateText,
      shift: shiftName,
      finalized: false,
      createdAt: new Date().toISOString(),
      entries: Object.fromEntries(BENCHES.map((bench) => [bench, Array(schedule.length).fill(null)])),
      actualCounts: Object.fromEntries(BENCHES.map((bench) => [bench, null])),
      smokeBreaks: {},
      hourDisabled: Object.fromEntries(BENCHES.map((bench) => [bench, Array(schedule.length).fill(false)])),
      singleOp: Object.fromEntries(BENCHES.map((bench) => [bench, false])),
      inactive: Object.fromEntries(BENCHES.map((bench) => [bench, false])),
      benchAssignments: Object.fromEntries(BENCHES.map((bench) => [bench, useCurrentRoster ? defaultBenchAssignment(bench) : bench])),
      rosterVersion: useCurrentRoster ? 2 : 1,
      taskOperators: { firewall: 0, xray: 0, cs01: true, cs02: true },
      notes: Object.fromEntries(NOTE_KEYS.map((key) => [key, ""])),
      shiftNotes: "",
    };
  }

  function normalizeTaskOperatorCount(value) {
    const count = Number(value);
    return Number.isFinite(count) ? Math.max(0, Math.min(TASK_OPERATOR_LIMIT, Math.trunc(count))) : 0;
  }

  function taskOperatorCount(shift, task) {
    return normalizeTaskOperatorCount(shift?.taskOperators?.[task]);
  }

  function fixedTaskIncluded(shift, task) {
    return shift?.taskOperators?.[task] !== false;
  }

  function operatorEstimate(shift) {
    const benchOperators = BENCHES.reduce((count, bench) => {
      if (shift.inactive[bench]) return count;
      return count + (shift.singleOp[bench] ? 1 : 2);
    }, 0);
    const fixedOperators = FIXED_TASKS.reduce((count, task) => count + (fixedTaskIncluded(shift, task.key) ? task.operators : 0), 0);
    const taskOperators = VARIABLE_TASKS.reduce((count, task) => count + taskOperatorCount(shift, task), fixedOperators);
    return { benchOperators, taskOperators, total: benchOperators + taskOperators };
  }


  function getBenchResult(shift, bench) {
    const schedule = getSchedule(shift.date, shift.shift);
    if (shift.inactive[bench]) return { inactive: true, complete: true, done: 0, required: 0, total: null, partialTotal: 0 };
    const requiredHours = schedule.hours.filter((hour) => !shift.hourDisabled[bench][hour.index]);
    const done = requiredHours.filter((hour) => shift.entries[bench][hour.index] !== null && shift.entries[bench][hour.index] !== undefined).length;
    const complete = done === requiredHours.length;
    const partialTotal = requiredHours.reduce((sum, hour) => {
      const value = shift.entries[bench][hour.index];
      return value === null || value === undefined ? sum : sum + Number(value || 0);
    }, 0);
    const total = complete ? partialTotal : null;
    return { inactive: false, complete, done, required: requiredHours.length, total, partialTotal };
  }

  function productBenchResult(shift, product) {
    const benches = benchesForProduct(shift, product);
    const results = benches.map((bench) => ({ bench, ...getBenchResult(shift, bench) }));
    const complete = results.every((result) => result.complete);
    const total = complete ? results.reduce((sum, result) => sum + (result.inactive ? 0 : result.total), 0) : null;
    return { benches, results, complete, total };
  }

  function shiftProgress(shift) {
    const schedule = getSchedule(shift.date, shift.shift);
    let required = 0;
    let done = 0;
    for (const bench of BENCHES) {
      if (shift.inactive[bench]) continue;
      for (const hour of schedule.hours) {
        if (shift.hourDisabled[bench][hour.index]) continue;
        required += 1;
        if (shift.entries[bench][hour.index] !== null && shift.entries[bench][hour.index] !== undefined) done += 1;
      }
    }
    return { done, required, complete: done === required };
  }

  function goalFor(shift, bench, index) {
    let goal = shift.singleOp[bench] ? 60 : 120;
    if (index === 4) goal /= 2;
    return goal;
  }

  function countClass(shift, bench, index, count) {
    if (count === null || count === undefined || count === "") return "";
    const attainment = Number(count) / goalFor(shift, bench, index) * 100;
    if (attainment >= 100) return "is-target";
    return attainment >= 90 ? "is-amber" : "is-under";
  }


  function shiftPerformance(shift, schedule) {
    let actual = 0;
    let target = 0;
    let enteredHours = 0;
    const products = Object.fromEntries(PRODUCTS.map((product) => [product, { actual: 0, target: 0, enteredHours: 0 }]));
    const benchPerformance = new Map();
    for (const bench of BENCHES) {
      if (shift.inactive[bench]) continue;
      let total = 0;
      let benchTarget = 0;
      let hours = 0;
      const product = getBenchProduct(shift, bench);
      for (const hour of schedule.hours) {
        if (shift.hourDisabled[bench][hour.index]) continue;
        const count = shift.entries[bench][hour.index];
        if (count === null || count === undefined || count === "") continue;
        const numericCount = Number(count);
        if (!Number.isFinite(numericCount)) continue;
        total += numericCount;
        const hourTarget = goalFor(shift, bench, hour.index);
        benchTarget += hourTarget;
        products[product].actual += numericCount;
        products[product].target += hourTarget;
        products[product].enteredHours += 1;
        target += hourTarget;
        actual += numericCount;
        hours += 1;
        enteredHours += 1;
      }
      if (hours && benchTarget) benchPerformance.set(bench, { attainment: total / benchTarget * 100 });
    }
    const attainment = target ? actual / target * 100 : 0;
    const averages = new Map(PRODUCTS.map((product) => {
      const totals = products[product];
      return [product, totals.enteredHours ? totals.actual / totals.enteredHours : null];
    }));
    return { actual, target, enteredHours, attainment, products, averages, benchPerformance };
  }

  function getFinalizedShiftPerformance(shift) {
    if (!shift?.finalized) return null;
    if (typeof shift.savedPerformance === "number" && Number.isFinite(shift.savedPerformance)) return shift.savedPerformance;
    const metrics = shiftPerformance(shift, getSchedule(shift.date, shift.shift));
    return metrics.target > 0 ? metrics.attainment : null;
  }


function finalizeShift(shift) {
  const progress = shiftProgress(shift);
  if (!progress.complete) return false;
  shift.finalized = true;
  const metrics = shiftPerformance(shift, getSchedule(shift.date, shift.shift));
  shift.savedPerformance = metrics.target > 0 ? metrics.attainment : null;
  return true;
}

export {
  localDateString, dayNumber, shiftForNow, getSchedule, shiftTeamName, shiftTeamEmoji, timeText,
  shiftId, parseShiftId, defaultBenchAssignment, normalizeBenchAssignment, getBenchAssignment,
  getBenchProduct, getBenchSuffix, benchesForProduct, blankShift, normalizeTaskOperatorCount,
  taskOperatorCount, fixedTaskIncluded, operatorEstimate, getBenchResult, productBenchResult,
  shiftProgress, goalFor, countClass, shiftPerformance, getFinalizedShiftPerformance, finalizeShift,
};
