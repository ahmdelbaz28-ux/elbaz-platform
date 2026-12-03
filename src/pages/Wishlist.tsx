import { BookOpen, Heart, Loader2, Trash2 } from "lucide-react";
import { Link } from "react-router";
import { toast } from "sonner";
import Seo from "@/components/SEO";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/useAuth";
import { useTranslation } from "@/hooks/useTranslation";
import { trpc } from "@/providers/trpc";

interface WishlistItem {
  courseId: number;
  slug: string;
  titleAr?: string;
  titleEn?: string;
  thumbnail?: string;
  level?: string;
  isPremium?: boolean;
  price?: number | string;
  wishlist: { id: number };
}

// ─── Wishlist grid — extracted to keep parent below cognitive-complexity cap (S3776) ───
function WishlistContent({ items, lang, onRemove }: {
  readonly items: WishlistItem[];
  readonly lang: "ar" | "en";
  readonly onRemove: (courseId: number) => void;
}) {
  if (items.length === 0) {
    return (
      <div className="text-center py-20">
        <Heart className="h-12 w-12 text-text-muted mx-auto mb-4" />
        <p className="text-text-muted mb-4">{lang === "ar" ? "قائمة المفضلة فارغة" : "Your wishlist is empty"}</p>
        <Link to="/courses" className="inline-flex items-center gap-2 text-accent-secondary hover:underline">
          <BookOpen className="h-4 w-4" />
          {lang === "ar" ? "تصفح الكورسات" : "Browse Courses"}
        </Link>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((item) => (
        <div key={item.wishlist.id} className="group rounded-xl border border-border bg-primary overflow-hidden hover:border-cyan-500/30 transition-colors">
          {item.thumbnail && (
            <div className="aspect-video overflow-hidden bg-background">
              <img src={item.thumbnail} alt="" className="h-full w-full object-cover" />
            </div>
          )}
          <div className="p-4">
            <h3 className="mb-1 line-clamp-2 text-sm font-semibold text-foreground">
              {lang === "ar" ? item.titleAr : item.titleEn}
            </h3>
            <div className="mb-3 flex items-center gap-2 text-xs text-text-faint">
              <span className="rounded bg-background px-1.5 py-0.5">{item.level}</span>
              {item.isPremium ? (
                <span className="text-accent-secondary">{item.price} EGP</span>
              ) : (
                <span className="text-emerald-500">{lang === "ar" ? "مجاني" : "Free"}</span>
              )}
            </div>
            <div className="flex gap-2">
              <Link to={`/courses/${item.slug}`} className="flex-1">
                <Button size="sm" className="w-full bg-gradient-to-r from-accent-secondary to-accent-secondary/80">
                  {lang === "ar" ? "عرض" : "View"}
                </Button>
              </Link>
              <Button
                onClick={() => onRemove(item.courseId)}
                size="sm"
                variant="outline"
                className="border-destructive/30 text-rose-400 hover:bg-rose-500/10"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {/* ✅ a11y FIX (pre-launch audit): icon-only button had no
                accessible name — screen readers announced it as blank. */}
                <span className="sr-only">{lang === "ar" ? "إزالة من المفضلة" : "Remove from wishlist"}</span>
              </Button>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

export default function Wishlist() {
  const { lang } = useTranslation();
  const { isAuthenticated } = useAuth();
  const { data, isLoading, refetch } = trpc.wishlist.list.useQuery();
  const removeMutation = trpc.wishlist.remove.useMutation();

  const handleRemove = async (courseId: number) => {
    try {
      await removeMutation.mutateAsync({ courseId });
      toast.success(lang === "ar" ? "تمت الإزالة من المفضلة" : "Removed from wishlist");
      refetch().catch(() => {});
    } catch {
      toast.error(lang === "ar" ? "فشل الإزالة" : "Failed to remove");
    }
  };

  if (!isAuthenticated) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background text-foreground">
        <div className="text-center">
          <Heart className="h-12 w-12 text-text-muted mx-auto mb-4" />
          <p className="text-text-muted mb-4">{lang === "ar" ? "سجل دخولك لعرض المفضلة" : "Log in to view your wishlist"}</p>
          <Link to="/login" className="text-accent-secondary hover:underline">{lang === "ar" ? "تسجيل الدخول" : "Login"}</Link>
        </div>
      </div>
    );
  }

  const items = (data?.items || []) as unknown as WishlistItem[];

  return (
    <>
      <Seo title={lang === "ar" ? "المفضلة | منصة الباز" : "Wishlist | Elbaz Platform"} description={lang === "ar" ? "الكورسات المحفوظة في قائمتك" : "Your saved courses"} />
      <div className="min-h-screen bg-background pt-16 text-foreground">
        <div className="border-b border-border bg-gradient-to-r from-rose-600/10 to-pink-600/10">
          <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-gradient-to-br from-rose-500 to-pink-600">
                <Heart className="h-5 w-5 text-white" />
              </div>
              <div>
                <h1 className="text-2xl font-bold text-white">
                  {lang === "ar" ? "قائمة المفضلة" : "My Wishlist"}
                </h1>
                <p className="text-xs text-text-muted">
                  {items.length} {lang === "ar" ? "كورس محفوظ" : "saved courses"}
                </p>
              </div>
            </div>
          </div>
        </div>

        <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
          {isLoading ? (
            <div className="flex justify-center py-20">
              <Loader2 className="h-8 w-8 animate-spin text-accent-secondary" />
            </div>
          ) : (
            <WishlistContent items={items} lang={lang} onRemove={handleRemove} />
          )}
        </div>
      </div>
    </>
  );
}
