/* oxlint-disable t3code/no-untranslated-copy -- n8gnull is English-only. */
import { useState } from "react";
import { CopyIcon, CheckIcon, ExternalLinkIcon, ShieldIcon } from "lucide-react";

import { Button } from "../ui/button";

export interface BlockedExternalMediaCardProps {
  readonly url: string;
  readonly alt?: string | undefined;
  readonly kind?: "image" | "video" | "audio" | string;
  readonly standalone?: boolean | undefined;
  readonly onLoad?: (() => void) | undefined;
  readonly onOpenExternal?: ((url: string) => void) | undefined;
  readonly onOpenInPreview?: ((url: string) => void) | undefined;
}

function displayHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host || "Unknown host";
  } catch {
    return "Unknown host";
  }
}

/**
 * Neutral placeholder card for CSP-blocked external Markdown media.
 * Intercepted BEFORE mounting <img>/<video> so zero network requests fire and zero CSP errors appear.
 */
export function BlockedExternalMediaCard({
  url,
  alt,
  kind = "image",
  standalone = false,
  onOpenInPreview,
  onOpenExternal,
  onLoad,
}: BlockedExternalMediaCardProps) {
  const [copied, setCopied] = useState(false);
  const host = displayHost(url);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(url).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const handleOpen = () => {
    if (onOpenInPreview) {
      onOpenInPreview(url);
      return;
    }
    onOpenExternal?.(url);
  };

  if (!standalone) {
    return (
      <span
        data-slot="blocked-external-media-chip"
        className="inline-flex items-center gap-1.5 rounded-md bg-muted px-2 py-0.5 align-middle font-mono text-2xs text-foreground"
        aria-label={`External ${kind} blocked from ${host}`}
      >
        <ShieldIcon className="size-3 shrink-0 text-muted-foreground" />
        <span className="max-w-44 truncate">{alt || host}</span>
        <Button
          type="button"
          variant="ghost-muted"
          size="icon-tiny"
          onClick={handleCopy}
          aria-label="Copy external media URL"
        >
          {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
        </Button>
      </span>
    );
  }

  return (
    <span
      data-slot="blocked-external-media-card"
      className="my-2 flex min-h-11 items-center justify-between gap-3 rounded-lg bg-muted px-3 py-2 text-xs text-foreground"
    >
      <span className="flex min-w-0 items-center gap-2">
        <ShieldIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0">
          <span className="truncate font-mono text-2xs text-foreground">
            {alt ? `${alt} · ${host}` : `External ${kind} blocked · ${host}`}
          </span>
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        {onLoad ? (
          <Button type="button" variant="outline" size="xs" onClick={onLoad}>
            Load media
          </Button>
        ) : null}
        {onOpenInPreview || onOpenExternal ? (
          <Button type="button" variant="outline" size="xs" onClick={handleOpen}>
            <ExternalLinkIcon className="size-3" />
            {onOpenInPreview ? "Open in Preview" : "Open in browser"}
          </Button>
        ) : null}
        <Button type="button" variant="ghost" size="xs" onClick={handleCopy}>
          {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
          {copied ? "Copied" : "Copy URL"}
        </Button>
      </span>
    </span>
  );
}
