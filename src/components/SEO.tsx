import { useEffect } from 'react';

interface SEOProps {
  readonly title: string;
  readonly description: string;
  readonly image?: string;
  readonly url?: string;
  readonly type?: 'website' | 'article' | 'course';
  readonly jsonLd?: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export default function SEO({ title, description, image, url, type = 'website', jsonLd }: SEOProps) {
  useEffect(() => {
    // 1. Update Title — suffix unified with the server-side BRAND_SUFFIX
    // (api/lib/seo-meta.ts) so the rendered document.title (what Google
    // indexes after JS) matches the raw-HTML title byte-for-byte.
    // ✅ OWNER BRAND BRIEF (step 3): titles that already carry the brand
    // (the home page passes the full raw-HTML title) are kept as-is.
    const fullTitle = title.includes("أحمد إيتاب")
      ? title
      : `${title} | أحمد إيتاب — م. أحمد الباز`;
    document.title = fullTitle;

    // Helper to set meta tags
    const setMetaTag = (attr: string, key: string, content: string) => {
      let element = document.querySelector(`meta[${attr}="${key}"]`);
      if (!element) {
        element = document.createElement('meta');
        element.setAttribute(attr, key);
        document.head.appendChild(element);
      }
      element.setAttribute('content', content);
    };

    // 2. Update Standard Meta
    setMetaTag('name', 'description', description);
    setMetaTag('name', 'title', fullTitle);

    // 3. Update Open Graph
    setMetaTag('property', 'og:title', fullTitle);
    setMetaTag('property', 'og:description', description);
    setMetaTag('property', 'og:type', type);
    if (image) setMetaTag('property', 'og:image', image);
    if (url) setMetaTag('property', 'og:url', url);

    // 3b. og:locale — keep the locale tags in lockstep with the ACTUAL
    // document language (owner directive 2026-12-28). Defaults are
    // en_US + ar_EG alternate (matching the raw-HTML tags); they swap when
    // the user explicitly switches to Arabic. Same consistency contract as
    // lang/dir/data-lang — no attribute may contradict the rest.
    const docLang = document.documentElement.lang === 'ar' ? 'ar' : 'en';
    setMetaTag('property', 'og:locale', docLang === 'ar' ? 'ar_EG' : 'en_US');
    setMetaTag('property', 'og:locale:alternate', docLang === 'ar' ? 'en_US' : 'ar_EG');

    // 4. Update Twitter Card
    setMetaTag('name', 'twitter:title', fullTitle);
    setMetaTag('name', 'twitter:description', description);
    if (image) setMetaTag('name', 'twitter:image', image);
    setMetaTag('name', 'twitter:card', 'summary_large_image');

    // 4b. Canonical link (ported from branch `cleaned`, commit ebde9e8 —
    // hreflang part intentionally NOT ported: the app has no /ar routes,
    // and that implementation had a broken selector + inverted logic).
    const canonicalHref = url || window.location.origin + window.location.pathname;
    let canonicalLink = document.querySelector('link[rel="canonical"]');
    if (!canonicalLink) {
      canonicalLink = document.createElement('link');
      canonicalLink.setAttribute('rel', 'canonical');
      document.head.appendChild(canonicalLink);
    }
    canonicalLink.setAttribute('href', canonicalHref);

    // 5. Inject JSON-LD if provided
    let script: HTMLScriptElement | null = null;
    if (jsonLd) {
      script = document.querySelector('script[data-seo-jsonld]');
      if (!script) {
        script = document.createElement('script');
        script.setAttribute('type', 'application/ld+json');
        script.dataset.seoJsonld = 'true';
        document.head.appendChild(script);
      }
      script.textContent = JSON.stringify(jsonLd);
    }

    // Cleanup function when component unmounts
    return () => {
      if (script && document.head.contains(script)) {
        script.remove();
      }
    };
  }, [title, description, image, url, type, jsonLd]);

  return null;
}
