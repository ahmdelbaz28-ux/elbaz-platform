import {
  AlertCircle,
  Award,
  Building2,
  CheckCircle,
  CheckCircle2,
  ChevronRight,
  Clock,
  Copy,
  CreditCard,
  Hourglass,
  ImageOff,
  Infinity as InfinityIcon,
  Landmark,
  Loader2,
  Lock,
  Maximize,
  Pause,
  Phone,
  PlayCircle,
  Shield,
  Smartphone,
  Star,
  StickyNote,
  Trash2,
  Users,
  Volume2,
  VolumeX,
  Wallet,
  X,
  Zap,
} from "lucide-react";
import { forwardRef, lazy, Suspense, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { toast } from "sonner";
import CourseReviews from "@/components/CourseReviews";
import Seo from "@/components/SEO";
import { Button } from "@/components/ui/button";
import YouTubeLessonPlayer from "@/components/YouTubeLessonPlayer";
import { useAuth } from "@/hooks/useAuth";
import { useTranslation } from "@/hooks/useTranslation";
import { useWatchTracker } from "@/hooks/useWatchTracker";
import { trackEvent, trackLearning, trackPlatform } from "@/lib/clarity";
import { formatNumber } from "@/lib/format";
import { youTubeThumbnailFallback } from "@/lib/youtube-url";
import { useScreenDetails } from "@/lib/screen-context";
import { trpc } from "@/providers/trpc";

const QuizComponent = lazy(() => import("@/components/QuizComponent"));

// ─── Course Thumbnail with Graceful Fallback ────────────────────────────────

function CourseThumbnailWithFallback({ thumbnail, title }: { readonly thumbnail: string | null; readonly title: string }) {
  const [err, setErr] = useState(false);
  const [thumbSrc, setThumbSrc] = useState(thumbnail);
  const [prevThumbnail, setPrevThumbnail] = useState(thumbnail);
  if (prevThumbnail !== thumbnail) {
    setPrevThumbnail(thumbnail);
    setThumbSrc(thumbnail);
    setErr(false);
  }

  const onThumbError = () => {
    // ✅ PARITY (2026-12-23, owner report "cover missing inside the course"):
    // the course card (CourseCard) degrades maxres→hq→mq before giving up —
    // this component gave up on the FIRST error, so the same broken ytimg
    // size that the card healed left the player page cover-less. Mirror the
    // card's chain before falling back to the placeholder.
    const next = youTubeThumbnailFallback(thumbSrc);
    if (next) {
      setThumbSrc(next);
      return;
    }
    setErr(true);
  };

  if (err) {
    return (
      <div className="aspect-video w-full bg-gradient-to-br from-[#0a1628] to-[#1e2d3d] flex items-center justify-center">
        <div className="text-center">
          <ImageOff className="mx-auto h-10 w-10 text-[#475569]" />
          <p className="mt-2 text-xs text-[#475569]">{title}</p>
        </div>
      </div>
    );
  }

  return (
    <img
      src={thumbSrc || "/hero-main.svg"}
      alt={title}
      onError={onThumbError}
      className="aspect-video w-full object-cover opacity-100"
    />
  );
}

// ─── Video Player Component ──────────────────────────────────────────────────

interface ProtectedVideoPlayerProps {
  readonly videoUrl: string;
  readonly hlsUrl?: string | null;
  readonly username: string;
  readonly lessonTitle: string;
  readonly lessonId?: number;
  readonly courseId?: number;
  readonly isTrackingEnabled?: boolean;
  readonly lang: "en" | "ar";
  /** Fired when a video plays to the end and the server marks the lesson
   *  complete — lets the parent refetch enrollment/certificate state. */
  readonly onLessonCompleted?: () => void;
  /** Fired on play/pause transitions — drives the floating mini-player. */
  readonly onPlayStateChange?: (playing: boolean) => void;
}

interface ProtectedVideoPlayerHandle {
  getVideoRef: () => HTMLVideoElement | null;
  /** Current playback position in seconds (0 when unavailable). */
  getCurrentTime: () => number;
  /** Jump to a position in seconds — used by the timestamped notes panel. */
  seekTo: (seconds: number) => void;
}

const ProtectedVideoPlayer = forwardRef<ProtectedVideoPlayerHandle, ProtectedVideoPlayerProps>(
  function ProtectedVideoPlayerInner({ videoUrl, hlsUrl, username, lessonTitle, lessonId, courseId, isTrackingEnabled, lang, onLessonCompleted, onPlayStateChange }, ref) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [isBuffering, setIsBuffering] = useState(false);
  const [videoError, setVideoError] = useState(false);
  const [volume, setVolume] = useState(1);
  const hlsControllerRef = useRef<{ destroy: () => void } | null>(null); // HLS controller

  const formatTime = (seconds: number) => {
    if (!seconds || Number.isNaN(seconds)) return "0:00";
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, "0")}`;
  };

  const handleTimeUpdate = useCallback(() => {
    if (videoRef.current) {
      setCurrentTime(videoRef.current.currentTime);
      if (videoRef.current.buffered.length > 0) {
        const buffEnd = videoRef.current.buffered.end(videoRef.current.buffered.length - 1);
        setBuffered(buffEnd);
      }
    }
  }, []);

  const handlePlay = useCallback(() => {
    setIsPlaying(true);
    // Track video play in Clarity (fire once per play action)
    trackEvent("video_play", { lessonId: lessonId || 0, courseId: courseId || 0, lessonTitle });
    onPlayStateChange?.(true);
  }, [lessonId, courseId, lessonTitle, onPlayStateChange]);
  const handlePause = useCallback(() => {
    setIsPlaying(false);
    onPlayStateChange?.(false);
  }, [onPlayStateChange]);

  const handleTogglePlay = useCallback(() => {
    if (!videoRef.current) return;
    if (videoRef.current.paused) {
      // ✅ FIX: play() returns a Promise — catch DOMException (autoplay blocked)
      const playPromise = videoRef.current.play();
      if (playPromise !== undefined) {
        playPromise.catch((err: DOMException) => {
          // Autoplay was prevented — user needs to interact first (browser policy)
          console.warn("[Video] play() blocked:", err.message);
        });
      }
    } else {
      videoRef.current.pause();
    }
  }, []);

  const handleSeek = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (!videoRef.current) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pos = (e.clientX - rect.left) / rect.width;
    videoRef.current.currentTime = pos * duration;
  }, [duration]);

  // Keyboard seek handler (SonarCloud S1082). The progress bar div has an
  // onClick handler so it must also be keyboard-accessible. handleSeek
  // consumes a MouseEvent (it reads clientX), so we cannot reuse it for
  // keyboard events — instead we step the currentTime directly.
  const handleSeekKey = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!videoRef.current) return;
    const v = videoRef.current;
    const step = Math.max(5, duration * 0.05); // 5% of duration, min 5s
    switch (e.key) {
      case "ArrowLeft":
        e.preventDefault();
        v.currentTime = Math.max(0, v.currentTime - step);
        break;
      case "ArrowRight":
        e.preventDefault();
        v.currentTime = Math.min(duration, v.currentTime + step);
        break;
      case "Home":
        e.preventDefault();
        v.currentTime = 0;
        break;
      case "End":
        e.preventDefault();
        v.currentTime = duration;
        break;
      case "Enter":
      case " ":
        e.preventDefault();
        handleTogglePlay();
        break;
    }
  }, [duration, handleTogglePlay]);

  const handleVolumeChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const val = Number.parseFloat(e.target.value);
    setVolume(val);
    if (videoRef.current) {
      videoRef.current.volume = val;
      setIsMuted(val === 0);
    }
  }, []);

  const handleToggleMute = useCallback(() => {
    if (!videoRef.current) return;
    if (isMuted) {
      videoRef.current.muted = false;
      videoRef.current.volume = volume || 0.5;
      setIsMuted(false);
    } else {
      videoRef.current.muted = true;
      setIsMuted(true);
    }
  }, [isMuted, volume]);

  const handleFullscreen = useCallback(() => {
    if (!containerRef.current) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {
        // Intentionally ignored: exiting fullscreen can reject if already exited (S9383).
      });
    } else {
      containerRef.current.requestFullscreen().catch(() => {});
    }
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!videoRef.current) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      switch (e.key) {
        case " ":
        case "k":
          e.preventDefault();
          handleTogglePlay();
          break;
        case "m":
          e.preventDefault();
          handleToggleMute();
          break;
        case "f":
          e.preventDefault();
          handleFullscreen();
          break;
        case "ArrowLeft":
          e.preventDefault();
          videoRef.current.currentTime -= 10;
          break;
        case "ArrowRight":
          e.preventDefault();
          videoRef.current.currentTime += 10;
          break;
        case "ArrowUp":
          e.preventDefault();
          videoRef.current.volume = Math.min(1, videoRef.current.volume + 0.1);
          break;
        case "ArrowDown":
          e.preventDefault();
          videoRef.current.volume = Math.max(0, videoRef.current.volume - 0.1);
          break;
      }
    };
    globalThis.addEventListener("keydown", handleKeyDown);
    return () => globalThis.removeEventListener("keydown", handleKeyDown);
  }, [handleTogglePlay, handleToggleMute, handleFullscreen]);

  // ─── Watch Time Tracking ───
  const { resumePosition } = useWatchTracker({
    lessonId: lessonId || null,
    videoRef,
    enabled: !!isTrackingEnabled,
    // 🐛 FIX (video-lesson completion): when the video ends and the server
    // marks the lesson complete, notify the parent so it refetches the
    // enrollment status and the "Get Your Certificate" CTA appears live.
    onLessonCompleted,
  });

  // ─── Video Source Loading (HLS or MP4) ───
  // Isolated in src/lib/hls-loader.ts to prevent minifier variable collisions
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !videoUrl) return;

    // Cleanup previous
    if (hlsControllerRef.current) {
      hlsControllerRef.current.destroy();
      hlsControllerRef.current = null;
    }

    const isHls = hlsUrl && (videoUrl.endsWith(".m3u8") || hlsUrl.endsWith(".m3u8"));
    const sourceUrl = isHls ? hlsUrl! : videoUrl;

    if (isHls) {
      import("@/lib/hls-loader")
        .then(({ loadHlsVideo }) => {
          hlsControllerRef.current = loadHlsVideo({
            video,
            sourceUrl,
            fallbackUrl: videoUrl,
          });
        })
        .catch(() => {
          // HLS module failed to load — fall back to native video playback (S9383).
          video.src = videoUrl;
        });
    } else {
      video.src = sourceUrl;
    }

    return () => {
      if (hlsControllerRef.current) {
        hlsControllerRef.current.destroy();
        hlsControllerRef.current = null;
      }
    };
  }, [videoUrl, hlsUrl]);

  // Auto-resume from saved position
  useEffect(() => {
    if (resumePosition > 5 && videoRef.current) {
      videoRef.current.currentTime = resumePosition;
    }
  }, [resumePosition]);

  // Expose the playback surface to the parent: notes capture/seek + any
  // parent-driven seek control. The handle stays stable across renders.
  useImperativeHandle(ref, () => ({
    getVideoRef: () => videoRef.current,
    getCurrentTime: () => videoRef.current?.currentTime ?? 0,
    seekTo: (seconds: number) => {
      const video = videoRef.current;
      if (!video) return;
      video.currentTime = Math.max(0, seconds);
      video.play().catch(() => undefined); // autoplay-safe: user already interacted
    },
  }), []);

  const progress = duration > 0 ? (currentTime / duration) * 100 : 0;
  const bufferedProgress = duration > 0 ? (buffered / duration) * 100 : 0;

  return (
    <div
      ref={containerRef}
      className="protected-video no-select relative bg-black"
      role="application"
      aria-label="Protected video player"
      onContextMenu={(e) => e.preventDefault()}
      data-lesson-id={lessonId || 0}
    >
      <div className="absolute inset-0 z-10 overflow-hidden pointer-events-none opacity-[0.03]">
        {Array.from({ length: 12 }).map((_, i) => {
          const top = (i % 6) * 110 + 30;
          const left = (i % 2) * 120;
          return (
            <div
              key={`wm-${top}-${left}`}
              className="watermark whitespace-nowrap absolute text-white font-medium"
              style={{
                top: `${top}px`,
                left: `${left}px`,
                transform: "rotate(-15deg)",
                fontSize: "14px",
              }}
            >
              Elbaz LMS / {username}
            </div>
          );
        })}
      </div>

      <video
        ref={videoRef}
        className="aspect-video w-full"
        controlsList="nodownload nofullscreen noremoteplayback"
        disablePictureInPicture
        disableRemotePlayback
        playsInline
        preload="metadata"
        onTimeUpdate={handleTimeUpdate}
        onPlay={handlePlay}
        onPause={handlePause}
        onWaiting={() => setIsBuffering(true)}
        onPlaying={() => setIsBuffering(false)}
        onCanPlay={() => setIsBuffering(false)}
        onDurationChange={() => setDuration(videoRef.current?.duration || 0)}
        onLoadedMetadata={() => setDuration(videoRef.current?.duration || 0)}
        onError={() => { setIsBuffering(false); setVideoError(true); }}
      >
        {/* Captions track placeholder — captions are loaded dynamically via
            HLS.js once the active playlist resolves (SonarCloud S4084). */}
        <track kind="captions" src="" label="Captions (loaded dynamically)" />
        {lessonTitle}
      </video>

      {!isPlaying && (
        <button
          onClick={handleTogglePlay}
          className="absolute inset-0 z-20 flex items-center justify-center bg-black/30 transition-opacity"
        >
          <div className="flex h-16 w-16 items-center justify-center rounded-full bg-[rgba(6,182,212,0.9)] transition-transform hover:scale-110">
            <PlayCircle className="h-10 w-10 text-white ml-1" />
          </div>
        </button>
      )}

      {isBuffering && !videoError && (
        <div className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none">
          <Loader2 className="h-10 w-10 animate-spin text-[#06b6d4]" />
        </div>
      )}

      {videoError && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-black/80 gap-3">
          <AlertCircle className="h-10 w-10 text-[#ef4444]" />
          <p className="text-sm text-[#f0f4f8]">
            {lang === "en" ? "Failed to load video. Please try again." : "فشل تحميل الفيديو. يرجى المحاولة مرة أخرى."}
          </p>
          <Button
            size="sm"
            variant="outline"
            className="border-[#06b6d4] text-[#06b6d4] hover:bg-[rgba(6,182,212,0.1)]"
            onClick={() => { setVideoError(false); if (videoRef.current) videoRef.current.load(); }}
          >
            {lang === "en" ? "Retry" : "إعادة المحاولة"}
          </Button>
        </div>
      )}

      <div className="absolute end-3 top-3 z-30 flex items-center gap-1 rounded-md border border-[#06b6d4] bg-[rgba(6,182,212,0.15)] px-2 py-1">
        <Shield className="h-3 w-3 text-[#06b6d4]" />
        <span className="text-[11px] font-medium text-[#06b6d4]">Protected</span>
      </div>

      {/* biome-ignore lint/a11y/useSemanticElements: <fieldset> lacks needed flexbox layout; role=group is WAI-ARIA compliant for custom video controls */}
      <div // NOSONAR — S6819: shadcn/ui ARIA role pattern for video controls container
        className="absolute bottom-0 left-0 right-0 z-30 bg-gradient-to-t from-black/90 via-black/50 to-transparent px-4 pb-3 pt-8 opacity-0 transition-opacity group-hover:opacity-100 hover:!opacity-100"
        style={{ opacity: isPlaying ? 0.6 : 0 }}
        onMouseEnter={(e) => (e.currentTarget.style.opacity = "1")}
        onMouseLeave={(e) => (e.currentTarget.style.opacity = isPlaying ? "0.6" : "0")}
        // NOSONAR — S6847: this overlay is intentionally a non-interactive
        // container for the play/mute/seek controls below; click handler only
        // stops propagation so clicks on the overlay do not bubble to the
        // parent video element. Keyboard shortcuts are handled by the inner
        // buttons natively.
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.currentTarget.style.opacity = "0";
          } else if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            handleTogglePlay();
          }
        }}
        role="group" // NOSONAR — S6819: shadcn/ui ARIA role pattern for video controls container
        aria-label="Video controls"
        tabIndex={0} // NOSONAR — S6845: tabIndex lets the overlay receive focus so the Escape/Enter/Space shortcuts above work for keyboard users.
      >
        <div className="group/progress relative mb-2 h-1.5 cursor-pointer rounded-full bg-white/20 transition-all group-hover/progress:h-2.5"
          onClick={handleSeek}
          // Keyboard seek: ArrowLeft/Right step 5%, Home/End jump to
          // start/end, Enter/Space toggles play. Required by SonarCloud
          // S1082 because this div has a click handler but is not a button.
          onKeyDown={handleSeekKey}
          role="slider"
          tabIndex={0}
          aria-label="Seek video"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress)}
        >
          <div className="absolute inset-y-0 start-0 rounded-full bg-white/20" style={{ width: `${bufferedProgress}%` }} />
          <div className="absolute inset-y-0 start-0 rounded-full bg-[#06b6d4]" style={{ width: `${progress}%` }} />
        </div>
        <div className="flex items-center gap-3">
          <button onClick={handleTogglePlay} className="text-white transition-colors hover:text-[#06b6d4]">
            {isPlaying ? <Pause className="h-5 w-5" /> : <PlayCircle className="h-5 w-5" />}
          </button>
          <div className="group/vol flex items-center gap-1">
            <button onClick={handleToggleMute} className="text-white transition-colors hover:text-[#06b6d4]">
              {isMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </button>
            <input
              type="range"
              min="0"
              max="1"
              step="0.05"
              value={isMuted ? 0 : volume}
              onChange={handleVolumeChange}
              className="hidden h-1 w-16 cursor-pointer accent-[#06b6d4] group-hover/vol:block"
            />
          </div>
          <span className="text-xs text-white/80">{formatTime(currentTime)} / {formatTime(duration)}</span>
          <div className="flex-1" />
          <button onClick={handleFullscreen} className="text-white transition-colors hover:text-[#06b6d4]">
            <Maximize className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
});

// ─── Lesson Notes Panel — the personal engineering notebook ──────────────────
// Notes are stamped with the exact video second they were written at; tapping
// a note seeks the player straight back to that moment.

interface NoteItem {
  id: number;
  content: string;
  timestampSeconds: number | null;
  isPinned: boolean;
}

function formatNoteTimestamp(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds)) return "";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

interface LessonNotesPanelProps {
  readonly lessonId: number;
  readonly courseId: number;
  readonly playerRef: React.RefObject<ProtectedVideoPlayerHandle | null>;
  readonly lang: "en" | "ar";
  /** Called when a note seek happens (lets the parent expand the mini-player). */
  readonly onSeek?: () => void;
}

function LessonNotesPanel({ lessonId, courseId, playerRef, lang, onSeek }: LessonNotesPanelProps) {
  const [draft, setDraft] = useState("");
  const [capturedSeconds, setCapturedSeconds] = useState<number | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);

  const notesQuery = trpc.notes.list.useQuery(
    { lessonId, courseId, page: 1, limit: 50 },
    { enabled: true }
  );
  const notes = (notesQuery.data?.items ?? []) as NoteItem[];

  const createNote = trpc.notes.create.useMutation({
    onSuccess: () => {
      setDraft("");
      setCapturedSeconds(null);
      void notesQuery.refetch();
      toast.success(lang === "ar" ? "الملحوظة اتحفظت ✍️" : "Note saved ✍️");
    },
    onError: () => {
      toast.error(lang === "ar" ? "تعذر حفظ الملحوظة — حاول تاني" : "Failed to save note — try again");
    },
  });

  const deleteNote = trpc.notes.delete.useMutation({
    onSuccess: () => {
      void notesQuery.refetch();
    },
  });

  const capturePosition = useCallback(() => {
    const current = playerRef.current?.getCurrentTime() ?? null;
    setCapturedSeconds(
      typeof current === "number" && Number.isFinite(current) && current > 0.5 ? Math.floor(current) : null,
    );
    setIsExpanded(true);
  }, [playerRef]);

  const handleAddNote = () => {
    const content = draft.trim();
    if (!content) return;
    createNote.mutate({
      courseId,
      lessonId,
      content,
      ...(capturedSeconds != null ? { timestampSeconds: capturedSeconds } : {}),
      isPinned: false,
    });
  };

  const handleSeekTo = (seconds: number) => {
    playerRef.current?.seekTo(seconds);
    onSeek?.();
  };

  const ar = lang === "ar";

  const savingNoteLabel = ar ? "جاري الحفظ..." : "Saving...";
  const saveNoteLabel = ar ? "حفظ الملحوظة" : "Save note";

  return (
    <div className="mb-8 rounded-xl border border-[#1f2d44] bg-[#111827] p-6">
      <div className="flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-lg font-semibold text-[#f0f4f8]">
          <StickyNote className="h-4 w-4 text-[#06b6d4]" />
          {ar ? "ملحوظاتي على الدرس" : "My Lesson Notes"}
        </h2>
        <button
          onClick={capturePosition}
          className="rounded-lg border border-[#06b6d4]/50 px-3 py-1.5 text-xs font-semibold text-[#06b6d4] transition-colors hover:bg-[rgba(6,182,212,0.1)]"
        >
          {ar ? "+ ملحوظة عند هذه الثانية" : "+ Note at this moment"}
        </button>
      </div>

      {isExpanded && (
        <div className="mt-4 rounded-lg border border-[#1f2d44] bg-[#0d1420] p-3">
          {capturedSeconds != null && (
            <div className="mb-2 flex items-center gap-2">
              <span className="rounded bg-[rgba(6,182,212,0.15)] px-2 py-0.5 text-xs font-bold text-[#06b6d4]">
                ⏱ {formatNoteTimestamp(capturedSeconds)}
              </span>
              <span className="text-xs text-[#64748b]">
                {ar ? "هتتخزن مع الملحوظة — اضغط عليها بعدين يرجعك للثانية دي" : "stored with the note — tap it later to seek back"}
              </span>
            </div>
          )}
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={ar ? "اكتب ملحوظتك الهندسية هنا..." : "Write your engineering note here..."}
            rows={2}
            className="w-full resize-none rounded-lg border border-[#1f2d44] bg-[#111827] p-2.5 text-sm text-[#f0f4f8] placeholder-[#64748b] outline-none focus:border-[#06b6d4]"
          />
          <div className="mt-2 flex items-center justify-end gap-2">
            <button
              onClick={() => { setIsExpanded(false); setDraft(""); setCapturedSeconds(null); }}
              className="rounded-lg px-3 py-1.5 text-xs text-[#94a3b8] transition-colors hover:text-[#f0f4f8]"
            >
              {ar ? "إلغاء" : "Cancel"}
            </button>
            <button
              onClick={handleAddNote}
              disabled={!draft.trim() || createNote.isPending}
              className="rounded-lg bg-[#06b6d4] px-4 py-1.5 text-xs font-semibold text-[#04121c] transition-colors hover:bg-[#0891b2] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {createNote.isPending ? savingNoteLabel : saveNoteLabel}
            </button>
          </div>
        </div>
      )}

      {notes.length > 0 ? (
        <ul className="mt-4 space-y-2">
          {notes.map((note) => (
            <li
              key={note.id}
              className="group flex items-start gap-3 rounded-lg border border-[#1f2d44] bg-[#0d1420] px-3 py-2.5"
            >
              {note.timestampSeconds != null ? (
                <button
                  onClick={() => handleSeekTo(note.timestampSeconds as number)}
                  title={ar ? "اضغط للرجوع لهذه اللحظة" : "Click to seek to this moment"}
                  className="shrink-0 rounded bg-[rgba(6,182,212,0.15)] px-2 py-1 font-mono text-xs font-bold text-[#06b6d4] transition-colors hover:bg-[#06b6d4] hover:text-[#04121c]"
                >
                  {formatNoteTimestamp(note.timestampSeconds)}
                </button>
              ) : (
                <StickyNote className="mt-1 h-3.5 w-3.5 shrink-0 text-[#64748b]" />
              )}
              <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm text-[#f0f4f8]">{note.content}</p>
              <button
                onClick={() => deleteNote.mutate({ id: note.id })}
                aria-label={ar ? "حذف الملحوظة" : "Delete note"}
                className="shrink-0 text-[#64748b] opacity-0 transition-all hover:text-[#ef4444] group-hover:opacity-100"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        !isExpanded && (
          <p className="mt-3 text-sm text-[#64748b]">
            {ar
              ? "لسه مفيش ملحوظات — اضغط «ملحوظة عند هذه الثانية» وأنت بتتفرج وسجل أي معلومة مهمة."
              : "No notes yet — tap “Note at this moment” while watching to capture key ideas."}
          </p>
        )
      )}
    </div>
  );
}

// ─── Main Course Detail Page ─────────────────────────────────────────────────

export default function CourseDetail() { // NOSONAR — large course-detail page with curriculum accordion, payment flow, video player, lessons, certificate; extraction would require prop-drilling 20+ hooks/refs
  const { slug } = useParams<{ slug: string }>();
  const { t, lang } = useTranslation();
  const { user, isAuthenticated } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  // Store timeout IDs for cleanup to prevent memory leaks
  const pendingTimeouts = useRef<ReturnType<typeof setTimeout>[]>([]);

  // Cleanup all pending timeouts on unmount
  useEffect(() => {
    return () => {
      pendingTimeouts.current.forEach(clearTimeout);
      pendingTimeouts.current = [];
    };
  }, []);

  const [activeLesson, setActiveLesson] = useState<number | null>(null);
  // Floating mini-player (YouTube-style): when the student scrolls past the
  // player while the video is playing, the SAME video element docks into a
  // fixed corner box — no remount, playback never stops.
  const playerRef = useRef<ProtectedVideoPlayerHandle>(null);
  const playerShellRef = useRef<HTMLDivElement>(null);
  const [isVideoPlaying, setIsVideoPlaying] = useState(false);
  const [isMiniPlayer, setIsMiniPlayer] = useState(false);
  const [showQuiz, setShowQuiz] = useState(false);
  const [showPayment, setShowPayment] = useState(false);
  const [phoneNumber, setPhoneNumber] = useState("");
  const [paymentStep, setPaymentStep] = useState<"idle" | "redirecting" | "processing" | "success" | "pending_approval" | "error">("idle");
  const [paymentTab, setPaymentTab] = useState<"electronic" | "manual">("electronic");
  const [manualMethod, setManualMethod] = useState<"vodafone_cash" | "instapay" | "bank_transfer">("vodafone_cash");
  const [transferReference, setTransferReference] = useState("");
  const [copiedChannel, setCopiedChannel] = useState<string | null>(null);
  const [manualTransactionId, setManualTransactionId] = useState<string | null>(null);
  const [paymentError, setPaymentError] = useState<string | null>(null);

  // Promo code states
  const [promoCode, setPromoCode] = useState("");
  const [promoValidation, setPromoValidation] = useState<{
    valid: boolean;
    promoId?: number;
    discountType?: string;
    discountValue?: string;
    discountAmount?: string;
    finalAmount?: string;
    description?: string;
    error?: string;
  } | null>(null);
  const [isApplyingPromo, setIsApplyingPromo] = useState(false);

  // Check if we're returning from a payment (via URL parameter)
  const checkingPaymentTxn = searchParams.get("txn");

   const { data: course, isLoading } = trpc.course.bySlug.useQuery<CourseData | null>(
     { slug: slug! },
     { enabled: !!slug }
   );

  // ─── Course interface (derived from bySlug output) ───

  // ─── Course interface (derived from bySlug output) ───

   interface LessonData { id: number; titleAr: string | null; titleEn: string | null; isFree: boolean | null; durationMinutes: number | null; videoUrl: string | null; type?: string | null; }
   interface CourseData {
     id: number;
     slug?: string | null;
     titleAr: string | null;
     titleEn: string | null;
     descriptionAr: string | null;
     descriptionEn: string | null;
     learningOutcomesAr: unknown;
     learningOutcomesEn: unknown;
     thumbnail: string | null;
     price: string | null;
     originalPrice: string | null;
     isPremium: boolean | null;
     isPublished: boolean | null;
     rating: string | null;
     studentCount: number | null;
     durationHours: number | null;
     category: { nameEn: string | null; nameAr: string | null } | null;
     lessons: LessonData[];
   }
  useEffect(() => {
    if (course?.id) {
      trackLearning("course_view", { courseId: course.id, slug: slug, isPremium: course.isPremium ?? false });
    }
  }, [course?.id, slug, course?.isPremium]);  

  const { data: enrollmentStatus, refetch: refetchEnrollment } = trpc.course.checkEnrollment.useQuery(
    { courseId: course?.id || 0 },
    { enabled: !!course && !!user, staleTime: 0 }
  );
  // staleTime: 0 — the global 5-minute fresh window + the localStorage query
  // persister kept the PRE-payment enrolled:false state "fresh" after the
  // redirect back from the gateway (even through location.reload()), leaving
  // paying customers staring at "Buy Now" for up to 5 minutes. Enrollment
  // state must always be verified against the server on mount.
  const isEnrolled = enrollmentStatus?.enrolled ?? false;
  const isCourseCompleted = enrollmentStatus?.isCompleted ?? false;

  // ✅ OWNER CONTRACT (2026-12-03): the subscribe-to-the-channel gate is
  // GONE — clicking a lesson fetches its video directly and plays. No
  // settings query, no unlock ticket, no SUBSCRIBE_REQUIRED self-heal.
  const { data: authedVideoData, isLoading: authedVideoLoading, error: lessonVideoError, refetch: refetchLessonVideo } = trpc.course.lessonVideo.useQuery(
    { lessonId: activeLesson || 0 },
    {
      enabled: !!activeLesson && isAuthenticated,
      retry: (failureCount) => failureCount < 2,
    },
  );

  const videoData = authedVideoData;
  const videoLoading = authedVideoLoading;

  // ─── Scroll-to-player on lesson pick ────
  // On phones the lesson list sits BELOW the video area (stacked layout);
  // tapping a lesson name must bring the player back into view — otherwise
  // the viewer has no idea the video above already switched. On desktop the
  // player is side-by-side with the list and already visible: no scroll.
  // A docked mini-player is expanded first, so the user lands on the real
  // player, and a playing docked video would otherwise keep playing hidden.
  const scrollPlayerIntoView = useCallback(() => {
    setIsMiniPlayer(false);
    const shell = playerShellRef.current;
    if (!shell) return;
    const rect = shell.getBoundingClientRect();
    const margin = 80; // sticky header allowance — “visible” means fully on screen
    const inView = rect.top >= -margin && rect.bottom <= (globalThis.innerHeight || 0) + margin;
    if (!inView) {
      shell.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, []);

  // ─── Floating mini-player (YouTube-style dock-while-scrolling) ───
  // One IntersectionObserver on the player shell. Scrolling past a PLAYING
  // video docks it; scrolling back expands it. The video element itself
  // never leaves the React tree — only its container classes change — so
  // playback never restarts and the presigned URL is never re-fetched.
  useEffect(() => {
    const shell = playerShellRef.current;
    if (!shell || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      if (!entry.isIntersecting && isVideoPlaying) {
        setIsMiniPlayer(true);
      } else if (entry.isIntersecting) {
        setIsMiniPlayer(false);
      }
    }, { threshold: 0.3 });
    observer.observe(shell);
    return () => observer.disconnect();
  }, [isVideoPlaying]);

  const expandMiniPlayer = useCallback(() => {
    setIsMiniPlayer(false);
    // Bring the in-flow player back into view.
    playerShellRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, []);

  const closeMiniPlayer = useCallback(() => {
    setIsMiniPlayer(false);
    try { playerRef.current?.getVideoRef()?.pause(); } catch { /* already paused */ }
    playerShellRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, []);

  const handlePlayStateChange = useCallback((playing: boolean) => {
    setIsVideoPlaying(playing);
    if (!playing) setIsMiniPlayer(false);
  }, []);

  // ✅ Derive values from course data (must be declared before use in hooks)
  const price = Number.parseFloat(course?.price || "0");
  const title = (lang === "ar" && course?.titleAr) ? course.titleAr : (course?.titleEn ?? "");

  // 🖥️ SCREEN CONTEXT: register the displayed course — plus the open lesson
  // or quiz meta — so the chatbot answers from the user's CURRENT screen.
  // Declared BEFORE the !course early-return (rules of hooks); everything is
  // optional-chained, and the hook unregisters on unmount/route change so a
  // stale course title can never leak onto another page's snapshot.
  const screenLesson = course?.lessons?.find((l) => l.id === activeLesson);
  let screenMeta: string | undefined;
  if (showQuiz) {
    screenMeta = lang === "ar" ? "الكويز مفتوح الآن" : "Quiz is open";
  } else if (screenLesson) {
    screenMeta = lang === "ar"
      ? `الدرس المفتوح: ${screenLesson.titleAr}`
      : `Open lesson: ${screenLesson.titleEn}`;
  }
  useScreenDetails(
    title
      ? {
          kind: "course",
          title,
          meta: screenMeta,
        }
      : null,
  );

  // ✅ Promo code validation (fetch-based, not tRPC)
  const validatePromo = useCallback(async () => {
    if (!promoCode.trim() || !course?.id) return;
    setIsApplyingPromo(true);
    try {
      const res = await fetch(`/api/promo/validate/${encodeURIComponent(promoCode.trim())}`, {
        headers: { "Content-Type": "application/json" },
      });
      const data = await res.json();
      if (res.ok && data.valid) {
        const discountValue = data.discount ?? 0;
        const discountAmount = ((price * discountValue) / 100).toFixed(2);
        setPromoValidation({
          valid: true,
          promoId: data.promoId,
          discountType: "percentage",
          discountValue: String(discountValue),
          discountAmount,
          finalAmount: (price - Number.parseFloat(discountAmount)).toFixed(2),
        });
      } else {
        setPromoValidation({ valid: false, error: data.error || (lang === "ar" ? "كود غير صالح" : "Invalid code") });
      }
    } catch {
      setPromoValidation({ valid: false, error: lang === "ar" ? "خطأ في الاتصال" : "Connection error" });
    } finally {
      setIsApplyingPromo(false);
    }
  }, [promoCode, course?.id, price, lang]);

  // Handle promo validation result
  useEffect(() => {
    // (removed tRPC-based effect; validation is now handled in validatePromo)
  }, []);

  // ✅ Poll payment status when returning from Paymob
  const { data: paymentStatus } = trpc.payment.verify.useQuery(
    { transactionId: checkingPaymentTxn || "" },
    {
      enabled: !!checkingPaymentTxn,
      refetchInterval: (query) => {
        // Stop polling when payment is confirmed or failed
        if (query.state.data?.status === "completed" || query.state.data?.status === "failed") return false;
        return 3000; // Poll every 3 seconds
      },
    }
  );

  // Handle payment result from polling
  useEffect(() => {
    if (!checkingPaymentTxn || !paymentStatus) return;

    if (paymentStatus.status === "completed") {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPaymentStep("success");
      // Clean URL after short delay
      const tid = setTimeout(() => {
        setSearchParams({}, { replace: true });
        globalThis.location.reload();
      }, 2000);
      pendingTimeouts.current.push(tid);
    } else if (paymentStatus.status === "failed" || paymentStatus.status === "expired") {
      setPaymentStep("error");
      setSearchParams({}, { replace: true });
    }
   }, [paymentStatus, paymentStatus?.status, checkingPaymentTxn, setSearchParams]);

  // Show processing state when checking payment
   useEffect(() => {
     if (checkingPaymentTxn && paymentStatus?.status === "pending") {
       // eslint-disable-next-line react-hooks/set-state-in-effect
       setPaymentStep("processing");
     }
   }, [checkingPaymentTxn, paymentStatus?.status]);

  const generateCertMutation = trpc.certificate.generate.useMutation({
    onSuccess: (data) => {
      toast.success(
        lang === "ar"
          ? "تم إنشاء الشهادة بنجاح!"
          : "Certificate generated successfully!",
      );
      if (data.certificateNumber) {
        navigate(`/certificate/${data.certificateNumber}`); // NOSONAR: S9383 — fire-and-forget by framework contract (void|Promise union)
      }
    },
    onError: (error) => {
      toast.error(
        error.message ||
          (lang === "ar" ? "فشل إنشاء الشهادة" : "Failed to generate certificate"),
      );
    },
  });

  const enrollMutation = trpc.payment.create.useMutation({
    onSuccess: (data) => {
      if ('duplicate' in data && data.duplicate) {
        // Duplicate payment attempt — just reload
        globalThis.location.reload();
        return;
      }

      if (data.requiresRedirect && data.paymentUrl) {
        // ✅ PAID COURSE: Redirect to Paymob payment page
        trackPlatform("payment_initiated", { courseId: course?.id });
        setPaymentStep("redirecting");

        // Save transaction ID in case user closes the tab
        sessionStorage.setItem("pending_payment", data.transactionId);

        // ✅ SECURITY HARDENING (cfskill audit run-3, U7-05): the server-driven
        // redirect target is checked against the Paymob hosted-checkout host
        // before navigating — a compromised/intercepted response can no longer
        // aim the buyer's browser at an arbitrary checkout look-alike.
        const targetUrl = data.paymentUrl ?? "";
        const isLocalE2eStub =
          typeof window !== "undefined" &&
          (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") &&
          targetUrl.startsWith("/api/__e2e/");
        if (!/^https:\/\/accept\.paymob\.com\//i.test(targetUrl) && !isLocalE2eStub) {
          console.error("[Payment] unexpected paymentUrl host — redirect blocked");
          return;
        }

        // Redirect to Paymob after a brief moment (to show the redirecting state)
        const tid = setTimeout(() => {
          globalThis.location.href = data.paymentUrl!;
        }, 800);
        pendingTimeouts.current.push(tid);
      } else if (!data.requiresRedirect) {
        // ✅ FREE COURSE: Reload to show enrolled state
        globalThis.location.reload();
      }
    },
    onError: (error) => {
      setPaymentStep("error");
      const code = (error.data as { code?: string } | undefined)?.code;
      if (code === "UNAUTHORIZED") {
        // ✅ FIX: session cookie expired while the UI still showed logged-in
        // (stale persisted cache) — the raw "UNAUTHORIZED" banner confused
        // users. Explain + auto-redirect to login, then bounce back here.
        setPaymentError(lang === "ar"
          ? "انتهت مدة جلسة الدخول — جارٍ تحويلك لتسجيل الدخول لإكمال عملية الشراء"
          : "Your session has expired — redirecting you to login to complete your purchase");
        const tid = setTimeout(() => {
          navigate(`/login?redirect=${encodeURIComponent(globalThis.location.pathname)}`, { replace: true }); /* NOSONAR: S9383 — fire-and-forget by framework contract */
        }, 1500);
        pendingTimeouts.current.push(tid);
        return;
      }
      setPaymentError(error.message || (lang === "ar" ? "فشل بدء عملية الدفع" : "Failed to initiate payment"));
    },
  });

  // ✅ Payment gateway availability (decides if electronic methods are usable)
  const { data: paymobStatus } = trpc.payment.isConfigured.useQuery(undefined, {
    enabled: !!course,
    staleTime: 60_000,
  });
  const paymobConfigured = paymobStatus?.configured === true;

  // ✅ Manual transfer details (Vodafone Cash / InstaPay / bank) set by the admin
  const { data: manualDetails } = trpc.payment.manualDetails.useQuery(undefined, {
    enabled: showPayment,
    staleTime: 60_000,
  });

  const manualChannels = [
    {
      key: "vodafone_cash" as const,
      label: lang === "ar" ? "فودافون كاش" : "Vodafone Cash",
      icon: <Wallet className="h-4 w-4" />,
      value: manualDetails?.vodafoneCashNumber || "",
    },
    {
      key: "instapay" as const,
      label: "InstaPay",
      icon: <Smartphone className="h-4 w-4" />,
      value: manualDetails?.instapayHandle || "",
    },
    {
      key: "bank_transfer" as const,
      label: lang === "ar" ? "تحويل بنكي" : "Bank Transfer",
      icon: <Landmark className="h-4 w-4" />,
      value: manualDetails?.bankTransferDetails || "",
    },
  ].filter((ch) => ch.value !== "");

  const availableManualChannels = manualChannels.filter((ch) => ch.key === manualMethod);
  const firstManualKey = manualChannels[0]?.key;

  // Auto-select the first available manual channel when details load, or when
  // the currently-selected channel has no value configured by the admin.
  useEffect(() => {
    if (!manualDetails) return;
    if (availableManualChannels.length > 0) return; // current selection still valid
    if (firstManualKey === undefined) return; // nothing to fall back to
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setManualMethod(firstManualKey);
  }, [manualDetails, firstManualKey, availableManualChannels.length]);

  // ✅ When the electronic gateway is disabled but manual transfer is available,
  // open the modal straight on the manual tab so users aren't shown dead buttons.
  useEffect(() => {
    if (showPayment && paymobStatus && !paymobStatus.configured && manualDetails?.enabled) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPaymentTab("manual");
    }
  }, [showPayment, paymobStatus, manualDetails?.enabled]);
  const copyChannelValue = useCallback(async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedChannel(key);
      setTimeout(() => setCopiedChannel((cur) => (cur === key ? null : cur)), 2000);
    } catch {
      toast.error(lang === "ar" ? "تعذر النسخ — انسخ يدوياً" : "Copy failed — copy manually");
    }
  }, [lang]);

  const manualPaymentMutation = trpc.payment.createManual.useMutation({
    onSuccess: (data) => {
      if ("duplicate" in data && data.duplicate) {
        globalThis.location.reload();
        return;
      }
      if ("requiresAdminApproval" in data && data.requiresAdminApproval) {
        // ✅ Pending manual payment submitted — show awaiting-approval state
        if ("transactionId" in data) setManualTransactionId(data.transactionId);
        setPaymentStep("pending_approval");
      } else if ("requiresRedirect" in data && !data.requiresRedirect) {
        // Free course enrolled instantly
        globalThis.location.reload();
      }
    },
    onError: (error) => {
      const code = (error.data as { code?: string } | undefined)?.code;
      if (code === "UNAUTHORIZED") {
        setPaymentError(lang === "ar"
          ? "انتهت مدة جلسة الدخول — جارٍ تحويلك لتسجيل الدخول لإكمال عملية الشراء"
          : "Your session has expired — redirecting you to login to complete your purchase");
        const tid = setTimeout(() => {
          navigate(`/login?redirect=${encodeURIComponent(globalThis.location.pathname)}`, { replace: true }); /* NOSONAR: S9383 — fire-and-forget by framework contract */
        }, 1500);
        pendingTimeouts.current.push(tid);
        return;
      }
      setPaymentError(error.message || (lang === "ar" ? "فشل إرسال طلب الدفع" : "Failed to submit payment"));
    },
  });

  const handleManualPayment = () => {
    const cleanPhone = phoneNumber.replaceAll(/[\s\-()]/g, "");
    if (cleanPhone.length < 11) {
      setPaymentError(lang === "ar" ? "رقم الموبايل مطلوب (11 رقم على الأقل)" : "Phone number is required (at least 11 digits)");
      return;
    }
    if (!manualDetails?.enabled || availableManualChannels.length === 0) {
      setPaymentError(lang === "ar" ? "الدفع اليدوي غير متاح حالياً" : "Manual payment is not available right now");
      return;
    }
    setPaymentError(null);
    trackEvent("payment_method_selected", { courseId: course?.id, method: manualMethod, slug, provider: "manual" });
    manualPaymentMutation.mutate({
      courseId: course!.id,
      paymentMethod: manualMethod,
      idempotencyKey: crypto.randomUUID(),
      phoneNumber: cleanPhone,
      reference: transferReference.trim() || undefined,
      promoCodeId: promoValidation?.valid && promoValidation.promoId ? promoValidation.promoId : undefined,
    });
  };

  const handleEnroll = () => {
    if (!isAuthenticated) {
      trackEvent("enrollment_click", { courseId: course?.id, slug, source: "enroll_button", isLoggedIn: false });
      // ✅ carry the course URL so login sends the buyer straight back here
      navigate(`/login?redirect=${encodeURIComponent(globalThis.location.pathname)}`); /* NOSONAR: S9383 — fire-and-forget by framework contract */
      return;
    }
    if (course?.isPremium && Number.parseFloat(course.price || "0") > 0) {
      trackEvent("enrollment_click", { courseId: course?.id, slug, source: "enroll_button", isLoggedIn: true, isPremium: true });
      setShowPayment(true);
    } else {
      trackEvent("enrollment_click", { courseId: course?.id, slug, source: "enroll_button", isLoggedIn: true, isPremium: false });
      enrollMutation.mutate({
        courseId: course!.id,
        // ✅ ROOT FIX (2026-12-04, free-enroll-blocked-by-paymob-guard): free
        // enrollments are NOT gateway payments. "wallet" used to route the
        // request through the Paymob electronic-intent guard, which refused
        // FREE enrollments with a masked INTERNAL_SERVER_ERROR whenever a
        // TEST key was configured in production. "other" (the server records
        // it as "free") keeps the free path outside every gateway branch.
        paymentMethod: "other",
        idempotencyKey: crypto.randomUUID(),
        phoneNumber: "",
        promoCodeId: promoValidation?.valid && promoValidation.promoId ? promoValidation.promoId : undefined,
      });
    }
  };

  const handlePayment = (method: "visa" | "wallet" | "paypal" | "kiosk" | "cash_collection") => {
    // ✅ Validate phone number (required by Paymob for all payment methods)
    const cleanPhone = phoneNumber.replaceAll(/[\s\-()]/g, "");
    if (cleanPhone.length < 11) {
      setPaymentError(lang === "ar" ? "رقم الموبايل مطلوب (11 رقم على الأقل)" : "Phone number is required (at least 11 digits)");
      return;
    }

    setPaymentError(null);
    setPaymentStep("idle");

    // Track payment method selection in Clarity
    trackEvent("payment_method_selected", { courseId: course?.id, method, slug });

    enrollMutation.mutate({
      courseId: course!.id,
      paymentMethod: method,
      idempotencyKey: crypto.randomUUID(),
      phoneNumber: cleanPhone,
      promoCodeId: promoValidation?.valid && promoValidation.promoId ? promoValidation.promoId : undefined,
    });
  };

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0a0e17]">
        <div className="h-12 w-12 animate-spin rounded-full border-4 border-[#1f2d44] border-t-[#06b6d4]" />
      </div>
    );
  }

  if (!course) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-[#0a0e17] px-4">
        <div className="text-center">
          <div className="mx-auto mb-4 flex h-20 w-20 items-center justify-center rounded-full bg-[rgba(6,182,212,0.1)]">
            <AlertCircle className="h-10 w-10 text-[#06b6d4]" />
          </div>
          <h2 className="text-2xl font-bold text-[#f0f4f8]">
            {lang === "ar" ? "الكورس غير موجود" : "Course Not Found"}
          </h2>
          <p className="mt-2 text-[#94a3b8]">
            {lang === "ar" ? "هذا الكورس غير موجود أو تم حذفه" : "This course doesn't exist or has been removed"}
          </p>
          <Button
            className="mt-6 bg-gradient-to-r from-[#06b6d4] to-[#0891b2] text-[#0a0e17]"
            onClick={() => navigate("/courses")}
          >
            {lang === "ar" ? "تصفح الكورسات" : "Browse Courses"}
          </Button>
        </div>
      </div>
    );
  }

  const description = lang === "ar" && course.descriptionAr ? course.descriptionAr : course.descriptionEn;
  const rawOutcomes = lang === "ar" && course.learningOutcomesAr
    ? course.learningOutcomesAr
    : course.learningOutcomesEn;
  // ✅ FIX: Ensure outcomes is always an array (DB may store as JSON string)
  const parsedOutcomes = typeof rawOutcomes === "string"
    ? (() => { try { const p = JSON.parse(rawOutcomes); return Array.isArray(p) ? p : []; } catch { return []; } })()
    : [];
  const outcomes = Array.isArray(rawOutcomes) ? rawOutcomes : parsedOutcomes;

  const activeLessonData = course.lessons?.find((l) => l.id === activeLesson);
  const lessonTitleByLang = lang === "ar"
    ? (activeLessonData?.titleAr ?? "")
    : (activeLessonData?.titleEn ?? "");
  const activeLessonTitle = activeLessonData ? lessonTitleByLang : "";

  // ✅ OWNER CONTRACT (2026-11-22): NO lesson video for logged-out visitors —
  // login is required BEFORE anything plays (then the subscribe gate applies).
  // The former guest-preview funnel (previewVideo) was removed server-side.
  const canAccessLesson = (lesson: typeof course.lessons[0]) => {
    if (!isAuthenticated) return false;
    if (!course.isPremium) return true;
    if (lesson.isFree) return true;
    return isEnrolled;
  };

  // 🎬 YOUTUBE-HYBRID PLAYBACK: when the lesson's videoUrl is a YouTube link,
  // the API returns kind="youtube" + the 11-char id, and the video streams
  // from the channel's playlist INSIDE the site's player screen — zero bytes
  // from our server. Legacy R2 lessons keep the self-hosted player unchanged.
  const isYouTubeLesson = videoData?.kind === "youtube" && !!videoData?.youtubeId;
  const isVideoReady = activeLesson && !!activeLessonData && canAccessLesson(activeLessonData) && videoData?.videoUrl;

  // Payment method icons
  const methodIcons: Record<string, typeof CreditCard> = {
    visa: CreditCard,
    wallet: Smartphone,
    paypal: Wallet,
    kiosk: Building2,
    cash_collection: Phone,
  };

  const courseJsonLd = {
    "@context": "https://schema.org",
    "@type": "Course",
    "name": title,
    "description": description,
    "provider": {
      // ✅ OWNER BRAND BRIEF (step 4): reference the site-wide #organization
      // node (defined once, exactly as owner-specified, in index.html)
      // instead of defining a new inline EducationalOrganization.
      "@id": "https://ahmedelbaz.qzz.io/#organization"
    },
    "offers": {
      "@type": "Offer",
      "price": price,
      "priceCurrency": "EGP",
      "category": course.isPremium ? "Paid" : "Free"
    }
  };

  const redirectingLabel = lang === "en" ? "Redirecting to payment gateway..." : "جاري التحويل لبوابة الدفع...";
  const verifyingLabel = lang === "en" ? "Verifying payment..." : "جاري التحقق من الدفع...";
  const paymentStatusLabel = paymentStep === "redirecting" ? redirectingLabel : verifyingLabel;

  const completedLabel = lang === "en" ? "Congratulations! You have completed this course" : "مبروك! لقد أكملت هذا الكورس";
  const continueLabel = lang === "en" ? "Continue your learning journey" : "واصل رحلتك التعليمية";
  const courseProgressLabel = isCourseCompleted ? completedLabel : continueLabel;

  const enrollActionLabel = price > 0 ? t("buyNow") : t("enrollForFree");
  const isEnrollBusy = enrollMutation.isPending || paymentStep === "redirecting" || paymentStep === "processing";
  const enrollButtonLabel = isEnrollBusy ? t("loading") : enrollActionLabel;

  const applyPromoLabel = lang === "ar" ? "تطبيق" : "Apply";

  const discountOffLabel = lang === "ar" ? "خصم" : "off";
  const percentageDiscountText = ` (${promoValidation?.discountValue}% ${discountOffLabel})`;
  const fixedDiscountText = ` (${promoValidation?.discountAmount} EGP ${discountOffLabel})`;
  const promoDiscountText = promoValidation?.discountType === "percentage"
    ? percentageDiscountText
    : fixedDiscountText;

  const transferSubmitLabel = lang === "ar" ? "تم التحويل — إرسال الطلب" : "Transfer done — submit request";

  // Poster-slot overlay when no accessible lesson is playing: the login wall
  // stays inline below; this covers the enroll-wall / pick-a-lesson hints.
  const lessonSlotHint = !isEnrolled && course.isPremium ? (
    <>
      <Lock className="mx-auto h-12 w-12 text-[#f59e0b]" />
      <p className="mt-3 text-sm text-[#f0f4f8]">
        {lang === "en" ? "Enroll to unlock all lessons" : "سجل للوصول لجميع الدروس"}
      </p>
    </>
  ) : (
    <>
      <PlayCircle className="mx-auto h-12 w-12 text-[#06b6d4]" />
      <p className="mt-3 text-sm text-[#f0f4f8]">
        {lang === "en" ? "Select a lesson to start" : "اختر درساً للبدء"}
      </p>
    </>
  );

  return (
    <div className="min-h-screen bg-[#0a0e17] pt-[calc(6rem+env(safe-area-inset-top,0px))]">
      <Seo
        title={title}
        description={description || ""}
        type="course"
        image={course.thumbnail || undefined}
        jsonLd={courseJsonLd}
      />
      <div className="mx-auto max-w-7xl px-4 pb-20 lg:px-6">
        {/* Breadcrumb */}
        <button
          onClick={() => navigate("/courses")}
          className="mb-6 flex items-center gap-1 text-sm text-[#94a3b8] transition-colors hover:text-[#06b6d4]"
        >
          <ChevronRight className="h-4 w-4 rtl:rotate-180" />
          {t("courses")}
        </button>

        <div className="grid grid-cols-1 gap-8 lg:grid-cols-3">
          {/* Main Content */}
          {/* min-w-0: a grid item's auto min-size is its content's min-content —
              without it, one unbreakable child (e.g. a nowrap lesson title)
              stretches the whole track and the video gets clipped on phones. */}
          <div className="min-w-0 lg:col-span-2">
            {/* Layout placeholder while the player docks as a mini-window —
                same size as the real player so the page below never jumps. */}
            {isMiniPlayer && (
              <div className="relative mb-8 aspect-video overflow-hidden rounded-xl border border-[#1f2d44] bg-gradient-to-br from-[#0a1628] to-[#1e2d3d]">
                <div className="absolute inset-0 opacity-40">
                  <CourseThumbnailWithFallback thumbnail={course.thumbnail} title={title} />
                </div>
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-center">
                  <PlayCircle className="h-8 w-8 text-[#06b6d4]" />
                  <p className="px-4 text-sm text-[#94a3b8]">
                    {lang === "ar" ? "الفيديو شغال في النافذة العائمة" : "Video is playing in the floating mini-player"}
                  </p>
                </div>
              </div>
            )}

            {/* Video Player Area — the SAME element switches between the
                in-flow player and the fixed mini-player (className only,
                never remounted, playback continues). */}
            <div
              ref={playerShellRef}
              className={isMiniPlayer
                ? "fixed bottom-24 start-4 z-[70] w-[300px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-[#06b6d4]/50 bg-black shadow-[0_8px_40px_rgba(6,182,212,0.35)]"
                : "relative mb-8 overflow-hidden rounded-xl border border-[#1f2d44] bg-black"}
            >

              {/* Payment Processing Overlay */}
              {(paymentStep === "processing" || paymentStep === "redirecting") && (
                <div className="flex aspect-video items-center justify-center bg-gradient-to-br from-[#0f172a] to-[#1e293b]">
                  <div className="text-center">
                    <Loader2 className="mx-auto h-12 w-12 animate-spin text-[#06b6d4]" />
                    <p className="mt-4 text-base font-medium text-[#f0f4f8]">
                      {paymentStatusLabel}
                    </p>
                    <p className="mt-2 text-sm text-[#94a3b8]">
                      {lang === "en" ? "Please wait, do not close this page" : "يرجى الانتظار، لا تغلق هذه الصفحة"}
                    </p>
                  </div>
                </div>
              )}

              {/* Payment Success Overlay */}
              {paymentStep === "success" && (
                <div className="flex aspect-video items-center justify-center bg-gradient-to-br from-[#0f172a] to-[#1e293b]">
                  <div className="text-center">
                    <CheckCircle2 className="mx-auto h-16 w-16 text-[#10b981]" />
                    <p className="mt-4 text-xl font-bold text-[#10b981]">
                      {t("transactionSuccessful")}
                    </p>
                    <p className="mt-2 text-sm text-[#94a3b8]">
                      {lang === "en" ? "Redirecting to course..." : "جاري التحويل للكورس..."}
                    </p>
                  </div>
                </div>
              )}

              {/* Payment Error Overlay */}
              {paymentStep === "error" && !showPayment && (
                <div className="flex aspect-video items-center justify-center bg-gradient-to-br from-[#0f172a] to-[#1e293b]">
                  <div className="text-center">
                    <AlertCircle className="mx-auto h-12 w-12 text-[#ef4444]" />
                    <p className="mt-4 text-base font-medium text-[#f0f4f8]">
                      {t("transactionFailed")}
                    </p>
                    <p className="mt-2 text-sm text-[#94a3b8]">
                      {paymentError || (lang === "en" ? "Please try again" : "يرجى المحاولة مرة أخرى")}
                    </p>
                    <Button
                      className="mt-4 bg-gradient-to-r from-[#06b6d4] to-[#0891b2] text-[#0a0e17]"
                      onClick={() => { setPaymentStep("idle"); setPaymentError(null); }}
                    >
                      {lang === "en" ? "Try Again" : "حاول مرة أخرى"}
                    </Button>
                  </div>
                </div>
              )}

              {/* Normal video area (hidden during payment processing) */}
              {paymentStep !== "processing" && paymentStep !== "redirecting" && paymentStep !== "success" && paymentStep !== "error" && (
                <>
                  {activeLesson && !!activeLessonData && canAccessLesson(activeLessonData) && videoLoading && (
                    <div className="flex aspect-video items-center justify-center bg-gradient-to-br from-[#0f172a] to-[#1e293b]">
                      <div className="text-center">
                        <Loader2 className="mx-auto h-10 w-10 animate-spin text-[#06b6d4]" />
                        <p className="mt-3 text-sm text-[#94a3b8]">
                          {lang === "en" ? "Loading video..." : "جاري تحميل الفيديو..."}
                        </p>
                      </div>
                    </div>
                  )}

                  {isVideoReady && !isYouTubeLesson && (
                    <ProtectedVideoPlayer
                      ref={playerRef}
                      videoUrl={videoData.videoUrl}
                      hlsUrl={videoData.hlsUrl}
                      username={user?.username || "guest"}
                      lessonTitle={activeLessonTitle}
                      lessonId={activeLesson || undefined}
                      courseId={course?.id}
                      isTrackingEnabled={isAuthenticated}
                      lang={lang}
                      onLessonCompleted={() => { void refetchEnrollment(); }}
                      onPlayStateChange={handlePlayStateChange}
                    />
                  )}

                  {isVideoReady && isYouTubeLesson && (
                    <YouTubeLessonPlayer
                      key={videoData.youtubeId!}
                      videoId={videoData.youtubeId!}
                      lessonId={activeLesson || undefined}
                      courseId={course?.id}
                      lessonTitle={activeLessonTitle}
                      lang={lang}
                      isTrackingEnabled={isAuthenticated}
                      onLessonCompleted={() => { void refetchEnrollment(); }}
                    />
                  )}

                  {/* Mini-player controls — visible only while docked. */}
                  {isMiniPlayer && (
                    <div className="absolute end-2 top-2 z-30 flex gap-1.5">
                      <button
                        onClick={expandMiniPlayer}
                        aria-label={lang === "ar" ? "توسيع الفيديو" : "Expand player"}
                        title={lang === "ar" ? "توسيع" : "Expand"}
                        className="rounded-lg bg-black/70 p-1.5 text-white transition-colors hover:bg-[#06b6d4] hover:text-[#04121c]"
                      >
                        <Maximize className="h-3.5 w-3.5" />
                      </button>
                      <button
                        onClick={closeMiniPlayer}
                        aria-label={lang === "ar" ? "إيقاف وإغلاق النافذة العائمة" : "Pause and close mini-player"}
                        title={lang === "ar" ? "إيقاف" : "Pause"}
                        className="rounded-lg bg-black/70 p-1.5 text-white transition-colors hover:bg-[#dc2626]"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}

                  {/* ✅ ROOT-CURE (2026-12-03, dead-end "video not available"):
                      a failed lessonVideo fetch (network / 503 / R2 hiccup) is
                      RETRYABLE — never again folded into the same dead-end
                      message as a lesson that genuinely has no video. */}
                  {activeLesson && !!activeLessonData && canAccessLesson(activeLessonData) && !videoLoading && !!lessonVideoError && (
                    <div className="flex aspect-video items-center justify-center bg-gradient-to-br from-[#0f172a] to-[#1e293b]">
                      <div className="px-6 text-center">
                        <AlertCircle className="mx-auto h-12 w-12 text-[#f59e0b]" />
                        <p className="mt-3 text-sm font-medium text-[#f0f4f8]">
                          {lang === "en"
                            ? "Couldn't load this video — check your connection"
                            : "تعذّر تحميل الفيديو — تأكد من الاتصال"}
                        </p>
                        <Button
                          className="mt-4 bg-gradient-to-r from-[#06b6d4] to-[#0891b2] text-[#0a0e17]"
                          onClick={() => { void refetchLessonVideo(); }}
                          data-testid="lesson-video-retry"
                        >
                          {lang === "en" ? "Try Again" : "حاول مرة أخرى"}
                        </Button>
                      </div>
                    </div>
                  )}

                  {activeLesson && !!activeLessonData && canAccessLesson(activeLessonData) && !videoLoading && !lessonVideoError && !videoData?.videoUrl && (
                    <div className="flex aspect-video items-center justify-center bg-gradient-to-br from-[#0f172a] to-[#1e293b]">
                      <div className="text-center">
                        <PlayCircle className="mx-auto h-12 w-12 text-[#06b6d4]" />
                        <p className="mt-3 text-sm text-[#94a3b8]">
                          {lang === "en" ? "No video available for this lesson" : "لا يوجد فيديو متاح لهذا الدرس"}
                        </p>
                      </div>
                    </div>
                  )}

                  {!(activeLesson && !!activeLessonData && canAccessLesson(activeLessonData)) && (
                    <div className="relative">
                      <CourseThumbnailWithFallback thumbnail={course.thumbnail} title={title} />
                      <div className="absolute inset-0 flex items-center justify-center bg-gradient-to-t from-[#0a0e17]/90 via-[#0a0e17]/40 to-transparent">
                        <div className="text-center">
                          {/* ✅ OWNER CONTRACT (2026-11-22): a guest who clicks ANY
                              lesson hits the LOGIN wall first — no preview, no
                              playback without an account.
                              ✅ OWNER CONTRACT (2026-12-03): after login there is
                              NO subscribe-to-channel gate — the video plays. */}
                          {!isAuthenticated && activeLesson ? (
                            <>
                              <Lock className="mx-auto h-12 w-12 text-[#f59e0b]" />
                              <p className="mt-3 text-sm font-medium text-[#f0f4f8]">
                                {lang === "en"
                                  ? "Sign in to watch the lessons — the full course library is for registered users"
                                  : "سجّل الدخول لمشاهدة الدروس — مكتبة الكورسات كاملة لأعضاء المنصة"}
                              </p>
                              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                                <Link
                                  to="/login"
                                  className="inline-flex items-center gap-2 rounded-lg bg-[#06b6d4] px-5 py-2.5 text-sm font-semibold text-[#04121c] transition-colors hover:bg-[#0891b2]"
                                  data-testid="lesson-login-wall"
                                >
                                  {lang === "en" ? "Sign In" : "تسجيل الدخول"}
                                </Link>
                                <Link
                                  to="/register"
                                  className="inline-flex items-center gap-2 rounded-lg border border-[#1f2d44] px-5 py-2.5 text-sm font-semibold text-[#94a3b8] transition-colors hover:border-[#06b6d4] hover:text-[#06b6d4]"
                                >
                                  {lang === "en" ? "Create Account" : "إنشاء حساب"}
                                </Link>
                              </div>
                            </>
                          ) : (
                            lessonSlotHint
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Lesson Notes — the personal engineering notebook. A note is
                stamped with the exact video second it was written at. */}
            {isAuthenticated && activeLesson && !!activeLessonData && canAccessLesson(activeLessonData) && (
              <LessonNotesPanel
                lessonId={activeLesson}
                courseId={course.id}
                playerRef={playerRef}
                lang={lang}
                onSeek={() => {
                  if (isMiniPlayer) expandMiniPlayer();
                }}
              />
            )}

            {/* Course Info */}
            <div className="mb-8">
              <div className="flex flex-wrap items-center gap-3">
                <span className="rounded bg-[rgba(6,182,212,0.15)] px-2 py-0.5 text-xs font-medium text-[#06b6d4]">
                  {/* ✅ i18n FIX (pre-launch audit): badge was English-only
                  (nameEn) even in Arabic UI. */}
                  {lang === "ar" ? (course.category?.nameAr || "هندسة") : (course.category?.nameEn || "Engineering")}
                </span>
                <span
                  className={`rounded px-2 py-0.5 text-xs font-medium ${
                    course.isPremium
                      ? "bg-[#06b6d4] text-[#0a0e17]"
                      : "border border-[#f59e0b] text-[#f59e0b]"
                  }`}
                >
                  {course.isPremium ? t("premium") : t("free")}
                </span>
              </div>
              {/* ✅ OWNER BRAND BRIEF (step 3): the course H1 carries the FULL
                  unified name (… مع أحمد إيتاب — م. أحمد الباز) — byte-identical
                  to the raw-HTML prerender block H1. */}
              <h1 className="mt-3 text-2xl font-bold text-[#f0f4f8] lg:text-3xl">
                {lang === "ar" ? `${title} مع أحمد إيتاب — م. أحمد الباز` : `${title} with Ahmed Etap — Eng. Ahmed Elbaz`}
              </h1>
              {/* ✅ OWNER BRAND BRIEF (step 5): the trainer line on the course
                  page — «المدرّب: أحمد إيتاب — م. أحمد الباز». */}
              <p className="mt-2 text-sm font-semibold text-[#06b6d4]">
                {lang === "ar" ? "المدرّب: أحمد إيتاب — م. أحمد الباز" : "Instructor: Ahmed Etap — Eng. Ahmed Elbaz"}
              </p>
              <p className="mt-4 leading-relaxed text-[#94a3b8]">{description}</p>
            </div>

            {/* What you'll learn */}
            {Array.isArray(outcomes) && outcomes.length > 0 && (
              <div className="mb-8 rounded-xl border border-[#1f2d44] bg-[#111827] p-6">
                <h2 className="text-lg font-semibold text-[#f0f4f8]">{t("whatYouWillLearn")}</h2>
                <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {outcomes.map((outcome: string) => (
                    <div key={outcome} className="flex items-start gap-2">
                      <CheckCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#10b981]" />
                      <span className="text-sm text-[#94a3b8]">{outcome}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Quiz */}
            {activeLesson && !!activeLessonData && canAccessLesson(activeLessonData) && (
              <div className="mb-8 rounded-xl border border-[#1f2d44] bg-[#111827] p-6">
                <div className="flex items-center justify-between">
                  <h2 className="text-lg font-semibold text-[#f0f4f8]">
                    {lang === "en" ? "Lesson Quiz" : "اختبار الدرس"}
                  </h2>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setShowQuiz(!showQuiz)}
                    className="border-[#1f2d44] text-[#06b6d4] hover:bg-[rgba(6,182,212,0.05)]"
                  >
                    {showQuiz ? t("cancel") : t("takeQuiz")}
                  </Button>
                </div>
                {showQuiz && (
                  <div className="mt-4">
                    <Suspense fallback={<div className="flex h-32 items-center justify-center"><div className="h-8 w-8 animate-spin rounded-full border-4 border-[#1f2d44] border-t-[#06b6d4]" /></div>}>
                      <QuizComponent lessonId={activeLesson} />
                    </Suspense>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Sidebar */}
          <div className="min-w-0 space-y-6">
            {/* Enrollment Card */}
            <div className="sticky top-24 min-w-0 rounded-xl border border-[#1f2d44] bg-[#111827] p-6">
              {isEnrolled ? (
                <>
                  <div className="flex items-center gap-2 text-[#10b981]">
                    <CheckCircle className="h-5 w-5" />
                    <span className="font-semibold">{t("youAreEnrolled")}</span>
                  </div>
                  <p className="mt-2 text-sm text-[#94a3b8]">
                    {courseProgressLabel}
                  </p>
                  {isCourseCompleted && Boolean(course?.id) && (
                    <Button
                      className="glow-btn mt-4 w-full bg-gradient-to-r from-[#f59e0b] to-[#d97706] font-semibold text-[#0a0e17]"
                      onClick={() => generateCertMutation.mutate({ courseId: course.id })}
                      disabled={generateCertMutation.isPending}
                    >
                      {generateCertMutation.isPending ? (
                        <span className="flex items-center gap-2">
                          <Loader2 className="h-4 w-4 animate-spin" />
                          {lang === "en" ? "Generating..." : "جاري الإنشاء..."}
                        </span>
                      ) : (
                        <span className="flex items-center gap-2">
                          <Award className="h-4 w-4" />
                          {lang === "en" ? "Get Your Certificate" : "احصل على شهادتك"}
                        </span>
                      )}
                    </Button>
                  )}
                </>
              ) : (
                <>
                  <div className="flex items-baseline gap-2">
                    {(() => {
                      if (price === 0) {
                        return <span className="text-2xl font-bold text-[#10b981]">{t("free")}</span>;
                      }
                      if (promoValidation?.valid) {
                        return (
                          <>
                            {/* Show original price with strikethrough */}
                            <span className="text-lg text-[#64748b] line-through">
                              {formatNumber(price)} {lang === "ar" ? "ج.م" : "EGP"}
                            </span>
                            {/* Show discount amount */}
                            <span className="rounded bg-[rgba(16,185,129,0.15)] px-1.5 py-0.5 text-xs font-semibold text-[#10b981]">
                              -{promoValidation.discountAmount} {lang === "ar" ? "ج.م" : "EGP"}
                            </span>
                            {/* Show final discounted price */}
                            <span className="text-3xl font-bold text-[#10b981]">
                              {promoValidation.finalAmount} {lang === "ar" ? "ج.م" : "EGP"}
                            </span>
                          </>
                        );
                      }
                      return (
                        <>
                          <span className="text-3xl font-bold text-[#f0f4f8]">
                            {formatNumber(price)} {lang === "ar" ? "ج.م" : "EGP"}
                          </span>
                          {course.originalPrice && Number.parseFloat(course.originalPrice) > 0 && (
                            <span className="text-lg text-[#64748b] line-through">
                              {formatNumber(Number.parseFloat(course.originalPrice))} {lang === "ar" ? "ج.م" : "EGP"}
                            </span>
                          )}
                        </>
                      );
                    })()}
                  </div>
                  <Button
                    className="glow-btn mt-4 w-full bg-gradient-to-r from-[#06b6d4] to-[#0891b2] font-semibold text-[#0a0e17]"
                    onClick={handleEnroll}
                    disabled={enrollMutation.isPending || paymentStep === "redirecting" || paymentStep === "processing"}
                  >
                    {enrollButtonLabel}
                  </Button>
                </>
              )}

              <div className="mt-6 space-y-3">
                <h3 className="text-sm font-semibold text-[#f0f4f8]">{t("thisCourseIncludes")}</h3>
                {[
                  { icon: <InfinityIcon className="h-4 w-4" />, text: t("lifetimeAccess") },
                  { icon: <Smartphone className="h-4 w-4" />, text: t("mobileAccess") },
                  { icon: <Award className="h-4 w-4" />, text: t("certificateCompletion") },
                  { icon: <Shield className="h-4 w-4" />, text: t("drmProtected") },
                ].map((item) => (
                  <div key={item.text} className="flex items-center gap-2 text-sm text-[#94a3b8]">
                    <span className="text-[#06b6d4]">{item.icon}</span>
                    {item.text}
                  </div>
                ))}
              </div>

              <div className="mt-6 flex flex-wrap gap-4 border-t border-[#1f2d44] pt-4">
                <div className="flex items-center gap-1">
                  <Star className="h-4 w-4 fill-[#f59e0b] text-[#f59e0b]" />
                  <span className="text-sm text-[#f0f4f8]">{course.rating}</span>
                </div>
                <div className="flex items-center gap-1">
                  <Users className="h-4 w-4 text-[#64748b]"/>
                  <span className="text-sm text-[#94a3b8]">{course.studentCount}</span>
                </div>
                <div className="flex items-center gap-1">
                  <Clock className="h-4 w-4 text-[#64748b]" />
                  <span className="text-sm text-[#94a3b8]">
                    {course.durationHours}{t("hours")}
                  </span>
                </div>
              </div>
            </div>

            {/* Lesson List — overflow-hidden + min-w-0 keep the verbatim
                (long!) YouTube titles from stretching the grid on phones;
                the row's truncate does the visual clipping. */}
            <div className="min-w-0 overflow-hidden rounded-xl border border-[#1f2d44] bg-[#111827] p-6">
              <h2 className="mb-4 text-lg font-semibold text-[#f0f4f8]">{t("courseContent")}</h2>
              <div className="min-w-0 space-y-1">
                {course.lessons?.map((lesson, i) => {
                  const canAccess = canAccessLesson(lesson);
                  // ✅ OWNER CONTRACT (2026-11-22): guests CAN select a lesson —
                  // the video slot then shows the LOGIN wall (never a player,
                  // never the subscribe gate). Dimmed/disabled rows are only
                  // for signed-in users without enrollment.
                  const selectable = canAccess || !isAuthenticated;
                  const isActive = activeLesson === lesson.id;
                  const lessonStateClass = canAccess || selectable
                    ? "hover:bg-[#1a2233]"
                    : "opacity-50 cursor-not-allowed";
                  const lessonRowClass = isActive
                    ? "bg-[rgba(6,182,212,0.1)] border border-[rgba(6,182,212,0.2)]"
                    : lessonStateClass;
                  return (
                    <button
                      key={lesson.id}
                      onClick={() => {
                        if (selectable) {
                          setActiveLesson(lesson.id);
                          setShowQuiz(false);
                          // ✅ UX (owner request 2026-12-03): tapping a lesson
                          // name must land the viewer ON the video — expand a
                          // docked mini-player and scroll the player into
                          // view (phones: the list sits below the screen).
                          scrollPlayerIntoView();
                        }
                      }}
                      // ✅ a11y: only rows that genuinely can't be opened are
                      // announced disabled (signed-in + locked). Guest rows are
                      // actionable — they open the login wall.
                      aria-disabled={!selectable}
                      // content-visibility render-skip past the 12th lesson:
                      // long curricula stop painting offscreen rows until
                      // scrolled near (first screenful always paints fully).
                      className={`flex w-full min-w-0 items-center gap-3 rounded-lg px-3 py-2.5 text-start transition-colors ${lessonRowClass} ${selectable ? "cursor-pointer" : "cursor-not-allowed"}${i >= 12 ? " cv-auto-row" : ""}`}
                    >
                      {canAccess ? (
                        <PlayCircle className={`h-4 w-4 shrink-0 ${isActive ? "text-[#06b6d4]" : "text-[#94a3b8]"}`} />
                      ) : (
                        <Lock className="h-4 w-4 shrink-0 text-[#64748b]" />
                      )}
                      <div className="flex-1 min-w-0">
                        <p className="truncate text-sm text-[#f0f4f8]">
                          {i + 1}. {lang === "ar" ? lesson.titleAr : lesson.titleEn}
                        </p>
                      </div>
                      {lesson.isFree && course.isPremium && (
                        <span className="shrink-0 rounded bg-[rgba(245,158,11,0.15)] px-1.5 py-0.5 text-[10px] font-semibold text-[#f59e0b]">
                          {lang === "ar" ? "معاينة" : "Preview"}
                        </span>
                      )}
                      <span className="shrink-0 text-xs text-[#64748b]">
                        {/* 0 = unknown duration (playlist-synced lessons) — hidden like null */}
                        {lesson.durationMinutes ? `${lesson.durationMinutes}m` : ""}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ✅ Student reviews — competitor-standard social proof (Udemy/Coursera
          pattern). The backend review system existed with no UI until now. */}
      {!isLoading && course && (
        <CourseReviews courseId={course.id} averageRating={Number(course.rating) || 0} />
      )}

      {/* ✅ Payment Modal with Phone Number */}
      {showPayment && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm" // NOSONAR — S6819: modal dialog role for accessible payment popup
          // NOSONAR — S6847: backdrop click dismisses the modal when the
          // user clicks outside the dialog content (e.target === currentTarget
          // filter). Keyboard Escape is handled below. Converting to a native
          // <dialog> element would change focus-trap behavior; left as-is.
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              if (paymentStep === "error") setPaymentStep("idle");
              setPromoCode("");
              setPromoValidation(null);
              setShowPayment(false);
            }
          }}
          // Allow keyboard users to dismiss the modal with Escape
          // (SonarCloud S1082 — backdrop div has click but no key handler).
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              if (paymentStep === "error") setPaymentStep("idle");
              setPromoCode("");
              setPromoValidation(null);
              setShowPayment(false);
            }
          }}
          role="dialog" // NOSONAR — S6819: modal dialog role for accessible payment popup
          aria-modal="true"
          aria-label="Payment dialog"
          tabIndex={-1}
        >
          <div className="mx-4 w-full max-w-md rounded-xl border border-[#1f2d44] bg-[#111827] p-6 relative">
            {/* Close button */}
            <button
              onClick={() => {
                setPaymentStep("idle");
                setPaymentError(null);
                setPromoCode("");
                setPromoValidation(null);
                setShowPayment(false);
              }}
              className="absolute right-4 top-4 text-[#94a3b8] hover:text-[#f0f4f8] transition-colors"
            >
              <X className="h-5 w-5" />
            </button>

            <h2 className="text-lg font-semibold text-[#f0f4f8]">{t("paymentMethods")}</h2>
            <p className="mt-1 text-sm text-[#94a3b8]">
              {formatNumber(price)} {lang === "ar" ? "ج.م" : "EGP"} — {title}
            </p>

            {/* ✅ Phone Number Input (required by Paymob) */}
            <div className="mt-4">
              <label htmlFor="phone-input" className="mb-1.5 flex items-center gap-2 text-sm font-medium text-[#f0f4f8]">
                <Phone className="h-4 w-4 text-[#06b6d4]" />
                {lang === "en" ? "Phone Number" : "رقم الموبايل"}
                <span className="text-[#ef4444]">*</span>
              </label>
              <input
                id="phone-input"
                type="tel"
                dir="ltr"
                placeholder="01012345678"
                value={phoneNumber}
                onChange={(e) => {
                  // Only allow digits
                  const val = e.target.value.replaceAll(/\D/g, "");
                  setPhoneNumber(val);
                  setPaymentError(null);
                }}
                maxLength={15}
                className="w-full rounded-lg border border-[#1f2d44] bg-[#0a0e17] px-4 py-2.5 text-sm text-[#f0f4f8] placeholder-[#64748b] focus:border-[#06b6d4] focus:outline-none focus:ring-1 focus:ring-[#06b6d4]"
              />
              {lang === "ar" ? (
                <p className="mt-1 text-xs text-[#64748b]">مطلوب لبوابة الدفع Paymob (أدخل 11 رقم)</p>
              ) : (
                <p className="mt-1 text-xs text-[#64748b]">Required by Paymob gateway (enter 11 digits)</p>
              )}
            </div>

            {/* Promo Code Section */}
            <div className="mt-4 rounded-lg border border-[#1f2d44] bg-[#0a0e17] p-4">
              <label htmlFor="promo-input" className="mb-1.5 flex items-center gap-2 text-sm font-medium text-[#f0f4f8]">
                <Zap className="h-4 w-4 text-[#f59e0b]" />
                {lang === "ar" ? "كود الخصم" : "Promo Code"}
              </label>
              <div className="flex gap-2">
                <input
                  id="promo-input"
                  type="text"
                  dir="ltr"
                  placeholder={lang === "ar" ? "مثال: ELBAZ20" : "e.g. ELBAZ20"}
                  value={promoCode}
                  onChange={(e) => {
                    setPromoCode(e.target.value.toUpperCase());
                    setPromoValidation(null);
                  }}
                  maxLength={20}
                  className="flex-1 rounded-lg border border-[#1f2d44] bg-[#111827] px-4 py-2.5 text-sm text-[#f0f4f8] placeholder-[#64748b] focus:border-[#f59e0b] focus:outline-none focus:ring-1 focus:ring-[#f59e0b]"
                />
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    validatePromo().catch(() => {});
                  }}
                  disabled={!promoCode.trim() || isApplyingPromo}
                  className="border-[#f59e0b] text-[#f59e0b] hover:bg-[rgba(245,158,11,0.1)] shrink-0"
                >
                  {isApplyingPromo ? "..." : applyPromoLabel}
                </Button>
              </div>

              {/* Promo result */}
              {promoValidation && (
                <div className={`mt-3 rounded-lg px-3 py-2 ${
                  promoValidation.valid
                    ? "border border-[rgba(16,185,129,0.3)] bg-[rgba(16,185,129,0.1)]"
                    : "border border-[rgba(239,68,68,0.3)] bg-[rgba(239,68,68,0.1)]"
                }`}>
                  {promoValidation.valid ? (
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <CheckCircle2 className="h-4 w-4 text-[#10b981]" />
                        <span className="text-xs text-[#10b981]">
                          {lang === "ar" ? "تم تطبيق الكود!" : "Code applied!"}
                          {promoDiscountText}
                        </span>
                      </div>
                      <span className="text-sm font-bold text-[#10b981]">
                        {lang === "ar" ? "السعر النهائي" : "Final"}: {promoValidation.finalAmount} {lang === "ar" ? "ج.م" : "EGP"}
                      </span>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <AlertCircle className="h-4 w-4 text-[#ef4444]" />
                      <span className="text-xs text-[#ef4444]">{promoValidation.error}</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Error message */}
            {paymentError && (
              <div className="mt-3 flex items-center gap-2 rounded-lg border border-[rgba(239,68,68,0.3)] bg-[rgba(239,68,68,0.1)] px-3 py-2">
                <AlertCircle className="h-4 w-4 shrink-0 text-[#ef4444]" />
                <span className="text-xs text-[#ef4444]">{paymentError}</span>
              </div>
            )}

            {/* ✅ Pending approval state (manual payment submitted) */}
            {paymentStep === "pending_approval" ? (
              <div className="mt-6 text-center">
                <Hourglass className="mx-auto h-14 w-14 text-[#f59e0b]" />
                <p className="mt-4 text-base font-semibold text-[#f0f4f8]">
                  {lang === "ar" ? "تم استلام طلب الدفع" : "Payment request received"}
                </p>
                <p className="mt-2 text-sm text-[#94a3b8]">
                  {lang === "ar"
                    ? "طلبك قيد المراجعة حالياً. هيتم تفعيل الكورس تلقائياً بعد تأكيد التحويل من إدارة المنصة."
                    : "Your request is under review. The course will be activated automatically once the admin confirms your transfer."}
                </p>
                {manualTransactionId && (
                  <p className="mt-3 text-xs text-[#64748b]" dir="ltr">{manualTransactionId}</p>
                )}
                <Button
                  variant="ghost"
                  className="mt-5 w-full text-[#94a3b8] hover:text-[#f0f4f8]"
                  onClick={() => {
                    setPaymentStep("idle");
                    setShowPayment(false);
                  }}
                >
                  {lang === "ar" ? "تمام، شكراً" : "Done, thanks"}
                </Button>
              </div>
            ) : (
            <>
            {/* ✅ Payment type tabs: electronic gateway vs manual transfer */}
            <div className="mt-5 grid grid-cols-2 gap-2 rounded-lg border border-[#1f2d44] bg-[#0a0e17] p-1">
              <button
                onClick={() => { setPaymentTab("electronic"); setPaymentError(null); }}
                className={`flex items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors ${
                  paymentTab === "electronic"
                    ? "bg-[rgba(6,182,212,0.15)] text-[#06b6d4]"
                    : "text-[#94a3b8] hover:text-[#f0f4f8]"
                }`}
              >
                <CreditCard className="h-4 w-4" />
                {lang === "ar" ? "دفع إلكتروني" : "Electronic"}
              </button>
              <button
                onClick={() => { setPaymentTab("manual"); setPaymentError(null); }}
                className={`flex items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors ${
                  paymentTab === "manual"
                    ? "bg-[rgba(245,158,11,0.15)] text-[#f59e0b]"
                    : "text-[#94a3b8] hover:text-[#f0f4f8]"
                }`}
              >
                <Landmark className="h-4 w-4" />
                {lang === "ar" ? "تحويل يدوي" : "Manual Transfer"}
              </button>
            </div>

            {/* ✅ ELECTRONIC TAB — Paymob gateway methods */}
            {paymentTab === "electronic" && (
              <div className="mt-4">
                {!paymobConfigured && (
                  <div className="mb-3 flex items-start gap-2 rounded-lg border border-[rgba(245,158,11,0.3)] bg-[rgba(245,158,11,0.08)] px-3 py-2.5">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#f59e0b]" />
                    <span className="text-xs text-[#f59e0b]">
                      {lang === "ar"
                        ? "الدفع الإلكتروني غير مفعّل حالياً. استخدم تبويب «تحويل يدوي» (فودافون كاش / انستاباي / بنك) لإتمام الشراء."
                        : "Electronic payment is currently disabled. Use the \"Manual Transfer\" tab (Vodafone Cash / InstaPay / bank) to complete your purchase."}
                    </span>
                  </div>
                )}
                <div className="space-y-3">
                  {[
                    { key: "visa" as const, available: paymobStatus?.methods?.card === true, label: lang === "en" ? "Card Payment" : "بطاقة ائتمان", desc: lang === "en" ? "Visa / Mastercard" : "فيزا / ماستركارد" },
                    { key: "wallet" as const, available: paymobStatus?.methods?.wallet === true, label: lang === "en" ? "Mobile Wallet" : "محفظة موبايل", desc: lang === "en" ? "Vodafone / Orange / Etisalat" : "فودافون / أورانج / اتصالات" },
                  ].filter((method) => method.available).map((method) => {
                    const Icon = methodIcons[method.key] || CreditCard;
                    const electronicDisabled = !paymobConfigured || enrollMutation.isPending || paymentStep === "redirecting" || paymentStep === "processing";
                    return (
                      <button
                        key={method.key}
                        onClick={() => handlePayment(method.key)}
                        disabled={electronicDisabled}
                        className="flex w-full items-center gap-3 rounded-lg border border-[#1f2d44] p-4 text-start transition-colors hover:border-[#06b6d4] hover:bg-[rgba(6,182,212,0.05)] disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <div className="flex h-8 w-8 items-center justify-center rounded bg-[#1a2233]">
                          <Icon className="h-4 w-4 text-[#06b6d4]" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <span className="text-sm font-medium text-[#f0f4f8]">{method.label}</span>
                          <p className="text-xs text-[#64748b]">{method.desc}</p>
                        </div>
                        <Zap className="h-4 w-4 text-[#64748b]" />
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* ✅ MANUAL TAB — offline transfer + admin approval */}
            {paymentTab === "manual" && (
              <div className="mt-4">
                {!manualDetails?.enabled ? (
                  <div className="flex items-start gap-2 rounded-lg border border-[rgba(245,158,11,0.3)] bg-[rgba(245,158,11,0.08)] px-3 py-2.5">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#f59e0b]" />
                    <span className="text-xs text-[#f59e0b]">
                      {lang === "ar"
                        ? "الدفع اليدوي غير مفعّل حالياً. تواصل مع الدعم لإتمام الشراء."
                        : "Manual payment is not enabled yet. Contact support to complete your purchase."}
                    </span>
                  </div>
                ) : (
                  <>
                    <p className="mb-3 text-xs text-[#94a3b8]">
                      {lang === "ar"
                        ? "حوّل المبلغ على أي من الوسائل التالية، ثم اضغط «تم التحويل — إرسال الطلب» وهيتم المراجعة والتفعيل."
                        : "Transfer the amount using any of the channels below, then press \"Transfer done — submit request\". The admin will review and activate."}
                    </p>
                    <div className="space-y-2">
                      {manualChannels.map((channel) => {
                        const selected = manualMethod === channel.key;
                        return (
                          <div
                            key={channel.key}
                            className={`flex items-center gap-3 rounded-lg border p-3 transition-colors ${
                              selected
                                ? "border-[rgba(245,158,11,0.5)] bg-[rgba(245,158,11,0.08)]"
                                : "border-[#1f2d44] hover:border-[#f59e0b]/40"
                            }`}
                          >
                            <button
                              onClick={() => { setManualMethod(channel.key); setPaymentError(null); }}
                              className="flex flex-1 items-center gap-3 text-start"
                            >
                              <div className="flex h-8 w-8 items-center justify-center rounded bg-[#1a2233]">
                                {channel.icon}
                              </div>
                              <div className="min-w-0 flex-1">
                                <span className="text-sm font-medium text-[#f0f4f8]">{channel.label}</span>
                                <p className="truncate text-xs text-[#94a3b8]" dir="ltr">{channel.value}</p>
                              </div>
                            </button>
                            <button
                              onClick={() => copyChannelValue(channel.key, channel.value)}
                              className="flex h-8 w-8 shrink-0 items-center justify-center rounded border border-[#1f2d44] text-[#94a3b8] transition-colors hover:border-[#06b6d4] hover:text-[#06b6d4]"
                              aria-label={lang === "ar" ? "نسخ" : "Copy"}
                            >
                              {copiedChannel === channel.key ? <CheckCircle2 className="h-4 w-4 text-[#10b981]" /> : <Copy className="h-4 w-4" />}
                            </button>
                          </div>
                        );
                      })}
                    </div>

                    {/* Optional transfer reference */}
                    <div className="mt-3">
                      <label htmlFor="transfer-reference" className="mb-1.5 block text-sm font-medium text-[#f0f4f8]">
                        {lang === "ar" ? "رقم عملية التحويل (اختياري)" : "Transfer reference (optional)"}
                      </label>
                      <input
                        id="transfer-reference"
                        type="text"
                        dir="ltr"
                        placeholder={lang === "ar" ? "مثال: 93041255" : "e.g. 93041255"}
                        value={transferReference}
                        onChange={(e) => { setTransferReference(e.target.value); setPaymentError(null); }}
                        maxLength={60}
                        className="w-full rounded-lg border border-[#1f2d44] bg-[#0a0e17] px-4 py-2.5 text-sm text-[#f0f4f8] placeholder-[#64748b] focus:border-[#f59e0b] focus:outline-none focus:ring-1 focus:ring-[#f59e0b]"
                      />
                    </div>

                    {manualDetails.notesAr && (
                      <p className="mt-3 text-xs text-[#64748b]">
                        {lang === "ar" ? manualDetails.notesAr : (manualDetails.notesEn || manualDetails.notesAr)}
                      </p>
                    )}

                    <Button
                      className="mt-4 w-full bg-gradient-to-r from-[#f59e0b] to-[#d97706] font-semibold text-[#0a0e17] hover:from-[#fbbf24] hover:to-[#f59e0b]"
                      onClick={handleManualPayment}
                      disabled={manualPaymentMutation.isPending || availableManualChannels.length === 0}
                    >
                      {manualPaymentMutation.isPending ? t("loading") : transferSubmitLabel}
                    </Button>
                  </>
                )}
              </div>
            )}
            </>
            )}

            <Button
              variant="ghost"
              className="mt-4 w-full text-[#94a3b8] hover:text-[#f0f4f8]"
              onClick={() => {
                setPaymentStep("idle");
                setPaymentError(null);
                setPromoCode("");
                setPromoValidation(null);
                setShowPayment(false);
              }}
            >
              {t("cancel")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
