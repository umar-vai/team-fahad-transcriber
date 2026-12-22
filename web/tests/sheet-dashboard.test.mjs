import test from "node:test";
import assert from "node:assert/strict";
import { buildGrid, summarize, summarizeSheetLogs } from "../src/lib/sheetdash.ts";

const input = {
  today: "2026-11-18",
  computers: [
    { id: "a", name: "Akash", totalFiles: 5 },
    { id: "b", name: "Evan", totalFiles: 0 },
  ],
  files: [
    { id: "f1", computerId: "a", day: "2026-11-18", state: "done", name: "one.mp4" },
    { id: "f2", computerId: "a", day: "2026-11-18", state: "failed", name: "two.mp4", error: "no audio" },
    { id: "f3", computerId: "a", day: "2026-11-17", state: "waiting", name: "three.mp4" },
    { id: "f4", computerId: "b", day: "2026-11-17", state: "done", name: "four.mp4" },
  ],
};

test("summary counts per computer, per day and the failed list", () => {
  const s = summarize(input);
  const akash = s.rows[0];
  // Drive holds 5 files for Akash; 3 were picked up, so 2 more are still waiting.
  assert.deepEqual([akash.recorded, akash.done, akash.failed, akash.waiting, akash.recordedToday], [5, 1, 1, 3, 2]);
  assert.equal(s.rows[1].recorded, 1);
  assert.deepEqual([s.totals.recorded, s.totals.done, s.totals.failed], [6, 2, 1]);
  const today = s.days.at(-1);
  assert.deepEqual([today.day, today.recorded, today.done, today.failed, today.perComputer], ["2026-11-18", 2, 1, 1, [2, 0]]);
  assert.equal(s.days.length, 14);
  assert.deepEqual(s.failedFiles.map((f) => [f.computer, f.name, f.error]), [["Akash", "two.mp4", "no audio"]]);
});

test("the grid has a section for every table and escapes file names in links", () => {
  const s = summarize({ ...input, files: [...input.files, { id: "f5", computerId: "b", day: "2026-11-18", state: "failed", name: 'a "quoted".mp4' }] });
  const { grid, computerHeader, dayHeader } = buildGrid(s, "2026-11-18 23:50");
  assert.ok(computerHeader > 20 && dayHeader > computerHeader);
  const formulas = grid.flat().map((c) => c.userEnteredValue?.formulaValue).filter(Boolean);
  assert.ok(formulas.some((f) => f.includes('a ""quoted"".mp4')));
});

test("logged recordings and SmartComm exports use separate deduplicated sources", () => {
  const header = ["Date","No.","Title","Duration","Style","Status","Words","Drive file"];
  const row = ["2026-12-20",1,"recording.mp3","01:05","Timed","Done",12,"PC"];
  const parsed = summarizeSheetLogs("2026-12-20", [
    { title:"PC", rows:[header,row,row,["2026-12-20",2,"another.mp3","02:00","Timed","Failed",0,"PC"]] },
    { title:"SmartComm calls", rows:[["Date","Time","Call ID","Type","Agent"],["2026-12-20","10:00",7,"Incoming","A"]] },
    { title:"SmartComm calls (2)", rows:[["Date","Time","Call ID","Type","Agent"],["2026-12-20","10:00",7,"Incoming","A"],["2026-12-20","10:05",8,"Incoming","A"]] },
    { title:"Agent - A", rows:[["Date","Time","Call ID","Type","Customer"],["2026-12-20","10:05",8,"Incoming","x"]] }
  ]);
  const summary = summarize(parsed.input);
  assert.deepEqual([summary.totals.recorded,summary.totals.done,summary.totals.failed,parsed.smartCalls],[2,1,1,2]);
  const {grid} = buildGrid(summary,"2026-12-20 13:50",{smartCalls:2,scan:summarize(input)});
  assert.equal(grid[4][1].userEnteredValue.numberValue,2);
  assert.equal(grid[4][7].userEnteredValue.numberValue,2);
});
