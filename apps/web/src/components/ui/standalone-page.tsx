import type { ReactNode } from "react";

import { Alert, AlertDescription } from "./alert";
import { Badge } from "./badge";

export function StandalonePage({ children }: { readonly children: ReactNode }) {
  return (
    // The page owns scrolling because root cannot scroll; safe centering keeps oversized cards top-aligned.
    <div className="flex h-full items-center-safe justify-center overflow-y-auto scrollbar-gutter-both bg-background px-4 py-10 text-foreground sm:px-6">
      <section className="dialog-glass w-full max-w-xl rounded-2xl border p-6">{children}</section>
    </div>
  );
}

type PageStatus = "pending" | "success" | "error";

function PageStatusMark({ status }: { readonly status: PageStatus }) {
  return (
    <Badge
      aria-hidden
      className="me-1.5 hidden align-middle"
      data-page-mark
      data-n8gnull-tier={status === "error" ? "urgent" : "active"}
      size="lg"
      variant={status === "error" ? "destructive" : "secondary"}
    >
      {status === "error" ? "!" : status === "success" ? "✓" : "◌"}
    </Badge>
  );
}

export function StandalonePageError({ children }: { readonly children: ReactNode }) {
  return (
    <Alert variant="error">
      <AlertDescription>
        <span>
          <PageStatusMark status="error" />
          {children}
        </span>
      </AlertDescription>
    </Alert>
  );
}

export function StandalonePageHeader({
  status,
  context,
  title,
  description,
}: {
  readonly status?: PageStatus | undefined;
  readonly context?: ReactNode;
  readonly title: ReactNode;
  readonly description: ReactNode;
}) {
  return (
    <>
      {context ? (
        <div className="flex items-baseline justify-end gap-3 text-muted-foreground">
          <span className="text-sm">{context}</span>
        </div>
      ) : null}
      <h1 className="mt-4 text-xl leading-tight font-semibold">
        {status && <PageStatusMark status={status} />}
        {title}
      </h1>
      <p
        className="mt-2 text-sm text-muted-foreground"
        role={status === "error" ? "alert" : undefined}
      >
        {description}
      </p>
    </>
  );
}
