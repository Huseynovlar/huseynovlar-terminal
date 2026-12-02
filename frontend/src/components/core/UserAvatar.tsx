import { cn } from "cn";

import { useAuthImage } from "@/framework/use-auth-image";

export interface UserAvatarProps {
  name?: string | null;
  username?: string | null;
  avatarUrl?: string | null;
  size?: "xs" | "sm" | "md";
  className?: string;
}

const SIZE_CLASSES: Record<"xs" | "sm" | "md", string> = {
  xs: "size-5 text-[9.5px]",
  sm: "size-6 text-[10.5px]",
  md: "size-8 text-[12px]",
};

function computeInitials(name?: string | null, username?: string | null): string {
  const raw = (name || username || "U").trim();
  const parts = raw.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0]}${parts[1]![0]}`.toUpperCase();
  }
  return raw.slice(0, 2).toUpperCase();
}

/**
 * Unified user avatar (authenticated photo via useAuthImage or 2-letter monogram fallback).
 */
export function UserAvatar({ name, username, avatarUrl, size = "sm", className }: UserAvatarProps) {
  const resolvedSrc = useAuthImage(avatarUrl);
  const initials = computeInitials(name, username);

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] font-mono font-semibold text-[var(--text-primary)] select-none",
        SIZE_CLASSES[size],
        className,
      )}
    >
      {resolvedSrc ? (
        <img src={resolvedSrc} alt={name || username || "User"} className="size-full object-cover" />
      ) : (
        initials
      )}
    </span>
  );
}
