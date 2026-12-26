import {
  Download,
  File,
  FileArchive,
  FileBox,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  HardDriveDownload,
  Loader2,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { type ChangeEvent, type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import Seo from "@/components/SEO";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/hooks/useAuth";
import { useTranslation } from "@/hooks/useTranslation";
import { trpc } from "@/providers/trpc";

/* ── Types ── */

interface ReferenceFile {
  id: number;
  title: string;
  description: string | null;
  fileName: string;
  fileKey: string;
  fileUrl: string;
  fileType: string;
  fileSize: number;
  category: string | null;
  uploadedById: number | null;
  isPublic: boolean;
  isPublished: boolean;
  downloadCount: number;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

/* ── Helpers ── */

function formatFileSize(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / k ** i).toFixed(1)} ${sizes[i]}`;
}

function getFileIcon(fileType: string): ReactNode {
  if (fileType.startsWith("image/")) return <FileImage className="h-6 w-6 text-cyan-400" />;
  if (fileType.includes("pdf")) return <FileText className="h-6 w-6 text-red-400" />;
  if (fileType.includes("excel") || fileType.includes("spreadsheet") || fileType.includes("csv")) return <FileSpreadsheet className="h-6 w-6 text-emerald-500" />;
  if (fileType.includes("word") || fileType.includes("document")) return <FileText className="h-6 w-6 text-sky-500" />;
  if (fileType.includes("powerpoint") || fileType.includes("presentation")) return <FileText className="h-6 w-6 text-orange-500" />;
  if (fileType.includes("zip") || fileType.includes("rar") || fileType.includes("7z") || fileType.includes("tar") || fileType.includes("gzip")) return <FileArchive className="h-6 w-6 text-amber-500" />;
  if (fileType.includes("json") || fileType.includes("xml") || fileType.includes("javascript") || fileType.includes("text/")) return <FileCode className="h-6 w-6 text-violet-500" />;
  return <File className="h-6 w-6 text-text-muted" />;
}

function getFileExtension(fileName: string): string {
  const parts = fileName.split(".");
  return parts.length > 1 ? parts.pop()!.toUpperCase() : "FILE";
}

/* ── File Card — extracted to keep References() below cognitive-complexity cap (S3776) ── */

interface FileCardProps {
  readonly item: ReferenceFile;
  readonly lang: "ar" | "en";
  readonly isAdmin: boolean;
  readonly isDownloading: boolean;
  readonly onDownload: (id: number, fileName: string) => void;
  readonly onDelete: (id: number, title: string) => void;
  /* ✅ PERF: content-visibility class applied ON the card root (same pattern as
     Articles.tsx ArticleCard) — a wrapper div would break the grid's
     equal-height stretch (the card relies on align-items:stretch for its
     flex column + mt-auto footer). */
  readonly cvClass?: string;
}

function FileCard({ item, lang, isAdmin, isDownloading, onDownload, onDelete, cvClass }: FileCardProps) {
  const cvSuffix = cvClass ? ` ${cvClass}` : "";
  return (
    <div className={`group relative flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-background p-5 transition-all hover:border-accent-secondary/40 hover:bg-primary hover:shadow-lg hover:shadow-accent-secondary/5${cvSuffix}`}>
      {/* File icon + extension badge */}
      <div className="mb-3 flex items-start justify-between">
        <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-primary">
          {getFileIcon(item.fileType)}
        </div>
        <span className="rounded-md bg-primary px-2 py-1 text-[10px] font-bold text-text-muted">
          {getFileExtension(item.fileName)}
        </span>
      </div>

      {/* Title + description */}
      <h3 className="mb-1 line-clamp-2 text-sm font-semibold text-foreground" title={item.title}>
        {item.title}
      </h3>
      {item.description && (
        <p className="mb-3 line-clamp-2 text-xs text-text-muted" title={item.description}>
          {item.description}
        </p>
      )}

      {/* File meta */}
        <div className="mt-auto min-w-0 space-y-2">
        <div className="flex min-w-0 items-center justify-between text-[11px] text-text-muted">
          <span className="min-w-0 truncate" title={item.fileName}>{item.fileName}</span>
        </div>
        <div className="flex items-center justify-between text-[11px] text-text-muted">
          <span>{formatFileSize(item.fileSize)}</span>
          <span className="flex items-center gap-1">
            <HardDriveDownload className="h-3 w-3" />
            {item.downloadCount}
          </span>
        </div>

        {/* Actions */}
        <div className="flex gap-2 pt-2">
          <Button
            onClick={() => onDownload(item.id, item.fileName)}
            disabled={isDownloading}
            className="flex-1 bg-gradient-to-r from-cyan-700 to-blue-600 hover:shadow-md hover:shadow-cyan-500/20"
            size="sm"
          >
            {isDownloading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            <span className="ml-1.5">{lang === "ar" ? "تنزيل" : "Download"}</span>
          </Button>

          {isAdmin && (
            <Button
              onClick={() => onDelete(item.id, item.title)}
              variant="outline"
              size="sm"
              className="border-red-500/30 text-red-400 hover:bg-red-500/10 hover:text-red-300"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>

      {/* Category badge */}
      {item.category && item.category !== "general" && (
        <span className="absolute top-3 end-3 rounded-full bg-accent-secondary/10 px-2 py-0.5 text-[10px] font-medium text-accent-secondary">
          {item.category}
        </span>
      )}
    </div>
  );
}

/* ── Empty / Loading states — uses explicit if/return instead of nested ternary (S3358) ── */

function ReferencesLoading({ lang }: { readonly lang: "ar" | "en" }) {
  return (
    <div className="flex items-center justify-center py-20">
      <Loader2 className="h-8 w-8 animate-spin text-accent-secondary" />
      <span className="ml-3 text-text-muted">{lang === "ar" ? "جارٍ التحميل..." : "Loading..."}</span>
    </div>
  );
}

function ReferencesEmpty({ lang, hasFilter }: { readonly lang: "ar" | "en"; readonly hasFilter: boolean }) {
  // Lookup tables instead of nested ternaries (S3358).
  const headings: Record<"filtered" | "empty", Record<"ar" | "en", string>> = {
    filtered: { ar: "لا توجد نتائج", en: "No results found" },
    empty: { ar: "لا توجد ملفات بعد", en: "No files yet" },
  };
  const subtexts: Record<"filtered" | "empty", Record<"ar" | "en", string>> = {
    filtered: { ar: "جرب تغيير البحث أو الفئة", en: "Try changing your search or category" },
    empty: { ar: "سيتم إضافة الملفات قريباً", en: "Files will be added soon" },
  };
  const bucket = hasFilter ? "filtered" : "empty";
  return (
    <div className="flex flex-col items-center justify-center py-20 text-center">
      <FileBox className="h-16 w-16 text-border mb-4" />
      <h3 className="text-lg font-medium text-text-muted mb-1">{headings[bucket][lang]}</h3>
      <p className="text-sm text-text-muted">{subtexts[bucket][lang]}</p>
    </div>
  );
}

/* ── Component ── */

export default function References() {
  const { lang } = useTranslation();
  const { isAdmin, isAuthenticated } = useAuth();
  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  const [selectedCategory, setSelectedCategory] = useState<string>("all");
  const [showUploadModal, setShowUploadModal] = useState(false);
  const [downloadingId, setDownloadingId] = useState<number | null>(null);

  // ─── Queries ───
  const [listQuery] = useState({ category: undefined, search: undefined });
  const { data, isLoading, refetch } = trpc.references.list.useQuery(listQuery);
  const { data: categories } = trpc.references.categories.useQuery();

  // ─── Mutations ───
  const getUploadUrl = trpc.references.getUploadUrl.useMutation();
  const createReference = trpc.references.create.useMutation();
  const getDownloadUrl = trpc.references.getDownloadUrl.useMutation();
  const deleteReference = trpc.references.delete.useMutation();

  // ─── Filtered items ───
  const items = useMemo(() => {
    if (!data?.items) return [];
    // ✅ PERF (react-best-practices js-*): `search.toLowerCase()` was recomputed
    // up to 3× per item inside the filter — hoist it once per keystroke.
    const q = search.toLowerCase();
    return data.items.filter((item: ReferenceFile) => {
      const matchesSearch = !q ||
        item.title.toLowerCase().includes(q) ||
        (item.description || "").toLowerCase().includes(q) ||
        item.fileName.toLowerCase().includes(q);
      const matchesCategory = selectedCategory === "all" || item.category === selectedCategory;
      return matchesSearch && matchesCategory;
    });
  }, [data, search, selectedCategory]);

  // ─── Download handler ───
  // ✅ OWNER CONTRACT (2026-11-22): downloading platform files requires a
  // signed-in session — guests get a bilingual toast and are sent to /login
  // (the server also refuses anonymous getDownloadUrl calls: UNAUTHORIZED).
  const handleDownload = useCallback(async (id: number, fileName: string) => {
    if (!isAuthenticated) {
      toast.error(lang === "ar"
        ? "التحميل متاح لأعضاء المنصة — سجّل الدخول أولًا"
        : "Downloads are for registered members — please sign in first");
      navigate("/login"); // NOSONAR: S9383 — fire-and-forget by framework contract (void|Promise union)
      return;
    }
    setDownloadingId(id);
    try {
      const result = await getDownloadUrl.mutateAsync({ id });
      // Create a temporary <a> element to trigger the download.
      // Use element.remove() (S7762) instead of parentNode.removeChild().
      const a = document.createElement("a");
      a.href = result.downloadUrl;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast.success(lang === "ar" ? "بدأ التنزيل" : "Download started");
    } catch (err) {
      console.error("[References] Download failed:", err);
      const errMsg = err instanceof Error ? err.message : "Download failed";
      toast.error(errMsg);
    } finally {
      setDownloadingId(null);
    }
  }, [getDownloadUrl, lang, isAuthenticated, navigate]);

  // ─── Delete handler (admin) ───
  const handleDelete = useCallback(async (id: number, title: string) => {
    if (!confirm(lang === "ar"
      ? `هل أنت متأكد من حذف "${title}"؟ لا يمكن التراجع.`
      : `Are you sure you want to delete "${title}"? This cannot be undone.`)) {
      return;
    }
    try {
      await deleteReference.mutateAsync({ id });
      toast.success(lang === "ar" ? "تم حذف الملف" : "File deleted");
      refetch().catch(() => {});
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "Delete failed";
      toast.error(errMsg);
    }
  }, [deleteReference, refetch, lang]);

  // ─── Stats ───
  const totalFiles = data?.items?.length || 0;
  const totalDownloads = useMemo(() => {
    return (data?.items || []).reduce((sum: number, item: ReferenceFile) => sum + item.downloadCount, 0);
  }, [data]);

  // ─── Files grid renderer (extracts the if/return branching from main render) ───
  const renderFiles = () => {
    if (isLoading) return <ReferencesLoading lang={lang} />;
    if (items.length === 0) {
      return <ReferencesEmpty lang={lang} hasFilter={Boolean(search) || selectedCategory !== "all"} />;
    }
    return (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {items.map((item: ReferenceFile, idx: number) => (
          /* ✅ PERF (react-best-practices rendering-*): content-visibility past the
             first screenful (same pattern as Articles — see index.css cv-auto).
             Offscreen cards skip layout/paint until scrolled to. */
          <FileCard
            key={item.id}
            item={item}
            lang={lang}
            isAdmin={isAdmin}
            isDownloading={downloadingId === item.id}
            onDownload={handleDownload}
            onDelete={handleDelete}
            cvClass={idx >= 12 ? "cv-auto" : undefined}
          />
        ))}
      </div>
    );
  };

  return (
    <>
      <Seo
        title={lang === "ar" ? "المراجع الهندسية والملفات المجانية" : "Engineering References"}
        description={lang === "ar"
          ? "مكتبة المراجع الهندسية — كتب PDF، جداول Excel، ملفات AutoCAD، وأكثر"
          : "Engineering reference library — PDF books, Excel spreadsheets, AutoCAD files, and more"}
      />

      <div className="min-h-screen bg-background pt-16 text-foreground">
        {/* ─── Hero Section ─── */}
        <div className="relative overflow-hidden border-b border-border bg-gradient-to-br from-cyan-600/10 to-blue-600/10">
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_120%,rgba(6,182,212,0.15),transparent_60%)]" />
          <div className="relative mx-auto max-w-7xl px-4 py-12 sm:px-6 lg:px-8">
            <div className="flex flex-col gap-6 md:flex-row md:items-center md:justify-between">
              <div>
                <div className="mb-3 flex items-center gap-3">
                  <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-gradient-to-br from-cyan-700 to-blue-600 shadow-lg shadow-cyan-500/25">
                    <FileBox className="h-7 w-7 text-white" />
                  </div>
                  <h1 className="text-3xl font-bold text-white md:text-4xl">
                    {lang === "ar" ? "المراجع الهندسية" : "Engineering References"}
                  </h1>
                </div>
                <p className="max-w-2xl text-sm text-slate-400 md:text-base">
                  {lang === "ar"
                    ? "مكتبة شاملة من الملفات الهندسية: كتب PDF، جداول Excel، ملفات AutoCAD، عروض تقديمية، وأكثر. حمّل ما تحتاجه لمساعدتك في دراستك وعملك."
                    : "A comprehensive library of engineering files: PDF books, Excel spreadsheets, AutoCAD files, presentations, and more. Download what you need for your studies and work."}
                </p>
              </div>

              {/* Stats */}
              <div className="flex gap-4">
                <div className="rounded-xl border border-border bg-primary px-5 py-3 text-center">
                  <div className="text-2xl font-bold text-cyan-400">{totalFiles}</div>
                  <div className="text-xs text-text-faint">{lang === "ar" ? "ملف" : "Files"}</div>
                </div>
                <div className="rounded-xl border border-border bg-primary px-5 py-3 text-center">
                  <div className="text-2xl font-bold text-green-400">{totalDownloads}</div>
                  <div className="text-xs text-text-faint">{lang === "ar" ? "تنزيل" : "Downloads"}</div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* ─── Controls Bar ─── */}
        <div className="sticky top-0 z-20 border-b border-border bg-background/95 backdrop-blur-md">
          <div className="mx-auto max-w-7xl px-4 py-4 sm:px-6 lg:px-8">
            <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
              {/* Search */}
              <div className="relative flex-1 md:max-w-md">
                <Search className="absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-faint" />
                <Input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={lang === "ar" ? "ابحث في المراجع..." : "Search references..."}
                  className="ps-10 bg-primary border-border text-foreground placeholder:text-text-faint"
                />
                {search && (
                  <button
                    onClick={() => setSearch("")}
                    className="absolute end-3 top-1/2 -translate-y-1/2 text-text-faint hover:text-slate-300"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2">
                {/* Category Filter */}
                <select
                  value={selectedCategory}
                  onChange={(e) => setSelectedCategory(e.target.value)}
                  className="rounded-lg border border-border bg-primary px-3 py-2 text-sm text-foreground focus:border-cyan-500/50 focus:outline-none"
                >
                  <option value="all">{lang === "ar" ? "كل الفئات" : "All categories"}</option>
                  {(categories || []).map((cat: string) => (
                    <option key={cat} value={cat}>{cat}</option>
                  ))}
                </select>

                {/* Upload Button (admin only) */}
                {isAdmin && (
                  <Button
                    onClick={() => setShowUploadModal(true)}
                    className="bg-gradient-to-r from-cyan-700 to-blue-600 hover:shadow-lg hover:shadow-cyan-500/25"
                  >
                    <Upload className="h-4 w-4 mr-1.5" />
                    {lang === "ar" ? "رفع ملف" : "Upload File"}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* ─── Files Grid ─── */}
        <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
          {renderFiles()}
        </div>
      </div>

      {/* ─── Upload Modal (admin) ─── */}
      {showUploadModal && isAdmin && (
        <UploadModal
          lang={lang}
          onClose={() => setShowUploadModal(false)}
          onUploaded={() => {
            setShowUploadModal(false);
            refetch().catch(() => {});
            toast.success(lang === "ar" ? "تم رفع الملف بنجاح" : "File uploaded successfully");
          }}
          getUploadUrl={getUploadUrl}
          createReference={createReference}
        />
      )}
    </>
  );
}

/* ─── Upload Modal Component ─── */

interface UploadModalProps {
  readonly lang: "en" | "ar";
  readonly onClose: () => void;
  readonly onUploaded: () => void;
  readonly getUploadUrl: { mutateAsync: (input: { fileName: string; fileType: string; fileSize: number }) => Promise<{ uploadUrl: string; objectKey: string }> };
  readonly createReference: { mutateAsync: (input: {
    title: string;
    description?: string;
    fileName: string;
    fileKey: string;
    fileType: string;
    fileSize: number;
    category?: string;
    isPublic?: boolean;
    sortOrder?: number;
  }) => Promise<{ success: boolean; id: number }> };
}

/* ── Dropzone — extracted to reduce UploadModal cognitive complexity (S3776).
   Uses role="button" + tabIndex + onKeyDown for keyboard accessibility (S6848, S1082). ── */
interface DropzoneProps {
  readonly file: File | null;
  readonly lang: "ar" | "en";
  readonly disabled: boolean;
  readonly onPick: () => void;
  readonly formatFileSize: (bytes: number) => string;
}

function UploadDropzone({ file, lang, disabled, onPick, formatFileSize }: DropzoneProps) {
  // Native <button> element — satisfies S6819 (no role="button" needed) and
  // S1082 (native buttons are keyboard-accessible by default).
  return (
    <button
      type="button"
      onClick={() => !disabled && onPick()}
      disabled={disabled}
      aria-label={lang === "ar" ? "اختيار ملف للرفع" : "Select a file to upload"}
      className="flex w-full cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-border bg-background px-4 py-8 text-center transition-colors hover:border-cyan-500/40 focus:outline-none focus:ring-2 focus:ring-cyan-500/40 disabled:cursor-not-allowed disabled:opacity-50"
    >
      {file ? (
        <>
          <FileText className="mb-2 h-10 w-10 text-cyan-400" />
          <p className="text-sm text-foreground">{file.name}</p>
          <p className="text-xs text-text-faint">{formatFileSize(file.size)}</p>
        </>
      ) : (
        <>
          <Upload className="mb-2 h-10 w-10 text-text-faint" />
          <p className="text-sm text-slate-400">
            {lang === "ar" ? "اضغط لاختيار ملف" : "Click to select a file"}
          </p>
          <p className="mt-1 text-xs text-slate-600">
            {lang === "ar" ? "PDF, DOCX, XLSX, JPG, PNG, ZIP, RAR — حتى 50MB" : "PDF, DOCX, XLSX, JPG, PNG, ZIP, RAR — up to 50MB"}
          </p>
        </>
      )}
    </button>
  );
}

/* ── Upload progress bar — extracted to reduce UploadModal cognitive complexity (S3776) ── */
function UploadProgressBar({ progress, lang }: { readonly progress: number; readonly lang: "ar" | "en" }) {
  return (
    <div>
      <div className="mb-1 flex items-center justify-between text-xs text-slate-400">
        <span>{lang === "ar" ? "جارٍ الرفع..." : "Uploading..."}</span>
        <span>{progress}%</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-background">
        <div
          className="h-full bg-gradient-to-r from-cyan-500 to-blue-600 transition-all duration-300"
          style={{ width: `${progress}%` }}
        />
      </div>
    </div>
  );
}

function UploadModal({ lang, onClose, onUploaded, getUploadUrl, createReference }: UploadModalProps) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("general");
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileSelect = (e: ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files?.[0];
    if (selected) {
      setFile(selected);
      if (!title) setTitle(selected.name.replace(/\.[^.]+$/, ""));
    }
  };

  // Step 2 of upload — performs the actual PUT to R2 with progress events.
  // Extracted to keep handleUpload's cognitive complexity below the cap (S3776).
  const uploadToR2 = (uploadUrl: string, fileObj: File, onProgress: (pct: number) => void): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", uploadUrl);
      xhr.setRequestHeader("Content-Type", fileObj.type || "application/octet-stream");

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          onProgress(30 + Math.round((e.loaded / e.total) * 50));
        }
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve();
        } else {
          reject(new Error(`Upload failed: HTTP ${xhr.status} - ${xhr.responseText}`));
        }
      };

      xhr.onerror = () => reject(new Error("Network error during upload"));
      xhr.send(fileObj);
    });
  };

  const handleUpload = async () => {
    if (!file) {
      toast.error(lang === "ar" ? "اختر ملفاً أولاً" : "Please select a file first");
      return;
    }
    if (!title.trim()) {
      toast.error(lang === "ar" ? "أدخل عنواناً للملف" : "Please enter a title");
      return;
    }
    // Fail-fast client-side size check — must match REFERENCE_MAX_FILE_SIZE (50 MB) in api/lib/r2.ts
    const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
    if (file.size > MAX_UPLOAD_BYTES) {
      toast.error(
        lang === "ar"
          ? `حجم الملف ${(file.size / 1024 / 1024).toFixed(1)} ميغابايت يتجاوز الحد الأقصى 50 ميغابايت`
          : `File size ${(file.size / 1024 / 1024).toFixed(1)} MB exceeds the 50 MB limit`,
      );
      return;
    }

    setUploading(true);
    setProgress(0);
    try {
      // Step 1: Get presigned upload URL
      const { uploadUrl, objectKey } = await getUploadUrl.mutateAsync({
        fileName: file.name,
        fileType: file.type || "application/octet-stream",
        fileSize: file.size,
      });

      setProgress(30);

      // Step 2: Upload file directly to R2 via PUT
      await uploadToR2(uploadUrl, file, setProgress);

      setProgress(85);

      // Step 3: Create DB record
      await createReference.mutateAsync({
        title: title.trim(),
        description: description.trim() || undefined,
        fileName: file.name,
        fileKey: objectKey,
        fileType: file.type || "application/octet-stream",
        fileSize: file.size,
        category: category.trim() || "general",
        isPublic: true,
        sortOrder: 0,
      });

      setProgress(100);
      onUploaded();
    } catch (err) {
      console.error("[References] Upload failed:", err);
      const errMsg = err instanceof Error ? err.message : "Upload failed";
      toast.error(errMsg);
    } finally {
      setUploading(false);
      setProgress(0);
    }
  };

  const uploadDisabled = uploading || !file || !title.trim();

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
      <div className="w-full max-w-lg rounded-2xl border border-border bg-primary p-6 shadow-2xl">
        {/* Header */}
        <div className="mb-5 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-white">
            {lang === "ar" ? "رفع ملف مرجعي" : "Upload Reference File"}
          </h2>
          <button
            onClick={onClose}
            disabled={uploading}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-white/5 hover:text-white disabled:opacity-50"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="space-y-4">
          {/* File selector */}
          <div>
            <label htmlFor="ref-file-input" className="mb-1.5 block text-sm font-medium text-slate-300">
              {lang === "ar" ? "الملف" : "File"} <span className="text-red-400">*</span>
            </label>
            <UploadDropzone
              file={file}
              lang={lang}
              disabled={uploading}
              onPick={() => fileInputRef.current?.click()}
              formatFileSize={formatFileSize}
            />
            <input
              id="ref-file-input"
              ref={fileInputRef}
              type="file"
              onChange={handleFileSelect}
              disabled={uploading}
              className="hidden"
              accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.csv,.txt,.md,.rtf,.jpg,.jpeg,.png,.gif,.webp,.bmp,.tiff,.svg,.zip,.rar,.7z,.tar,.gz,.json,.xml,.dwg,.dxf,.stl"
            />
          </div>

          {/* Title */}
          <div>
            <label htmlFor="ref-title-input" className="mb-1.5 block text-sm font-medium text-slate-300">
              {lang === "ar" ? "العنوان" : "Title"} <span className="text-red-400">*</span>
            </label>
            <Input
              id="ref-title-input"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={uploading}
              placeholder={lang === "ar" ? "مثال: دليل ETAP الكامل" : "e.g., Complete ETAP Guide"}
              className="bg-background border-border text-foreground"
            />
          </div>

          {/* Description */}
          <div>
            <label htmlFor="ref-desc-input" className="mb-1.5 block text-sm font-medium text-slate-300">
              {lang === "ar" ? "الوصف" : "Description"}
            </label>
            <textarea
              id="ref-desc-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              disabled={uploading}
              rows={2}
              placeholder={lang === "ar" ? "وصف مختصر للمحتوى..." : "Brief description of the content..."}
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-text-faint focus:border-cyan-500/50 focus:outline-none resize-none"
            />
          </div>

          {/* Category */}
          <div>
            <label htmlFor="ref-cat-input" className="mb-1.5 block text-sm font-medium text-slate-300">
              {lang === "ar" ? "الفئة" : "Category"}
            </label>
            <Input
              id="ref-cat-input"
              type="text"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              disabled={uploading}
              placeholder={lang === "ar" ? "مثال: electrical, software, general" : "e.g., electrical, software, general"}
              className="bg-background border-border text-foreground"
            />
          </div>

          {/* Progress bar */}
          {uploading && <UploadProgressBar progress={progress} lang={lang} />}
        </div>

        {/* Footer */}
        <div className="mt-6 flex gap-3">
          <Button
            onClick={onClose}
            disabled={uploading}
            variant="outline"
            className="flex-1 border-border text-slate-400 hover:bg-white/5"
          >
            {lang === "ar" ? "إلغاء" : "Cancel"}
          </Button>
          <Button
            onClick={handleUpload}
            disabled={uploadDisabled}
            className="flex-1 bg-gradient-to-r from-cyan-700 to-blue-600"
          >
            {uploading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Upload className="h-4 w-4" />
            )}
            <span className="ml-1.5">{lang === "ar" ? "رفع" : "Upload"}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}
