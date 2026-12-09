/** The local window (page.html next to this file). One file, no external resources. */
import fs from "node:fs";

export const PAGE = fs.readFileSync(new URL("./page.html", import.meta.url), "utf8");
