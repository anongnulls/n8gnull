// @effect-diagnostics globalTimers:off
import * as NodeWorkerThreads from "node:worker_threads";

// Also used by standalone literal searches on Node 22.
export function escapeRegExp(input: string): string {
  return input.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

// Keep this script self-contained in the packaged server. Patterns are data,
// never interpolated into the program. The worker receives only verified text.
const source = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { query, caseSensitive, wholeWord } = workerData;
let regex;
let error;
try {
  // Git accepts POSIX character classes. In legacy JS mode these would
  // silently compile as a different pattern, so reject unknown classes.
  function posix(name) {
    switch (name) {
      case "digit": return "0-9";
      case "alpha": return "A-Za-z";
      case "alnum": return "A-Za-z0-9";
      case "lower": return "a-z";
      case "upper": return "A-Z";
      case "xdigit": return "A-Fa-f0-9";
      case "word": return "A-Za-z0-9_";
      case "space": return "\\s";
      case "blank": return " \\t";
      default: throw new Error("Unsupported POSIX character class");
    }
  }
  // Translate tokens anywhere in a bracket expression, including mixed
  // classes such as [a[:digit:]]. Leave escaped brackets untouched.
  let inClass = false;
  let pattern = "";
  for (let i = 0; i < query.length; i++) {
    const char = query[i];
    if (char === "\\") {
      pattern += query.slice(i, i + 2);
      i++;
    } else if (inClass && query.startsWith("[:", i)) {
      const end = query.indexOf(":]", i + 2);
      if (end < 0) throw new Error("Unsupported POSIX character class");
      pattern += posix(query.slice(i + 2, end));
      i = end + 1;
    } else {
      if (char === "[") inClass = true;
      if (char === "]") inClass = false;
      pattern += char;
    }
  }
  // Validate before wrapping: a misplaced parenthesis can become valid
  // inside a group. Keep the original diagnostic and literal fallback.
  const flags = caseSensitive ? "g" : "gi";
  regex = new RegExp(pattern, flags);
} catch (cause) {
  error = cause.message;
}
// The query uses legacy UTF-16 semantics. Unicode mode would also change
// dots, escapes and case folding in the body. Instead classify the non-ASCII
// word characters in verified text separately and express them as code units.
// Only letters, marks and numbers are inserted, never regex syntax.
const wordCharacter = /[\p{Letter}\p{Mark}\p{Number}]/u;
const extraWords = new Set();
let wrapped;
function withWordEdges(text) {
  const size = extraWords.size;
  if (/[^\x00-\x7f]/.test(text)) {
    for (const char of text) {
      if (char.charCodeAt(0) > 127 && wordCharacter.test(char)) extraWords.add(char);
    }
  }
  if (wrapped && size === extraWords.size) return wrapped;
  let single = "[a-zA-Z0-9_";
  const pairs = new Map();
  for (const char of extraWords) {
    if (char.length === 1) single += char;
    else pairs.set(char[0], (pairs.get(char[0]) ?? "") + char[1]);
  }
  const parts = [single + "]"];
  for (const [high, lows] of pairs) parts.push(high + "[" + lows + "]");
  const word = "(?:" + parts.join("|") + ")";
  // A zero-width assertion lets the engine retry at the same position.
  const edge = "(?!(?<=" + word + ")(?=" + word + "))";
  return wrapped = new RegExp(edge + "(?:" + regex.source + ")" + edge, regex.flags);
}
parentPort.on("message", (text) => {
  if (!regex) return parentPort.postMessage({ error });
  const matcher = wholeWord ? withWordEdges(text) : regex;
  // Non-empty global matches cannot outnumber the UTF-16 code units.
  // Transfer flat triples instead of cloning an object for every hit.
  const offsets = new Uint32Array(text.length * 3);
  let count = 0;
  let index = 0;
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    for (const match of line.matchAll(matcher)) {
      if (!match[0].length) continue;
      offsets[count++] = index;
      offsets[count++] = match.index;
      offsets[count++] = match.index + match[0].length;
    }
    index++;
  }
  parentPort.postMessage({ offsets: offsets.subarray(0, count) }, [offsets.buffer]);
});
`;

type Response = { offsets: Uint32Array } | { error: string };

// One worker serves a single search, one file at a time. A timer on the
// server thread can terminate even a single match that never yields.
export class FallbackRegex {
  private readonly worker: NodeWorkerThreads.Worker;
  private pending: ((response: Response | undefined) => void) | undefined;
  private stopped = false;

  private static running = 0;

  static create(query: string, caseSensitive: boolean, wholeWord: boolean) {
    // Limit concurrent engine instances across all workspaces. Busy searches
    // are incomplete and may be retried, never evaluated on the host thread.
    if (FallbackRegex.running >= 4) return undefined;
    return new FallbackRegex(query, caseSensitive, wholeWord);
  }

  private constructor(query: string, caseSensitive: boolean, wholeWord: boolean) {
    this.worker = new NodeWorkerThreads.Worker(source, {
      eval: true,
      execArgv: [],
      env: {},
      workerData: { query, caseSensitive, wholeWord },
    });
    this.worker.on("message", (response: Response) => this.pending?.(response));
    this.worker.on("error", () => this.close());
    FallbackRegex.running++;
    this.worker.once("exit", () => {
      FallbackRegex.running--;
      this.close();
    });
  }

  match(text: string, deadline: number): Promise<Response | undefined> {
    const timeLeft = Number.isFinite(deadline) ? deadline - performance.now() : 250;
    if (this.stopped || timeLeft <= 0) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.close(), Math.ceil(timeLeft));
      this.pending = (response) => {
        clearTimeout(timer);
        this.pending = undefined;
        resolve(response);
      };
      this.worker.postMessage(text, []);
    });
  }

  close() {
    if (this.stopped) return;
    this.stopped = true;
    this.pending?.(undefined);
    void this.worker.terminate();
  }
}
