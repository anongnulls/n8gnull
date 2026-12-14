// Display only hostnames. A URL may contain private paths, query strings and credentials.
export function networkHost(value: unknown, acceptHostname = false): string | null {
  if (typeof value !== "string" || value.length > 8192) return null;
  let target = value.trim();
  if (!/^(?:https?|wss?):\/\//i.test(target)) {
    if (!acceptHostname || !/^(?:[\w.-]+|\[[a-f\d:]+\])(?::\d+)?$/i.test(target)) return null;
    target = `https://${target}`;
  }
  try {
    return new URL(target).hostname || null;
  } catch {
    return null;
  }
}

// A tool argument tells us what was requested. It cannot establish network contact.
export function toolInputHosts(input: unknown): string[] {
  if (input === null || typeof input !== "object") return [];
  const hosts = new Set<string>();
  for (const key of ["url", "uri", "urls", "endpoint"]) {
    if (!Object.hasOwn(input, key)) continue;
    const value = (input as Record<string, unknown>)[key];
    for (const entry of Array.isArray(value) ? value : [value]) {
      const host = networkHost(entry);
      if (host) hosts.add(host);
    }
  }
  return [...hosts];
}
