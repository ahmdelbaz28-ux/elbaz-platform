/**
 * verify-server-html.ts — Simulates EXACTLY what the production server
 * (api/boot.ts spa-handler) sends as RAW HTML per route: it loads the built
 * dist/public/index.html template and applies resolveRouteSeo + applySeoToHtml
 * (the real production code path) for key routes, then prints the <html> tag,
 * <title>, description and og:locale that crawlers receive.
 *
 * Run: npx tsx scripts/verify-server-html.ts
 */
import { readFileSync } from "node:fs";
import { resolveRouteSeo, applySeoToHtml } from "../api/lib/seo-meta.js";

const template = readFileSync(
  new URL("../dist/public/index.html", import.meta.url),
  "utf-8"
);

async function main() {
  for (const path of ["/", "/about", "/courses", "/faq"]) {
    const seo = await resolveRouteSeo(path);
    const html = applySeoToHtml(template, seo, { noindex: false, verifications: {} });
    const report = {
      route: path,
      htmlTag: html.match(/<html[^>]*>/)?.[0],
      title: html.match(/<title>([^<]*)<\/title>/)?.[1],
      description: html.match(/<meta name="description" content="([^"]*)"/)?.[1],
      ogLocale: html.match(/<meta property="og:locale" content="([^"]*)"/)?.[1],
      ogLocaleAlternate: html.match(/<meta property="og:locale:alternate" content="([^"]*)"/)?.[1],
    };
    console.log(JSON.stringify(report));
  }
  process.exit(0);
}

main().catch((e) => {
  console.error("VERIFY-ERR:", e?.message ?? e);
  process.exit(1);
});
