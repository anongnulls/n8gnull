import { T } from "gt-react";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/** Run the locally built entry point so setup does not require a global CLI. */
export function InstallT3Commands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">
        <T>
          From the source checkout, build with <code>just install</code>, then start the server.
        </T>
      </p>
      <CommandBlock command="node apps/server/dist/bin.mjs serve --host 127.0.0.1" />
      <p className="text-xs text-muted-foreground">
        <T>In a second terminal, from the same directory, run</T>
      </p>
      <CommandBlock command={command} />
    </div>
  );
}
