export interface DeviceHubAccess {
  readonly httpBase: string;
  readonly wsBase: string;
  readonly query: Readonly<Record<string, string>>;
  readonly credentials: boolean;
}

export const withDeviceHubQuery = (
  url: string,
  query?: Readonly<Record<string, string>> | DeviceHubAccess,
): string => {
  const entries = query && "httpBase" in query ? query.query : query;
  if (!entries) return url;
  const params = new URLSearchParams(entries).toString();
  if (!params) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${params}`;
};
