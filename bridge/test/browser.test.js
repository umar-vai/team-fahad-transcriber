import test from "node:test";
import assert from "node:assert/strict";
import { exeFromCommand } from "../src/browser.js";

test("exeFromCommand reads quoted and bare commands", () => {
  assert.equal(exeFromCommand('"C:\\Users\\a\\AppData\\Local\\Programs\\Dia\\Dia.exe" --single-argument %1'), "C:\\Users\\a\\AppData\\Local\\Programs\\Dia\\Dia.exe");
  assert.equal(exeFromCommand("C:\\x\\brave.exe -- %1"), "C:\\x\\brave.exe");
  assert.equal(exeFromCommand(""), null);
});
