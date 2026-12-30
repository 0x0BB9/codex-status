import type { RateLimitWindow } from "../generated/v2";

export type Sample = { reset: number; remaining: number; threshold: number };

export function checkQuota(old: Sample | undefined, item: RateLimitWindow, active: boolean, now: number) {
  const reset = item.resetsAt;
  if (!reset || reset <= now || !Number.isFinite(item.usedPercent) || (old && reset < old.reset)) return;
  const remaining = Math.max(0, Math.min(100, 100 - item.usedPercent));
  const renewed = old && old.reset <= now && reset > old.reset;
  const sample = { reset, remaining, threshold: renewed ? 100 : old?.threshold ?? 100 };
  const level = remaining <= 5 ? 5 : remaining <= 10 ? 10 :
    item.windowDurationMins === 300 && remaining <= 20 ? 20 : 100;
  if (active && level < sample.threshold) {
    sample.threshold = level;
    return { sample, alert: "low" };
  }
  return { sample, alert: !active && renewed && remaining > old.remaining ? "reset" : null };
}

export function countdown(reset: number | null | undefined, now: number) {
  if (!reset) return "暂无时间";
  const seconds = Math.ceil(reset - now);
  if (seconds <= 0) return "待刷新";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  if (hours >= 24) return Math.floor(hours / 24) + "天" + hours % 24 + "时";
  return hours ? hours + "时" + minutes + "分" : minutes + "分" + seconds % 60 + "秒";
}
