// Windows needs a per-pixel alpha surface from creation, even if the user
// enables glass later. Keep native caption buttons and normal hit testing.
export function caption(dark) {
  return { height: 34, color: "#00000000", symbolColor: dark ? "#eff6fb" : "#14242b" };
}

export function desktopFrame(dark) {
  return {
    transparent: true,
    backgroundColor: "#00000000",
    frame: false,
    titleBarStyle: "hidden",
    titleBarOverlay: caption(dark),
  };
}

export function transparency(value) {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : 65;
}
