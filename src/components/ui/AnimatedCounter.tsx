import { motion, useAnimation, useInView } from "framer-motion";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/components/ui/motion";
import { formatNumber } from "@/lib/format";

interface AnimatedCounterProps {
  readonly value: number;
  readonly label?: string;
  readonly suffix?: string;
  readonly prefix?: string;
  readonly duration?: number;
  readonly className?: string;
  readonly valueClassName?: string;
  readonly labelClassName?: string;
  readonly decimals?: number;
  readonly color?: string;
}

export default function AnimatedCounter({
  value,
  label,
  suffix = "",
  prefix = "",
  duration = 2000,
  className,
  valueClassName,
  labelClassName,
  decimals = 0,
  color = "#06b6d4",
}: AnimatedCounterProps) {
  const ref = useRef(null);
  const isInView = useInView(ref, { once: true, margin: "-50px" });
  const controls = useAnimation();
  const [count, setCount] = useState(0);

  useEffect(() => {
    if (isInView) {
      controls.start("visible").catch(() => {});
      let startTime: number;
      let animationFrame: number;

      const animate = (timestamp: number) => {
        if (!startTime) startTime = timestamp;
        const progress = Math.min((timestamp - startTime) / duration, 1);
        const eased = easeOutExpo(progress);
        setCount(eased * value);

        if (progress < 1) {
          animationFrame = requestAnimationFrame(animate);
        }
      };

      animationFrame = requestAnimationFrame(animate);
      return () => cancelAnimationFrame(animationFrame);
    }
    return undefined;
  }, [isInView, value, duration, controls]);

  // Explicit en-US locale: Western digits on every device. The previous bare
  // toLocaleString() followed the DEVICE locale, so Arabic-locale phones saw
  // ٠١٢٣ digits inside the English UI (owner report 2026-12-03).
  const formattedValue = decimals > 0 ? count.toFixed(decimals) : formatNumber(Math.floor(count));

  // ✅ CLS FIX (Lighthouse 2026-11-20): while the count animates from 0 up to
  // the final value, the number's width grows digit by digit and pushed the
  // suffix/label around — the single largest layout-shift source on the home
  // page (CLS 0.4 measured). Reserving the FINAL value's width up front (ch
  // units + tabular-nums keep every digit the same width) makes the span a
  // constant-size box, so the animation changes pixels but shifts nothing.
  const finalValueStr = decimals > 0 ? value.toFixed(decimals) : formatNumber(Math.floor(value));

  return (
    <motion.div
      ref={ref}
      initial="hidden"
      animate={controls}
      variants={{
        hidden: { opacity: 0, y: 20 },
        visible: {
          opacity: 1,
          y: 0,
          transition: { duration: 0.6, ease: "easeOut" },
        },
      }}
      className={cn("flex flex-col items-center gap-1", className)}
    >
      <div className="flex items-baseline gap-1">
        {prefix && <span className="text-lg font-medium" style={{ color }}>{prefix}</span>}
        <motion.span
          className={cn("text-4xl font-bold tabular-nums", valueClassName)}
          style={{ color, display: "inline-block", minWidth: `${finalValueStr.length}ch`, textAlign: "center" }}
        >
          {formattedValue}
        </motion.span>
        {suffix && <span className="text-lg font-medium" style={{ color }}>{suffix}</span>}
      </div>
      {label && (
        <motion.span
          className={cn("text-sm text-[#94a3b8] text-center", labelClassName)}
          variants={{
            hidden: { opacity: 0 },
            visible: { opacity: 1, transition: { delay: 0.3 } },
          }}
        >
          {label}
        </motion.span>
      )}
    </motion.div>
  );
}

function easeOutExpo(t: number): number {
  return t === 1 ? 1 : 1 - 2 ** (-10 * t);
}
