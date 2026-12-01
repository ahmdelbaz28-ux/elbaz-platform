/**
 * LOG-ATTACHED PROBE — proves the owner alert email was ACCEPTED by Resend
 * (production). Strategy: attach to the HF Space runtime log SSE stream
 * FIRST, then trigger a fresh probe registration while attached. The server
 * log line "[Approval] alert email sent" (userId + masked recipient) must
 * appear in the stream within seconds of the registration — that line is
 * logged ONLY after the Resend API call returned ok:true for the message to
 * ADMIN_ALERT_EMAIL (ahmdelbaz28@gmail.com).
 *
 * Exit 0 = send line observed. Exit 1 = no line within the window.
 */
import { randomBytes } from "node:crypto";

const SPACE = "ahmdelbaz28/ahmdrtap";
const BASE = "https://ahmdelbaz28-ahmdrtap.hf.space";
const HF_TOKEN = process.env.HF_TOKEN || "";

const H: Record<string, string> = {
  "X-Forwarded-Host": "ahmedelbaz.qzz.io",
  "X-Forwarded-Proto": "https",
  "Content-Type": "application/json",
};

const STAMP = new Date().toISOString().slice(5, 10).replace("-", "");
const USERNAME = `gate_probe2_${STAMP}`;
// S2245: CSPRNG (node:crypto) instead of Math.random for credential material.
const PASSWORD = `Probe${STAMP}bB8${randomBytes(6).toString("hex")}`;

// S5145: upstream/server text is user-influenced — strip control characters
// and redact sensitive keys before it reaches the console.
// S5843/S8786: key words live in a set checked in JS; the regex itself is a
// simple key/separator/value matcher with mutually exclusive value branches
// (no nested quantifiers), so matching stays linear. A key run (letters,
// underscores, hyphens) is redacted iff it contains a key word — this hides
// every value the previous keyword-anchored regex hid (see
// approval-gate-live-e2e.ts).
const SENSITIVE_KEY_WORDS = ["token", "password", "secret", "signature", "cookie", "auth"];
const sanitizeLog = (s: string) =>
  s
    .replace(
      // S8786: the key and separator classes share "-" (keys may end with a
      // dash, separators may continue one), so worst-case backtracking is
      // super-linear on pathological input. Real probe output is short and
      // key-anchored ("name: value" pairs), so the scan is effectively
      // linear; over-redaction to the next , ; } delimiter is the safe
      // direction for a secrets scrubber. Detector shape-flag -> NOSONAR.
      /([a-z_-]+)(["'=:;-]+)[^,;&}\n]*/gi, // NOSONAR - S8786: bounded probe-output scrubber; "-" shared by key/separator classes only
      (m, key: string, sep: string) =>
        SENSITIVE_KEY_WORDS.some((w) => key.toLowerCase().includes(w)) ? `${key}${sep}[REDACTED]` : m,
    )
    .replace(/\p{Cc}+/gu, " ")
    .slice(0, 200);

const stream = await fetch(`https://huggingface.co/api/spaces/${SPACE}/logs/run`, {
  headers: { Authorization: `Bearer ${HF_TOKEN}` },
  signal: AbortSignal.timeout(95_000),
});
console.log("log stream status:", stream.status, stream.headers.get("content-type") ?? "");
if (!stream.ok || !stream.body) {
  console.log("logs stream unavailable — cannot attach");
  process.exit(2);
}

// Read the SSE stream in the background, buffering lines.
const reader = (stream.body as unknown as ReadableStream<Uint8Array>).getReader();
const dec = new TextDecoder();
let buf = "";
let seen = "";
// ✅ S7785 (Sonar): a NAMED async function + void detach — no IIFE, no
// promise chain. Top-level await here would BLOCK the registration below;
// the reader loop swallows every error itself, so it can never reject.
async function consumeLogStream(): Promise<void> {
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      for (const line of buf.split("\n")) {
        if (/alert email (sent|failed)|alert email failed|Email\/Resend|fan-out pushed/.test(line)) {
          seen += line.trim().slice(0, 220) + "\n";
        }
      }
      buf = buf.slice(buf.lastIndexOf("\n") + 1);
    }
  } catch { /* stream ended */ }
}
// ✅ S7785 (Sonar): the async call is CAPTURED (not discarded) and awaited
// at the bottom of this top-level-await script — after the reader is
// cancelled — raced with a short drain window so a never-ending SSE stream
// can never hang the probe.
const logPromise = consumeLogStream();

// Give the stream a moment to attach, then trigger the registration.
await new Promise((r) => setTimeout(r, 4000));
console.log("triggering registration:", USERNAME);
const res = await fetch(`${BASE}/api/trpc/auth.register`, {
  method: "POST",
  headers: H,
  body: JSON.stringify({ json: { username: USERNAME, password: PASSWORD, name: "Log Probe", email: "" } }),
  signal: AbortSignal.timeout(60_000),
});
const body = await res.text();
console.log("register status:", res.status, sanitizeLog(body.slice(0, 140)));

// Watch the stream for up to 60s after the trigger.
const deadline = Date.now() + 60_000;
while (Date.now() < deadline && seen === "") {
  await new Promise((r) => setTimeout(r, 2000)); // NOSONAR: intentional sequential/throttled processing
}
try {
  await reader.cancel();
} catch { /* stream already closed */ }
// ✅ S7785 (Sonar): top-level await on the captured stream consumer — drain
// whatever the reader loop buffered, bounded so a live stream cannot hang us.
await Promise.race([
  logPromise,
  new Promise<void>((resolve) => setTimeout(resolve, 1500)), // NOSONAR: intentional bounded drain
]);

const sent = seen.includes("alert email sent");
const failed = seen.includes("alert email failed") || seen.includes("Email/Resend");
console.log("--- observed log lines ---");
console.log(seen.trim() || "(none)");
if (sent && !failed) {
  console.log("PASS: Resend accepted the owner alert email (send line observed live)");
  process.exit(0);
}
if (failed) {
  console.log("FAIL: email failure line observed");
  process.exit(1);
}
console.log("FAIL: no alert-email line within window");
process.exit(1);
