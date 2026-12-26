import { trpc } from "@/providers/trpc";

export interface ContactSettings {
  whatsappNumber: string;
  phone: string;
  email: string;
  whatsappMessageEn: string;
  whatsappMessageAr: string;
  youtubeUrl: string;
  linkedinUrl: string;
  facebookUrl: string;
  instagramUrl: string;
  tiktokUrl: string;
  twitterUrl: string;
  telegramUrl: string;
  websiteUrl: string;
}

const FALLBACKS: ContactSettings = {
  whatsappNumber: "201061857305",
  phone: "01061857305",
  // ✅ OWNER-APPROVED (2026-12-23): fallback mirrors siteSettings 'contact/email'
  // (db-init migrates the retired addresses on boot) and CONTACT_EMAIL.
  email: "ahmedetap@ahmedelbaz.qzz.io",
  whatsappMessageEn: "Hi! I'm interested in your engineering courses. Can you help me?",
  whatsappMessageAr: "مرحباً! أنا مهتم بالكورسات الهندسية. ممكن تساعدني؟",
  // ✅ OWNER-DIRECTIVE (2026-12-23): official social profiles — canonical
  // URLs, mirrored from api/lib/seo-content.ts OFFICIAL_LINKS. DB values win
  // once present (db-init migrates retired values on boot); these keep the
  // icons alive and canonical if the query fails.
  youtubeUrl: "https://www.youtube.com/@AhmedEtap",
  // ✅ OWNER DIRECTIVE (2026-12-27): the footer LinkedIn button reuses the
  // EXISTING entry (same button/brand/icon sizing) and points at the owner's
  // live personal profile — https://www.linkedin.com/in/ahmedetap (clean URL,
  // no tracking params). Mirrors OFFICIAL_LINKS.linkedin (seo-content.ts);
  // the db-init seed carries the same URL so DB and fallback agree.
  linkedinUrl: "https://www.linkedin.com/in/ahmedetap",
  facebookUrl: "https://www.facebook.com/engahmedetap/",
  instagramUrl: "https://www.instagram.com/ahmedetap1/",
  tiktokUrl: "https://www.tiktok.com/@ahmedetap",
  twitterUrl: "",
  telegramUrl: "https://t.me/engahmedetap",
  websiteUrl: "https://ahmedelbaz.qzz.io",
};

export function useContactSettings() {
  const { data, isLoading } = trpc.settings.getSection.useQuery(
    { section: "contact" },
    { enabled: true, staleTime: 1000 * 60 },
  );

  const raw = data as Record<string, string> | undefined;

  // ROOT-PROOF (owner report 2026-12-03): a blank/whitespace DB value must
  // NEVER silence a footer icon — `??` only catches null/undefined, so a
  // stored "" (cleared field, interrupted save) would drop the icon or wire
  // it to nothing. Empty or blank values now fall back to the owner's live
  // defaults, so every icon that renders is ALWAYS tappable to a real URL.
  const pick = (key: keyof ContactSettings): string => {
    const value = raw?.[key];
    return value && value.trim().length > 0 ? value : FALLBACKS[key];
  };

  const settings: ContactSettings = {
    whatsappNumber: pick("whatsappNumber"),
    phone: pick("phone"),
    email: pick("email"),
    whatsappMessageEn: pick("whatsappMessageEn"),
    whatsappMessageAr: pick("whatsappMessageAr"),
    youtubeUrl: pick("youtubeUrl"),
    linkedinUrl: pick("linkedinUrl"),
    facebookUrl: pick("facebookUrl"),
    instagramUrl: pick("instagramUrl"),
    tiktokUrl: pick("tiktokUrl"),
    twitterUrl: pick("twitterUrl"),
    telegramUrl: pick("telegramUrl"),
    websiteUrl: pick("websiteUrl"),
  };

  return { data: settings, isLoading };
}
