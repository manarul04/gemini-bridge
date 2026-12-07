// Zero-framework runnable check for the fragile extraction logic.
// Run: node check.mjs
import assert from "node:assert/strict";
import {
  stripSpeakerLabels,
  buildImagePrompt,
  chromaKeyMagentaRgba,
  GeminiAdapter,
} from "./gemini-adapter.mjs";

const adapter = new GeminiAdapter({});
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---------------------------------------------------------------- mocks
// Minimal stand-in for the playwright Page surface the adapter touches.
const VISIBLE = { getClientRects: () => [{}], offsetParent: {} };

function mockPage({
  imgs = [],
  videos = [],
  text = "",
  generating = false,
  genCount = 0,
  now = () => {},
} = {}) {
  const get = (v) => (typeof v === "function" ? v() : v);
  const evalOrThrow = (v) => {
    const x = get(v);
    if (x === "__throw") throw new Error("evaluator failed");
    return x;
  };
  // Inside real Playwright the callbacks run in the page and see `document`.
  const doc = {
    body: { innerText: text },
    querySelectorAll: (sel) => {
      if (sel === "model-response") return [{}];
      return text ? [{ innerText: text }] : [];
    },
  };
  return {
    waitForTimeout: async (ms) => now(ms),
    evaluate: async (fn) => {
      globalThis.document = doc;
      try {
        return await fn();
      } finally {
        delete globalThis.document;
      }
    },
    locator(sel) {
      if (sel === "img")
        return { evaluateAll: async (fn) => fn(evalOrThrow(imgs)) };
      if (sel === "video")
        return { evaluateAll: async (fn) => fn(evalOrThrow(videos)) };
      if (sel === "generated-image")
        return { count: async () => evalOrThrow(genCount) };
      // anything else is the stop/busy selector
      return {
        evaluateAll: async (fn) => {
          const v = evalOrThrow(generating);
          return fn(v ? [VISIBLE] : []);
        },
      };
    },
  };
}

// The wait loops gate on wall-clock (6s/8s) and sleep 500/1000ms per tick.
// Drive Date.now from waitForTimeout so the same code paths run instantly.
async function withClock(fn) {
  const real = Date.now;
  let t = real();
  Date.now = () => t;
  try {
    return await fn((ms) => {
      t += ms;
    });
  } finally {
    Date.now = real;
  }
}

// ---------------------------------------------------------------- 1. labels
test("stripSpeakerLabels strips labels, keeps refusal", () => {
  assert.equal(stripSpeakerLabels("Gemini berkata: Halo"), "Halo");
  assert.equal(stripSpeakerLabels("gemini said:\nHello"), "Hello");
  assert.equal(stripSpeakerLabels("You said: hi"), "hi");
  assert.equal(stripSpeakerLabels("ANDA BERKATA\nHalo"), "Halo");
  assert.equal(
    stripSpeakerLabels("Gemini berkata: Gemini said: You said: Anda berkata: ok"),
    "ok"
  );
  assert.equal(stripSpeakerLabels(""), "");
  assert.equal(stripSpeakerLabels(undefined), "");
  assert.equal(
    stripSpeakerLabels("Gemini berkata: Maaf, saya tidak bisa membuat gambar itu."),
    "Maaf, saya tidak bisa membuat gambar itu."
  );
  // a label in the middle of a sentence is content, not a prefix
  assert.equal(
    stripSpeakerLabels("Saya melihat Gemini berkata halo"),
    "Saya melihat Gemini berkata halo"
  );
});

// ---------------------------------------------------------------- 2. srcs
test("existingImageSrcs/VideoSrcs return [] on evaluator error", async () => {
  const page = {
    locator: () => ({
      evaluateAll: async () => {
        throw new Error("boom");
      },
    }),
  };
  assert.deepEqual(await adapter.existingImageSrcs(page), []);
  assert.deepEqual(await adapter.existingVideoSrcs(page), []);
});

// ---------------------------------------------------------------- 3. busy
test("isGenerating true when a visible stop button exists, false on error", async () => {
  assert.equal(await adapter.isGenerating(mockPage({ generating: true })), true);
  assert.equal(
    await adapter.isGenerating(mockPage({ generating: "__throw" })),
    false
  );
});

// ---------------------------------------------------------------- 4. image
test("waitForImage does not fail-fast on 'Gemini berkata' alone", async () => {
  await withClock(async (adv) => {
    const page = mockPage({ text: "Gemini berkata", genCount: 1, now: adv });
    const r = await adapter.waitForImage(page, [], 60000, { beforeGenCount: 1 });
    assert.equal(r, null); // ran out the deadline, no failedText
  });
});

test("waitForImage fail-fasts on a genuine refusal after 5 stable ticks", async () => {
  const refusal = "Maaf, saya tidak bisa membuat gambar itu.";
  await withClock(async (adv) => {
    const page = mockPage({ text: refusal, genCount: 1, now: adv });
    const r = await adapter.waitForImage(page, [], 60000, { beforeGenCount: 1 });
    assert.equal(r && r.failedText, refusal);
  });
});

test("waitForImage waits through loading img + generated-image, returns ready", async () => {
  const refusal = "Maaf, saya tidak bisa membuat gambar itu.";
  let calls = 0;
  const loading = {
    src: "https://x/loading.png",
    naturalWidth: 0,
    naturalHeight: 0,
    complete: false,
  };
  const ready = {
    src: "https://x/ready.png",
    naturalWidth: 512,
    naturalHeight: 512,
    complete: true,
  };
  await withClock(async (adv) => {
    const page = mockPage({
      text: refusal,
      genCount: 2, // generated-image card appeared during this turn
      now: adv,
      imgs: () => {
        calls += 1;
        return calls < 20 ? [loading] : [loading, ready];
      },
    });
    const r = await adapter.waitForImage(page, [], 60000, { beforeGenCount: 1 });
    assert.equal(calls, 20); // slept well past the 6s fail-fast window
    assert.equal(r && r.src, ready.src);
  });
});

// ---------------------------------------------------------------- 5. video
test("waitForVideo does not fail-fast on 'Gemini berkata' alone", async () => {
  await withClock(async (adv) => {
    const page = mockPage({ text: "Gemini berkata", now: adv });
    const r = await adapter.waitForVideo(page, [], 30000, {});
    assert.equal(r, null);
  });
});

test("waitForVideo waits on fresh readyState<1, returns once ready", async () => {
  const refusal = "Maaf, saya tidak bisa membuat video itu.";
  let calls = 0;
  const src = "https://x/clip.mp4";
  await withClock(async (adv) => {
    const page = mockPage({
      text: refusal,
      now: adv,
      videos: () => {
        calls += 1;
        return [{ src, readyState: calls < 12 ? 0 : 1 }];
      },
    });
    const r = await adapter.waitForVideo(page, [], 60000, {});
    assert.equal(calls, 12); // waited past the 8s fail-fast window
    assert.equal(r && r.src, src);
  });
});

// ---------------------------------------------------------------- 6. transparent
test("buildImagePrompt appends #FF00FF clause once when transparent", () => {
  const p = buildImagePrompt("knight icon", { aspect: "1:1", transparent: true });
  assert.match(p, /#FF00FF/);
  assert.match(p, /\(aspect ratio 1:1\)$/);

  const already = buildImagePrompt("knight icon on solid magenta background", {
    transparent: true,
  });
  assert.equal(already, "knight icon on solid magenta background");
});

test("chromaKeyMagentaRgba clears border + enclosed magenta, preserves foreground", () => {
  const w = 9;
  const h = 9;
  const data = new Uint8ClampedArray(w * h * 4);
  const setPx = (x, y, r, g, b, a = 255) => {
    const i = (y * w + x) * 4;
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  };
  const getPx = (x, y) => {
    const i = (y * w + x) * 4;
    return [data[i], data[i + 1], data[i + 2], data[i + 3]];
  };

  // Fill with pure #FF00FF background
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) setPx(x, y, 255, 0, 255);
  }
  // 5x5 subject frame at (2..6, 2..6) with distinct non-magenta colors + enclosed hole at (4,4)
  for (let y = 2; y <= 6; y++) {
    for (let x = 2; x <= 6; x++) {
      if (x === 4 && y === 4) continue; // enclosed pure-magenta hole
      if (x === 2) setPx(x, y, 255, 0, 0); // pure red
      else if (x === 6) setPx(x, y, 0, 0, 255); // pure blue
      else if (y === 2) setPx(x, y, 0, 200, 0); // green
      else setPx(x, y, 90, 60, 110); // muted purple interior
    }
  }
  // Anti-aliased magenta-blended edge pixel adjacent to border at (1, 3) -> soft edge
  setPx(1, 3, 180, 50, 180);

  chromaKeyMagentaRgba(data, w, h);

  assert.deepEqual(getPx(0, 0), [0, 0, 0, 0]);
  assert.deepEqual(getPx(4, 4), [0, 0, 0, 0]);
  assert.deepEqual(getPx(2, 3), [255, 0, 0, 255]);
  assert.deepEqual(getPx(6, 3), [0, 0, 255, 255]);
  assert.deepEqual(getPx(3, 2), [0, 200, 0, 255]);
  assert.deepEqual(getPx(3, 3), [90, 60, 110, 255]);
  const edge = getPx(1, 3);
  assert.ok(edge[3] === 0 || edge[3] < 255, `expected edge alpha < 255, got ${edge[3]}`);
});

// ---------------------------------------------------------------- runner
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} checks passed`);
if (failed) process.exit(1);
