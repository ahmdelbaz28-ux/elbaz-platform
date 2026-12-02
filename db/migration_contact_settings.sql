-- Migration: Add contact section to siteSettings
-- This seeds the default contact information that can be managed from the admin dashboard.
-- All contact info across the site (WhatsApp button, footer social links, etc.) reads from these settings.
-- ✅ ADMIN-EDITS-WIN: the upsert only fills '#'/'' sentinel rows — values an
-- admin saved from the dashboard are never overwritten by a re-run.

-- Reusable section literal (SonarCloud plsql:S1192 — define a constant
-- instead of duplicating 'contact' across all 12 rows below).
SET @contact_section = 'contact';

INSERT INTO siteSettings (section, `key`, value, type, sortOrder) VALUES
(@contact_section, 'whatsappNumber', '201061857305', 'text', 1),
(@contact_section, 'phone', '01061857305', 'text', 2),
(@contact_section, 'email', 'contact@ahmedelbaz.com', 'text', 3),
(@contact_section, 'whatsappMessageEn', 'Hi! I''m interested in your engineering courses. Can you help me?', 'text', 4),
(@contact_section, 'whatsappMessageAr', 'مرحباً! أنا مهتم بالكورسات الهندسية. ممكن تساعدني؟', 'text', 5),
(@contact_section, 'youtubeUrl', 'https://youtube.com/playlist?list=PLeeb5_Qjhcgc', 'url', 10),
(@contact_section, 'linkedinUrl', '#', 'url', 11),
(@contact_section, 'facebookUrl', 'https://www.facebook.com/share/14zCVQBJ6ha/', 'url', 12),
(@contact_section, 'instagramUrl', 'https://www.instagram.com/ahmedetap1', 'url', 13),
(@contact_section, 'tiktokUrl', 'https://www.tiktok.com/@ahmedetap', 'url', 14),
(@contact_section, 'twitterUrl', '', 'url', 15),
(@contact_section, 'websiteUrl', 'https://ahmedelbaz.qzz.io', 'url', 16),
(@contact_section, 'telegramUrl', 'https://t.me/engahmedetap', 'url', 17)
ON DUPLICATE KEY UPDATE `value` = IF(`value` IN ('#', ''), VALUES(`value`), `value`);
