/**
 * verify-server-html.ts — Simulates EXACTLY what the production server
 * (api/boot.ts spa-handler) sends as RAW HTML per route: it loads the built
 * dist/public/index.html template and applies resolveRouteSeo + applySeoToHtml
 * (the real production code path) for key routes, then prints the <html> tag,
 * <title>, description, og:locale and the hreflang alternates that crawlers
 * receive.
 *
 * ✅ /ar/ ROUTES (phase 1, owner brief 2026-12-28): the route list now
 * includes the dedicated Arabic variants (/ar, /ar/about, /ar/courses,
 * /ar/terms) so the raw-HTML language contract (lang=ar dir=rtl data-lang=ar
 * + Arabic meta + og:locale ar_EG + hreflang triple) is reproducibly
 * verifiable next to the English defaults.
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
  const routes = ["/", "/about", "/courses", "/faq", "/ar", "/ar/about", "/ar/courses", "/ar/terms"];
  for (const path of routes) {
    const seo = await resolveRouteSeo(path);
    const html = applySeoToHtml(template, seo, { noindex: false, verifications: {} });
    const report = {
      route: path,
      htmlTag: html.match(/<html[^>]*>/)?.[0],
      title: html.match(/<title>([^<]*)<\/title>/)?.[1],
      description: html.match(/<meta name="description" content="([^"]*)"/)?.[1],
      ogLocale: html.match(/<meta property="og:locale" content="([^"]*)"/)?.[1],
      ogLocaleAlternate: html.match(/<meta property="og:locale:alternate" content="([^"]*)"/)?.[1],
      canonical: html.match(/<link rel="canonical" href="([^"]*)"/)?.[1],
      hreflang: [...html.matchAll(/<link rel="alternate" hreflang="([^"]*)" href="([^"]*)" \/>/g)]
        .map((m) => `${m[1]}→${m[2].replace("https://ahmedelbaz.qzz.io", "")}`),
    };
    console.log(JSON.stringify(report));
  }
  process.exit(0);
}

main().catch((e) => {
  console.error("VERIFY-ERR:", e?.message ?? e);
  process.exit(1);
});
