interface StackFrameInfo {
  functionName?: string;
  fileName?: string;
  lineNumber?: number;
  columnNumber?: number;
}

interface ReactFiberLike {
  type?: unknown;
  return?: ReactFiberLike | null;
  _debugOwner?: ReactFiberLike | null;
  _debugSource?: {
    fileName?: string;
    lineNumber?: number;
    columnNumber?: number;
  } | null;
  _debugStack?: Error | null;
}

function escapeCssIdent(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}

function buildCssSelector(element: Element): string | null {
  try {
    if (element.id) {
      const idSel = `#${escapeCssIdent(element.id)}`;
      if (document.querySelectorAll(idSel).length === 1) return idSel;
    }
    const testId = element.getAttribute("data-testid");
    if (testId) {
      const tidSel = `[data-testid="${testId.replace(/"/g, '\\"')}"]`;
      if (document.querySelectorAll(tidSel).length === 1) return tidSel;
    }
    const parts: string[] = [];
    let current: Element | null = element;
    let depth = 0;
    while (current && current.nodeType === 1 && depth < 6) {
      const tag = current.tagName.toLowerCase();
      if (tag === "html" || tag === "body") {
        parts.unshift(tag);
        break;
      }
      if (current.id) {
        parts.unshift(`#${escapeCssIdent(current.id)}`);
        break;
      }
      let seg = tag;
      const classes = [...current.classList]
        .filter((c) => c.length > 0 && c.length < 40 && !c.includes(":"))
        .slice(0, 2);
      if (classes.length > 0) {
        seg += classes.map((c) => `.${escapeCssIdent(c)}`).join("");
      }
      const parent: Element | null = current.parentElement;
      if (parent) {
        const sameTag = [...parent.children].filter((child) => child.tagName === current?.tagName);
        if (sameTag.length > 1) {
          const idx = sameTag.indexOf(current) + 1;
          seg += `:nth-of-type(${idx})`;
        }
      }
      parts.unshift(seg);
      const candidate = parts.join(" > ");
      if (document.querySelectorAll(candidate).length === 1) return candidate;
      current = parent;
      depth += 1;
    }
    return parts.join(" > ") || element.tagName.toLowerCase();
  } catch {
    return element.tagName.toLowerCase();
  }
}

function buildHtmlPreview(element: Element): string {
  try {
    const clone = element.cloneNode(false) as Element;
    const text = (element.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 120);
    if (text.length > 0) clone.textContent = text;
    return clone.outerHTML.slice(0, 500);
  } catch {
    return `<${element.tagName.toLowerCase()}>`;
  }
}

function readComputedStylesSummary(element: Element): string {
  try {
    const cs = window.getComputedStyle(element);
    const props = [
      "display",
      "position",
      "width",
      "height",
      "padding",
      "margin",
      "color",
      "background-color",
      "font-family",
      "font-size",
      "font-weight",
      "border",
      "border-radius",
      "gap",
      "flex-direction",
      "align-items",
      "justify-content",
    ];
    const lines: string[] = [];
    for (const prop of props) {
      const val = cs.getPropertyValue(prop).trim();
      if (!val || val === "none" || val === "normal" || val === "0px" || val === "auto") continue;
      lines.push(`${prop}: ${val};`);
    }
    return lines.join("\n");
  } catch {
    return "";
  }
}

function fiberDisplayName(type: unknown): string | null {
  if (typeof type === "function") {
    const fn = type as { displayName?: string; name?: string };
    return fn.displayName || fn.name || null;
  }
  if (typeof type === "object" && type !== null) {
    const obj = type as {
      displayName?: string;
      render?: { displayName?: string; name?: string };
      type?: { displayName?: string; name?: string };
    };
    return (
      obj.displayName ||
      obj.render?.displayName ||
      obj.render?.name ||
      obj.type?.displayName ||
      obj.type?.name ||
      null
    );
  }
  return null;
}

function parseDebugStackFirstFrame(err: Error | null | undefined): StackFrameInfo | null {
  if (!err?.stack) return null;
  for (const rawLine of err.stack.split("\n")) {
    const line = rawLine.trim();
    const match =
      line.match(/at\s+(?:([^\s(]+)\s+\()?([^()\s]+):(\d+):(\d+)\)?/) ??
      line.match(/([^@\s]*)@([^\s]+):(\d+):(\d+)/);
    if (!match) continue;
    const fileName = match[2];
    if (!fileName || fileName.includes("react-dom") || fileName.includes("react-jsx")) continue;
    const functionName = match[1]?.trim() || undefined;
    const lineNumber = Number(match[3]);
    const columnNumber = Number(match[4]);
    return {
      ...(functionName ? { functionName } : {}),
      fileName,
      ...(Number.isFinite(lineNumber) ? { lineNumber } : {}),
      ...(Number.isFinite(columnNumber) ? { columnNumber } : {}),
    };
  }
  return null;
}

function readReactFiberContext(element: Element): {
  componentName: string | null;
  stack: StackFrameInfo[];
} {
  const rec = element as unknown as Record<string, unknown>;
  const fiberKey = Object.keys(rec).find(
    (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"),
  );
  if (!fiberKey) return { componentName: null, stack: [] };
  let fiber = rec[fiberKey] as ReactFiberLike | null | undefined;
  let componentName: string | null = null;
  const stack: StackFrameInfo[] = [];
  const seen = new Set<ReactFiberLike>();
  while (fiber && !seen.has(fiber) && stack.length < 8) {
    seen.add(fiber);
    const name = fiberDisplayName(fiber.type);
    if (name && !name.startsWith("_")) {
      componentName ??= name;
      const src = fiber._debugSource;
      if (src?.fileName) {
        stack.push({
          functionName: name,
          fileName: src.fileName,
          ...(typeof src.lineNumber === "number" ? { lineNumber: src.lineNumber } : {}),
          ...(typeof src.columnNumber === "number" ? { columnNumber: src.columnNumber } : {}),
        });
      } else {
        const parsed = parseDebugStackFirstFrame(fiber._debugStack);
        if (parsed) {
          stack.push({ ...parsed, functionName: name });
        } else {
          stack.push({ functionName: name });
        }
      }
    }
    fiber = fiber._debugOwner ?? fiber.return ?? null;
  }
  return { componentName, stack };
}

export function installPageWorld() {
  return {
    elementContext: async (element: Element) => {
      const react = readReactFiberContext(element);
      return {
        selector: buildCssSelector(element),
        htmlPreview: buildHtmlPreview(element),
        componentName: react.componentName,
        styles: readComputedStylesSummary(element),
        stack: react.stack,
      };
    },
  };
}
