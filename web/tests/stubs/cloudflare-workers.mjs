// Stand-in for the "cloudflare:workers" module so library code can be tested in Node.
export const env = {};
export class DurableObject {}
/** Work started with waitUntil, so tests can wait for it. */
export const background = [];
export function waitUntil(promise) {
  background.push(Promise.resolve(promise).catch(() => {}));
}
