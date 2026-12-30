import test from "node:test";
import assert from "node:assert/strict";
import { validKeys, plainText } from "../electron/dictation.js";
import { PAGE } from "../src/page.js";

test("dictation settings accept modifier combinations and mouse, reject bare keys and duplicates", () => {
  assert.ok(validKeys(["6:68", "3:32", "8:120", "mouse"]));
  assert.ok(validKeys([]));
  for (const keys of [null, ["mouse", "mouse"], ["0:68"], ["16:68"], ["2:13"], ["2:68\ntype AA=="], ["2:123"]])
    assert.equal(validKeys(keys), false);
});

test("typing preserves Bengali and never sends Enter, Escape or Tab", () => {
  assert.equal(plainText("আমি\r\nএখানে\tআছি।\x1b🙂"), "আমি এখানে আছি। 🙂");
});

test("confirmed text appends once and a revision cannot erase typed text", () => {
  const output = [];
  const type = new Function("voice", PAGE.slice(PAGE.indexOf("function typeFinal("), PAGE.indexOf("const enginePromise")) + "\nreturn typeFinal;")({
    state: (event, text) => output.push([event, text]),
  });
  const session = { dictating: true, typed: "" };
  type({ dictating: false }, "Ordinary live session");
  for (const text of ["আমি", "আমি", "আমি এখানে", "নতুন", "আমি এখানে।"]) type(session, text);
  assert.deepEqual(output, [["text", "আমি"], ["text", " এখানে"], ["text", "।"]]);
});
