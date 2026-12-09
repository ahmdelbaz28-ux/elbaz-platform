-- ══════════════════════════════════════════════════════════════════════
-- MIGRATION — Screen Share Sessions Tracking
-- (wired as db-init v19; the file keeps its v17 working name for history —
--  review fix 2026-12-09 documents the mismatch instead of renaming it to
--  avoid touching already-deployed boot paths)
--
-- screenShareSessions  — tracks user screen share sessions for quota enforcement
--                        and BYOK requirement after 5 free sessions
--                        Also stores detected program for electrical classification
--
-- Executed idempotently by api/lib/db-init.ts (CREATE TABLE IF NOT EXISTS).
-- Kept as raw SQL (repo convention) so DDL lives outside TypeScript analysis.
-- ══════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS `screenShareSessions` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `userId` BIGINT UNSIGNED NOT NULL,
  `startedAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `endedAt` TIMESTAMP NULL,
  `frameCount` INT UNSIGNED NOT NULL DEFAULT 0,
  `programDetected` ENUM('ETAP','SKM','PowerFactory','DIgSILENT','PowerWorld','Other') NOT NULL DEFAULT 'Other',
  `quotaKey` VARCHAR(128) NOT NULL COMMENT 'userId#screen for quota tracking',
  `createdAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updatedAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `idx_user_started` (`userId`, `startedAt`),
  INDEX `idx_quota_key` (`quotaKey`),
  INDEX `idx_user_ended` (`userId`, `endedAt`),
  CONSTRAINT `fk_screen_sessions_user` FOREIGN KEY (`userId`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;