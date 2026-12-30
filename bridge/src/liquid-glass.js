import fs from "node:fs";

export const glassCSS = fs.readFileSync(new URL("./glass.css", import.meta.url), "utf8");

export function glassLook(raw) {
  const percent = (v, fallback) => Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : fallback;
  return {
    frost: percent(raw?.frost, 28),
    refraction: percent(raw?.refraction, 65),
    tint: percent(raw?.tint, 40),
  };
}

// R and G encode the signed X/Y offsets read by feDisplacementMap.
// The rim is a rounded bevel. Refract a perpendicular viewing ray through
// the local normal at each point, with an air-to-glass index ratio of 1:1.5.
export function lensMap(width, height, radius) {
  const w = Math.min(800, Math.ceil(width)), h = Math.min(600, Math.ceil(height));
  const pixels = new Uint8ClampedArray(w * h * 4);
  const r = Math.min(radius, width / 2, height / 2);
  const rim = Math.min(18, r * .82);
  const depth = rim * 1.8;
  const profile = Array.from({ length: 257 }, (_, i) => {
    const angle = Math.asin(1 - i / 256);
    return Math.tan(angle - Math.asin(Math.sin(angle) / 1.5));
  });
  for (let j = 0; j < h; j++) {
    const y = (j + .5) * height / h - height / 2;
    const dy = Math.abs(y) - height / 2 + r;
    for (let i = 0; i < w; i++) {
      const x = (i + .5) * width / w - width / 2;
      const dx = Math.abs(x) - width / 2 + r;
      let nx = 0, ny = 0;
      if (dx > r - rim || dy > r - rim) {
        const length = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
        const distance = Math.max(0, r - length);
        const offset = profile[Math.min(256, Math.round(distance / rim * 256))] / length;
        nx = Math.sign(x) * Math.max(dx, 0) * offset;
        ny = Math.sign(y) * Math.max(dy, 0) * offset;
      }
      const k = (j * w + i) * 4;
      pixels[k] = 127.5 - 110 * nx;
      pixels[k + 1] = 127.5 - 110 * ny;
      pixels[k + 3] = 255;
    }
  }
  return { w, h, pixels, scale: depth * 255 / 110 };
}

// Runs in the local renderer and in the standalone wallpaper. No capture of
// other windows. Chromium samples only pixels already behind each surface.
function mountGlass() {
  if (!CSS.supports("backdrop-filter", 'url("#lens")')) return;
  const selector = ".bending #edgeLens, .g-side .side, .g-cards :is(.main-in .card,.rank-card,.sheet,.banner,.top), .g-setup .setup-card, .glass .wrap :is(.card,.tile)";
  const svg = (name, attrs) => {
    const el = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
    return el;
  };
  const defs = svg("svg", { width: 0, height: 0, "aria-hidden": true, style: "position:absolute;pointer-events:none" });
  const filters = new Map();
  const watched = new Map();
  let id = 0;
  // Each filter keeps its original scale. Adjusting the look never
  // re-encodes a texture, even during a continuous slider drag.
  function tune({ node, scale, blur }) {
    const { frost, refraction } = document.body.dataset;
    const live = document.body.classList.contains("bending");
    // Keep fine strokes readable and soften the rim shift on real desktop text.
    node.querySelector("feGaussianBlur").setAttribute("stdDeviation", blur * Number(frost ?? 28) / 28 * (live ? .11 : 1));
    node.querySelector("feDisplacementMap").setAttribute("scale", scale * Number(refraction ?? 65) / 65 * (live ? .48 : 1));
  }
  new MutationObserver(() => filters.forEach(tune)).observe(document.body, {
    attributes: true, attributeFilter: ["data-frost", "data-refraction"],
  });
  function acquire(key, width, height, radius, blur) {
    let filter = filters.get(key);
    if (!filter) {
      const { w, h, pixels, scale } = lensMap(width, height, radius);
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      canvas.getContext("2d").putImageData(new ImageData(pixels, w, h), 0, 0);
      const node = svg("filter", {
        filterUnits: "userSpaceOnUse", id: "bridge-lens-" + ++id, x: 0, y: 0, width, height,
        "color-interpolation-filters": "sRGB",
      });
      const map = svg("feImage", { x: 0, y: 0, width, height, preserveAspectRatio: "none", result: "normals" });
      map.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", canvas.toDataURL());
      node.append(
        svg("feGaussianBlur", { in: "SourceGraphic", stdDeviation: blur, edgeMode: "duplicate", result: "scene" }),
        map,
        svg("feDisplacementMap", { in: "scene", in2: "normals", scale, xChannelSelector: "R", yChannelSelector: "G" }),
      );
      defs.append(node);
      filter = { node, refs: 0, scale, blur };
      tune(filter);
      filters.set(key, filter);
    }
    filter.refs++;
    return filter.node.id;
  }
  function release(el) {
    const key = watched.get(el);
    if (!key) return;
    const filter = filters.get(key);
    if (--filter.refs === 0) {
      filter.node.remove();
      filters.delete(key);
    }
    for (const name of ["--lens","--shine","--light"]) el.style.removeProperty(name);
    watched.set(el, null);
  }
  const sizes = new ResizeObserver(entries => {
    for (const { target: el, borderBoxSize: [size] } of entries) {
      if (!watched.has(el)) continue;
      const width = Math.round(size.inlineSize), height = Math.round(size.blockSize);
      if (!width || !height || height > 1800) { release(el); continue; }
      const radius = parseFloat(getComputedStyle(el).borderTopLeftRadius);
      if (!(radius > 0)) { release(el); continue; }
      const blur = el.id === "edgeLens" ? 0 : el.matches(".sheet") ? 6 : el.matches(".top") ? 2 : 2.8;
      const key = [width, height, radius, blur].join("/");
      if (key === watched.get(el)) continue;
      release(el);
      const name = acquire(key, width, height, radius, blur);
      watched.set(el, key);
      el.style.setProperty("--lens", "url(#" + name + ")");
    }
  });
  const visible = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!watched.has(target)) continue;
      if (isIntersecting) sizes.observe(target);
      else { sizes.unobserve(target); release(target); }
    }
  }, { rootMargin: "80px" });
  const reduced = matchMedia("(prefers-reduced-transparency: reduce), (forced-colors: active)");
  let wasLive = false;
  function sync() {
    const live = document.body.classList.contains("bending");
    if (live !== wasLive) { wasLive = live; filters.forEach(tune); }
    const next = new Set(reduced.matches ? [] : document.querySelectorAll(selector));
    for (const el of watched.keys()) {
      if (next.has(el)) continue;
      visible.unobserve(el);
      sizes.unobserve(el);
      release(el);
      watched.delete(el);
    }
    if (!next.size) { defs.remove(); return; }
    if (!defs.isConnected) document.body.append(defs);
    for (const el of next) {
      if (watched.has(el)) continue;
      watched.set(el, null);
      visible.observe(el);
    }
  }
  const changes = new MutationObserver(sync);
  changes.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  const tiles = document.getElementById("tiles");
  if (tiles) changes.observe(tiles, { childList: true });
  reduced.addEventListener("change", sync);
  sync();

  // Specular reflection follows the light direction. No idle animation.
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  let frame = 0;
  document.addEventListener("pointermove", e => {
    if (frame || !watched.size) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const el = e.target.closest(selector);
      if (!el || !watched.has(el)) return;
      const rect = el.getBoundingClientRect();
      el.style.setProperty("--shine", Math.round(e.clientX - rect.left) + "px");
      el.style.setProperty("--light", Math.round(e.clientY - rect.top) + "px");
    });
  }, { passive: true });
}

export const glassScript = `<script>(() => { ${lensMap} (${mountGlass})(); })();</script>`;
