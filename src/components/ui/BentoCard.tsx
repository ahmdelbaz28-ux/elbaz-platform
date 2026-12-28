import { motion, useMotionValue, useSpring, useTransform } from "framer-motion";
import { type ReactNode, useRef } from "react";
import { cn } from "@/components/ui/motion";

interface BentoCardProps {
  readonly children: ReactNode;
  readonly className?: string;
  readonly span?: 1 | 2 | 3;
  readonly rowSpan?: 1 | 2;
  readonly delay?: number;
  readonly glowColor?: string;
  readonly onClick?: () => void;
}

export default function BentoCard({
  children,
  className,
  span = 1,
  rowSpan = 1,
  delay = 0,
  glowColor = "rgba(6, 182, 212, 0.08)",
  onClick,
}: BentoCardProps) {
  const ref = useRef<HTMLDivElement>(null);

  const x = useMotionValue(0);
  const y = useMotionValue(0);

  const mouseXSpring = useSpring(x, { stiffness: 500, damping: 100 });
  const mouseYSpring = useSpring(y, { stiffness: 500, damping: 100 });

  const rotateX = useTransform(mouseYSpring, [-0.5, 0.5], ["8deg", "-8deg"]);
  const rotateY = useTransform(mouseXSpring, [-0.5, 0.5], ["-8deg", "8deg"]);

  // 🚀 PERF (PSI 2026-12-28 — forced reflow #3): the mousemove handler AND the
  // spotlight's useTransform callback both called getBoundingClientRect() — the
  // callback runs on EVERY spring frame, forcing layout per frame while the
  // cursor moved. The rect is measured once on pointerenter and reused.
  const rectRef = useRef<DOMRect | null>(null);

  const handleMouseEnter = (e: React.MouseEvent<HTMLDivElement>) => {
    rectRef.current = e.currentTarget.getBoundingClientRect();
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!ref.current) return;
    const rect = rectRef.current ?? ref.current.getBoundingClientRect();
    rectRef.current = rect;
    const width = rect.width;
    const height = rect.height;
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;
    const xPct = mouseX / width - 0.5;
    const yPct = mouseY / height - 0.5;
    x.set(xPct);
    y.set(yPct);
  };

  const handleMouseLeave = () => {
    rectRef.current = null;
    x.set(0);
    y.set(0);
  };

  // Map span/rowSpan → CSS class with explicit lookups (avoids nested
  // ternary, SonarCloud S3358).
  const spanClassMap: Record<number, string> = { 2: "bento-span-2", 3: "bento-span-3" };
  const spanClass = spanClassMap[span] ?? "";
  const rowSpanClass = rowSpan === 2 ? "bento-row-2" : "";

  return (
    <motion.div
      ref={ref}
      initial={{ opacity: 0, y: 30, scale: 0.95 }}
      whileInView={{ opacity: 1, y: 0, scale: 1 }}
      viewport={{ once: true, margin: "-50px" }}
      transition={{
        type: "spring",
        stiffness: 300,
        damping: 25,
        delay,
      }}
      style={{
        rotateX,
        rotateY,
        transformStyle: "preserve-3d",
        perspective: 1000,
      }}
      onMouseEnter={handleMouseEnter}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      className={cn(
        "bento-card relative group",
        spanClass,
        rowSpanClass,
        className
      )}
      onClick={onClick}
    >
      {/* Spotlight effect */}
      <motion.div
        className="absolute inset-0 rounded-[inherit] pointer-events-none"
        style={{
          // Cast through `any` because framer-motion's `useTransform` overload
          // resolution does not infer the tuple element types from the input
          // array, leaving `mx`/`my` as `unknown` (TS18046). The runtime
          // values are always numbers because `mouseXSpring`/`mouseYSpring`
          // are springs over numeric state.
          background: useTransform(
            [mouseXSpring, mouseYSpring] as any, // eslint-disable-line @typescript-eslint/no-explicit-any -- framer-motion useTransform overload resolution issue
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- framer-motion useTransform overload resolution issue
            ([mx, my]: any) => {
              const rect = rectRef.current;
              if (!rect) return "transparent";
              const x = (mx as number) * rect.width + rect.width / 2;
              const y = (my as number) * rect.height + rect.height / 2;
              return `radial-gradient(300px circle at ${x}px ${y}px, ${glowColor}, transparent 60%)`;
            }
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- framer-motion useTransform overload resolution issue
          ) as any,
        }}
      />

      {/* Content */}
      <div className="relative z-10 h-full" style={{ transform: "translateZ(20px)" }}>
        {children}
      </div>

      {/* Reflection overlay */}
      <div className="tilt-reflection" />
    </motion.div>
  );
}
