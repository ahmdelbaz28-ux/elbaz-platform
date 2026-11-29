/** Inspect the live reply for the Elsewedy mention context (v3.9.2 check). */
const BASE = "https://ahmdelbaz28-ahmdrtap.hf.space";
const res = await fetch(`${BASE}/api/chatbot/`, {
  method: "POST",
  headers: { "X-Forwarded-Host": "ahmedelbaz.qzz.io", "X-Forwarded-Proto": "https", "Content-Type": "application/json" },
  body: JSON.stringify({ messages: [{ role: "user", content: "احسب الأحمال حسب الكود السعودي DPS لمصنع به محركات 50 كيلووات وإنارة 10 كيلووات" }], language: "ar", mode: "thinking" }),
  signal: AbortSignal.timeout(170_000),
});
const body = (await res.json()) as { reply?: string };
const reply = body.reply ?? "";
const idx = reply.search(/السويدي|Elsewedy/i);
console.log("match at:", idx);
// Citation check (S8786): "[" … DPS with no "]" in between, done with index
// arithmetic instead of a nested-quantifier regex (linear, same language —
// including the ≥1-char gap the original [^\]]+ required).
const hasDpsCitation = (s: string): boolean => {
  let open = s.indexOf("[");
  while (open >= 0) {
    const close = s.indexOf("]", open);
    const dpsAt = s.slice(open + 1, close < 0 ? s.length : close).search(/dps/i);
    if (dpsAt > 0) return true;
    open = s.indexOf("[", open + 1);
  }
  return false;
};
console.log("context:", idx >= 0 ? reply.slice(Math.max(0, idx - 120), idx + 160).replaceAll("\n", " ") : "—");
console.log("mandatory citation line present:", hasDpsCitation(reply));
