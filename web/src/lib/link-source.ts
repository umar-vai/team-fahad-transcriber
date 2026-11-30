export const MAX_LINK_BYTES = 100 * 1024 * 1024;

function hostIs(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function linkSource(url: URL): "youtube" | "facebook" | "instagram" | "drive" | "direct" {
  const host = url.hostname;
  if (hostIs(host, "youtube.com") || hostIs(host, "youtube-nocookie.com") || host === "youtu.be") return "youtube";
  if (hostIs(host, "facebook.com") || host === "fb.watch") return "facebook";
  if (hostIs(host, "instagram.com")) return "instagram";
  if (host === "drive.google.com" || host === "docs.google.com") return "drive";
  return "direct";
}
