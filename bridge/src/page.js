/** The local window (page.html next to this file). One file, no external resources. */
import fs from "node:fs";
import { glassScript, glassCSS } from "./liquid-glass.js";

/** The live voice engine the page loads: the same file as on the website. */
export const LIVE_ENGINE = fs.readFileSync(new URL("./live-engine.js", import.meta.url), "utf8");

export const PAGE = fs.readFileSync(new URL("./page.html", import.meta.url), "utf8")
  .replace("/* glass styles */", () => glassCSS)
  .replace("</body>", () => glassScript + "</body>");
