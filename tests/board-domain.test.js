import test from "node:test";
import assert from "node:assert/strict";
import {
  BENCHES, blankShift, countClass, finalizeShift, getBenchResult, getSchedule,
  goalFor, productBenchResult, shiftForNow, shiftPerformance, shiftProgress, shiftTeamName,
} from "../js/board-domain.js";

test("board includes the expected bench roster", () => {
  assert.equal(BENCHES.length, 22);
  assert.ok(BENCHES.includes("MLA D1"));
  assert.ok(BENCHES.includes("MLA D2"));
  assert.deepEqual(BENCHES.slice(-4), ["EMA 1", "EMA 2", "EMA 3", "EMA 4"]);
});

test("Friday AM and PM use seven-hour schedules", () => {
  const am = getSchedule("2026-10-30", "AM");
  const pm = getSchedule("2026-10-30", "PM");
  assert.deepEqual([am.start, am.end, am.length], [6, 13, 7]);
  assert.deepEqual([pm.start, pm.end, pm.length], [13, 20, 7]);
  assert.equal(am.hours[4].break, true);
});

test("Sunday Nights run from 23:00 to 06:00", () => {
  const schedule = getSchedule("2026-11-01", "Nights");
  assert.deepEqual([schedule.start, schedule.end, schedule.length], [23, 6, 7]);
  assert.deepEqual([schedule.hours[0].from, schedule.hours.at(-1).to], [23, 6]);
  assert.equal(shiftForNow("2026-11-01", new Date(2026, 10, 1, 23, 15)), "Nights");
});

test("AM and PM color alternation stays anchored and Nights remain Green", () => {
  assert.equal(shiftTeamName("2026-10-26", "PM"), "Red");
  assert.equal(shiftTeamName("2026-10-26", "AM"), "Blue");
  assert.equal(shiftTeamName("2026-10-26", "Nights"), "Green");
});

test("one-operator and break targets are halved", () => {
  const shift = blankShift("2026-10-26", "AM");
  assert.equal(goalFor(shift, "MLA 1", 0), 120);
  assert.equal(goalFor(shift, "MLA 1", 4), 60);
  shift.singleOp["MLA 1"] = true;
  assert.equal(goalFor(shift, "MLA 1", 0), 60);
  assert.equal(goalFor(shift, "MLA 1", 4), 30);
});

test("hour coloring uses red below 90%, amber from 90%, and blue from 100%", () => {
  const shift = blankShift("2026-10-26", "AM");
  assert.equal(countClass(shift, "MLA 1", 0, 107), "is-under");
  assert.equal(countClass(shift, "MLA 1", 0, 108), "is-amber");
  assert.equal(countClass(shift, "MLA 1", 0, 120), "is-target");
  shift.singleOp["MLA 1"] = true;
  assert.equal(countClass(shift, "MLA 1", 4, 26), "is-under");
  assert.equal(countClass(shift, "MLA 1", 4, 27), "is-amber");
  assert.equal(countClass(shift, "MLA 1", 4, 30), "is-target");
});

test("bench and product totals use entered hours and respect off-shift benches", () => {
  const shift = blankShift("2026-10-26", "AM");
  for (const bench of BENCHES) shift.inactive[bench] = bench !== "MLA 1" && bench !== "EMA 1";
  shift.singleOp["MLA 1"] = true;
  const schedule = getSchedule(shift.date, shift.shift);
  for (const hour of schedule.hours) {
    shift.entries["MLA 1"][hour.index] = goalFor(shift, "MLA 1", hour.index);
    shift.entries["EMA 1"][hour.index] = goalFor(shift, "EMA 1", hour.index);
  }
  assert.equal(getBenchResult(shift, "MLA 1").total, 450);
  assert.equal(productBenchResult(shift, "MLA").total, 450);
  assert.equal(productBenchResult(shift, "EMA").total, 900);
  assert.equal(shiftProgress(shift).complete, true);
  const performance = shiftPerformance(shift, schedule);
  assert.equal(performance.actual, 1350);
  assert.equal(performance.target, 1350);
  assert.equal(performance.attainment, 100);
});

test("finalization waits for every required hour and saves zero production as 0%", () => {
  const shift = blankShift("2026-10-26", "AM");
  for (const bench of BENCHES) shift.inactive[bench] = bench !== "MLA 1";
  assert.equal(finalizeShift(shift), false);
  assert.equal(shift.finalized, false);
  shift.entries["MLA 1"] = Array(getSchedule(shift.date, shift.shift).length).fill(0);
  assert.equal(finalizeShift(shift), true);
  assert.equal(shift.finalized, true);
  assert.equal(shift.savedPerformance, 0);
});
