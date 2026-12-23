import { defineMiddleware } from "astro:middleware";
import { currentUser } from "./lib/auth";
import { hasAutoAccess, isAdmin } from "./lib/workspaces";

export const onRequest = defineMiddleware(async (context, next) => {
  const { site, url } = context;
  // Start OAuth on HTTPS so the callback URL and Secure cookies use the same origin.
  if (site?.protocol === "https:" && url.protocol === "http:" && url.hostname === site.hostname) {
    const secureUrl = new URL(url);
    secureUrl.protocol = site.protocol;
    secureUrl.host = site.host;
    return context.redirect(secureUrl.toString(), 308);
  }

  context.locals.user = null;
  context.locals.isAdmin = false;
  context.locals.autoAccess = false;
  try {
    const user = await currentUser(context.cookies);
    context.locals.user = user;
    if (user) {
      context.locals.isAdmin = isAdmin(user);
      // Only pages need this (for the navigation); API routes check access themselves.
      if (!context.url.pathname.startsWith("/api/")) context.locals.autoAccess = await hasAutoAccess(user);
    }
  } catch (error) {
    console.error("session lookup failed", error);
  }
  const response = await next();
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  // No other site may show these pages in a frame, and browsers always use HTTPS from now on.
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Permissions-Policy", "camera=(), geolocation=()");
  if (url.protocol === "https:") response.headers.set("Strict-Transport-Security", "max-age=31536000");
  return response;
});
