/* eslint-disable react-refresh/only-export-components */

import { type HTMLMotionProps, motion, useMotionValue, useSpring } from "framer-motion";
import React, { useEffect, useRef, useState } from "react";
// ✅ FIX: Import cn() from utils.ts instead of duplicating it.
// Duplicate cn() functions cause maintenance issues and bundle size bloat.
import { cn } from "@/lib/utils";

// Local alias: HTMLMotionProps already merges React DOM attributes with
// framer-motion's MotionProps, avoiding onDrag/onDragStart conflicts that
// arise when intersecting React.HTMLAttributes with MotionProps.
type DivMotionProps = HTMLMotionProps<"div">;
type SpanMotionProps = HTMLMotionProps<"span">;

// ✅ Re-export cn for backward compatibility (4 files import cn from motion.tsx)
export { cn };
// ─── Animation Variants ───

export const FADE_UP_ANIMATION_VARIANTS = {
  hidden: { opacity: 0, y: 30 },
  show: { opacity: 1, y: 0, transition: { type: "spring", stiffness: 300, damping: 24 } as const },
};

export const FADE_IN_ANIMATION_VARIANTS = {
  hidden: { opacity: 0, filter: "blur(10px)" },
  show: { opacity: 1, filter: "blur(0px)", transition: { duration: 0.5, ease: "easeOut" } as const },
};

// ─── Components ───

export function FadeUp({
  children,
  className,
  delay = 0,
  ...props
}: DivMotionProps & { delay?: number }) {
  return (
    <motion.div
      initial="hidden"
      whileInView="show"
      viewport={{ once: true, margin: "-50px" }}
      variants={{
        hidden: { opacity: 0, y: 30 },
        show: { opacity: 1, y: 0, transition: { type: "spring", stiffness: 300, damping: 24, delay } as const },
      }}
      className={className}
      {...props}
    >
      {children}
    </motion.div>
  );
}

export function FadeIn({
  children,
  className,
  delay = 0,
  ...props
}: DivMotionProps & { delay?: number }) {
  return (
    <motion.div
      initial="hidden"
      whileInView="show"
      viewport={{ once: true, margin: "-50px" }}
      variants={{
        hidden: { opacity: 0, filter: "blur(10px)" },
        show: { opacity: 1, filter: "blur(0px)", transition: { duration: 0.6, ease: "easeOut", delay } as const },
      }}
      className={className}
      {...props}
    >
      {children}
    </motion.div>
  );
}

export function StaggerContainer({
  children,
  className,
  delayChildren = 0.1,
  staggerChildren = 0.1,
  ...props
}: DivMotionProps & { delayChildren?: number; staggerChildren?: number }) {
  return (
    <motion.div
      initial="hidden"
      whileInView="show"
      viewport={{ once: true, margin: "-50px" }}
      variants={{
        hidden: {},
        show: {
          transition: {
            staggerChildren,
            delayChildren,
          },
        },
      }}
      className={className}
      {...props}
    >
      {children}
    </motion.div>
  );
}

export const StaggerItem = React.forwardRef<HTMLDivElement, DivMotionProps>(
  ({ children, className, ...props }, ref) => {
    return (
      <motion.div ref={ref} variants={FADE_UP_ANIMATION_VARIANTS} className={className} {...props}>
        {children}
      </motion.div>
    );
  }
);
StaggerItem.displayName = "StaggerItem";

export function HoverSpring({ children, className, ...props }: DivMotionProps) {
  return (
    <motion.div
      whileHover={{ scale: 1.05 }}
      whileTap={{ scale: 0.95 }}
      transition={{ type: "spring", stiffness: 400, damping: 17 } as const}
      className={className}
      {...props}
    >
      {children}
    </motion.div>
  );
}

// ─── Elite "Master Class" Components ───

/**
 * 3D Tilt Card Effect
 * Adds professional depth that follows mouse movement.
 *
 * ✅ PERF (react-best-practices rerender-*): per-mousemove `setState` re-rendered
 * the whole card (and its subtree) on EVERY pointer move — TiltCard wraps every
 * CourseCard, so sweeping the Courses grid re-rendered ~12 cards per event.
 * useMotionValue + useSpring drive the transform on framer-motion's engine with
 * ZERO React re-renders; same math, same spring params (150/20), same visuals.
 */
export function TiltCard({ children, className, ...props }: DivMotionProps) {
  const rotateXMV = useMotionValue(0);
  const rotateYMV = useMotionValue(0);
  const rotateX = useSpring(rotateXMV, { stiffness: 150, damping: 20 });
  const rotateY = useSpring(rotateYMV, { stiffness: 150, damping: 20 });

  // 🚀 PERF (PSI 2026-12-28 — forced reflow #1): getBoundingClientRect() inside
  // mousemove forced a synchronous layout pass on EVERY pointer event while the
  // cursor swept the card (Lighthouse measured 253ms of reflow time). The rect
  // is now measured ONCE on pointerenter and reused for the whole hover;
  // identical math, zero layout reads during mousemove.
  const rectRef = useRef<DOMRect | null>(null);

  const handleMouseEnter = (e: React.MouseEvent<HTMLDivElement>) => {
    rectRef.current = e.currentTarget.getBoundingClientRect();
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = rectRef.current ?? e.currentTarget.getBoundingClientRect();
    rectRef.current = rect;
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const centerX = rect.width / 2;
    const centerY = rect.height / 2;
    rotateXMV.set(((y - centerY) / centerY) * -10);
    rotateYMV.set(((x - centerX) / centerX) * 10);
  };

  const handleMouseLeave = () => {
    rectRef.current = null;
    rotateXMV.set(0);
    rotateYMV.set(0);
  };

  return (
    <motion.div
      onMouseEnter={handleMouseEnter}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      style={{ rotateX, rotateY, perspective: 1000, transformStyle: "preserve-3d" }}
      className={cn("relative transition-all duration-200", className)}
      {...props}
    >
      {children}
    </motion.div>
  );
}

/**
 * Magnetic Attraction Effect
 * Elements feel "alive" by subtly gravitating towards the cursor.
 *
 * ✅ PERF (react-best-practices rerender-*): per-mousemove `setState` re-rendered
 * this wrapper on every pointer move — Magnetic wraps EVERY Navbar link, so
 * moving the cursor across the navbar triggered a React render per event per
 * link. useMotionValue + useSpring drive x/y on the motion engine with zero
 * re-renders; same 0.2 attraction factor, same spring params (150/15/0.1).
 */
export function Magnetic({ children, ...props }: { readonly children: React.ReactElement }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const xMV = useMotionValue(0);
  const yMV = useMotionValue(0);
  const x = useSpring(xMV, { stiffness: 150, damping: 15, mass: 0.1 });
  const y = useSpring(yMV, { stiffness: 150, damping: 15, mass: 0.1 });

  // 🚀 PERF (PSI 2026-12-28 — forced reflow #2): the per-mousemove
  // getBoundingClientRect() on every Navbar link forced layout on each pointer
  // event. Measure once on pointerenter, reuse during the hover.
  const rectRef = React.useRef<DOMRect | null>(null);

  const handleMouseEnter = (): void => {
    rectRef.current = ref.current?.getBoundingClientRect() ?? null;
  };

  const handleMouseMove = (e: MouseEvent) => {
    if (!ref.current) return;
    const rect = rectRef.current ?? ref.current.getBoundingClientRect();
    rectRef.current = rect;
    const { clientX, clientY } = e;
    const nx = clientX - (rect.left + rect.width / 2);
    const ny = clientY - (rect.top + rect.height / 2);
    xMV.set(nx * 0.2);
    yMV.set(ny * 0.2);
  };

  const handleMouseLeave = () => {
    rectRef.current = null;
    xMV.set(0);
    yMV.set(0);
  };

  return (
    <motion.div
      ref={ref}
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      onMouseEnter={handleMouseEnter as any}
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      onMouseMove={handleMouseMove as any}
      onMouseLeave={handleMouseLeave}
      style={{ x, y }}
      {...props}
    >
      {children}
    </motion.div>

  );
}

/**
 * Electric Pulse Aura
 * Subtle breathing neon glow for premium elements.
 * Theme-aware: adapts intensity and color based on light/dark mode.
 */
export function NeonGlow({ children, className, color = "#06b6d4", intensity = 1, ...props }: { 
  readonly children: React.ReactNode; 
  readonly className?: string; 
  readonly color?: string;
  readonly intensity?: number;
}) {
  // 🚀 PERF (PSI 2026-12-28): animating box-shadow repainted the whole element
  // every frame (non-composited). The glow now lives on an absolutely
  // positioned OVERLAY with a static box-shadow; only its opacity animates —
  // GPU-composited, identical visual.
  return (
    <motion.div
      className={cn("relative rounded-xl", className)}
      {...props}
    >
      <motion.div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 rounded-[inherit]"
        style={{ boxShadow: `0 0 ${20 * intensity}px ${color}55` }}
        animate={{ opacity: [0.35, 1, 0.35] }}
        transition={{ duration: 2.5, repeat: Infinity, ease: "easeInOut" }}
      />
      {children}
    </motion.div>
  );
}

/**
 * Text Gradient Animation
 * Creates an animated gradient text effect for headings.
 */
export function AnimatedGradientText({ children, className, ...props }: SpanMotionProps) {
  return (
    <motion.span
      animate={{ 
        backgroundPosition: ["0% 50%", "100% 50%", "0% 50%"]
      }}
      transition={{ 
        duration: 4, 
        repeat: Infinity, 
        ease: "linear" 
      }}
      style={{
        backgroundSize: "200% 200%"
      }}
      className={cn(
        "bg-gradient-to-r from-[#06b6d4] via-[#22d3ee] to-[#10b981] bg-clip-text text-transparent",
        className
      )}
      {...props}
    >
      {children}
    </motion.span>
  );
}

/**
 * Typewriter Text Effect
 * Reveals text character by character.
 */
export function TypewriterText({ 
  children, 
  className, 
  delay = 0,
  speed = 0.05,
  ...props 
}: { 
  children: string; 
  className?: string;
  delay?: number;
  speed?: number;
} & React.HTMLAttributes<HTMLSpanElement>) {
  const [displayed, setDisplayed] = useState("");
  
  useEffect(() => {
    const timeout = setTimeout(() => {
      let index = 0;
      const interval = setInterval(() => {
        if (index <= children.length) {
          setDisplayed(children.slice(0, index));
          index++;
        } else {
          clearInterval(interval);
        }
      }, speed * 1000);
      
      return () => clearInterval(interval);
    }, delay * 1000);
    
    return () => clearTimeout(timeout);
  }, [children, delay, speed]);
  
  return (
    <span className={cn("font-mono", className)} {...props}>
      {displayed}
      <motion.span
        animate={{ opacity: [1, 0] }}
        transition={{ duration: 0.5, repeat: Infinity }}
        className="inline-block w-[2px] h-[1em] bg-current align-middle mr-[1px]"
      />
    </span>
  );
}

