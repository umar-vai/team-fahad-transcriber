import assert from "node:assert/strict";
import test from "node:test";
import { linkSource, MAX_LINK_BYTES } from "../src/lib/link-source.ts";
import { publicMedia } from "../src/lib/public-media.ts";
import { POST } from "../src/pages/api/media/public.ts";

const facebookId = "1830001144844301";
const facebookAsset = "https://video.example.fbcdn.net/audio.mp4";
const instagramAsset = "https://scontent.example.cdninstagram.com/reel.mp4";

function mockFetch(t, responses) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push(url.toString());
    assert.equal(options.redirect, "manual");
    const response = responses.shift();
    assert.ok(response, "Unexpected outbound request");
    return response(url, options);
  });
  return calls;
}

test("mixed batches route YouTube, social links and public files to the appropriate flow", () => {
  for (const [host, expected] of [
    ["youtube.com", "youtube"], ["youtu.be", "youtube"],
    ["www.facebook.com", "facebook"], ["fb.watch", "facebook"],
    ["www.instagram.com", "instagram"], ["drive.google.com", "drive"],
    ["facebook.com.example.org", "direct"], ["example.org", "direct"],
  ]) {
    assert.equal(linkSource(new URL(`https://${host}/example`)), expected);
  }
});

test("a Facebook Share URL resolves to the Reel's embedded audio", async (t) => {
  const calls = mockFetch(t, [
    () => new Response(null, { status: 302, headers: { location: `https://www.facebook.com/reel/${facebookId}?tracking=1` } }),
    () => new Response('<meta content="Audio &amp; video" property="og:title">'),
    (url) => {
      assert.equal(url.pathname, "/plugins/video.php");
      assert.equal(url.searchParams.get("href"), `https://www.facebook.com/reel/${facebookId}`);
      return new Response(`"audio":[{"url":${JSON.stringify(facebookAsset)}}]`);
    },
    () => new Response("audio-bytes", { headers: { "content-type": "audio/mp4" } }),
  ]);
  const response = await publicMedia(new URL("https://www.facebook.com/share/r/example/"));
  assert.equal(decodeURIComponent(response.headers.get("x-media-title")), "Audio & video");
  assert.equal(await response.text(), "audio-bytes");
  assert.equal(calls.at(-1), facebookAsset);
});

test("Facebook requests identify the app and retry an empty Reel embed as the same Watch video", async (t) => {
  const id = "1126705056880063";
  const empty = (_url, options) => {
    assert.equal(new Headers(options.headers).get("user-agent"), "TEAMCRIBER/1.0");
    return new Response("<html>No media</html>");
  };
  const calls = mockFetch(t, [
    empty,
    empty,
    (url, options) => {
      assert.equal(new Headers(options.headers).get("user-agent"), "TEAMCRIBER/1.0");
      assert.equal(url.searchParams.get("href"), `https://www.facebook.com/watch/?v=${id}`);
      return new Response(`"sd_src":${JSON.stringify(facebookAsset)}`);
    },
    () => new Response("media-bytes", { headers: { "content-type": "application/mp4" } }),
  ]);
  const response = await publicMedia(new URL(`https://www.facebook.com/reel/${id}`));
  assert.equal(await response.text(), "media-bytes");
  assert.equal(calls.at(-1), facebookAsset);
});

test("Instagram uses the public media result for the requested Reel", async (t) => {
  const shortcode = "CDUMkliABpa";
  const calls = mockFetch(t, [
    (url, options) => {
      // Without a user-agent Instagram redirects to facebook.com/unsupportedbrowser.
      assert.equal(new Headers(options.headers).get("user-agent"), "TEAMCRIBER/1.0");
      return new Response('["LSD",[],{"token":"public-token"}]');
    },
    (url, options) => {
      assert.equal(url.pathname, "/api/graphql");
      assert.equal(options.method, "POST");
      assert.equal(new Headers(options.headers).get("user-agent"), "TEAMCRIBER/1.0");
      assert.equal(JSON.parse(options.body.get("variables")).media_id, "2365570995034528346");
      return Response.json({ data: { xig_polaris_media: {
        code: shortcode,
        if_not_gated_logged_out: {
          video_versions: [{ url: instagramAsset }],
          user: { polaris_ordered_timeline_connection: { edges: [{ node: { video_versions: [{ url: facebookAsset }] } }] } },
        },
      } } });
    },
    () => new Response("video-bytes", { headers: { "content-type": "video/mp4" } }),
  ]);
  assert.equal(await (await publicMedia(new URL(`https://www.instagram.com/reel/${shortcode}/`))).text(), "video-bytes");
  assert.equal(calls.at(-1), instagramAsset);
});

test("provider redirects cannot leave the approved hosts", async (t) => {
  const calls = mockFetch(t, [
    () => Response.redirect("https://example.org/internal"),
  ]);
  await assert.rejects(publicMedia(new URL("https://fb.watch/example")), /redirected outside/);
  assert.equal(calls.length, 1);
});

test("large media is rejected before being sent to the browser", async (t) => {
  mockFetch(t, [
    () => new Response(`<meta content="${instagramAsset}" property="og:video">`),
    () => new Response("data", { headers: { "content-type": "video/mp4", "content-length": String(MAX_LINK_BYTES + 1) } }),
  ]);
  await assert.rejects(publicMedia(new URL("https://www.instagram.com/reel/CDUMkliABpa/")), { status: 413 });
});

test("the public media endpoint requires a session", async () => {
  const response = await POST({ locals: {}, request: new Request("https://teamcriber.example/api/media/public", { method: "POST" }) });
  assert.equal(response.status, 401);
});
