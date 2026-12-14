export type CliReleaseChannel = "stable" | "nightly" | "preview";
export type ReleaseChannel = "dev" | CliReleaseChannel;

export function cliReleaseChannelOf(version: string): CliReleaseChannel {
  if (/-nightly\b/i.test(version)) return "nightly";
  if (/-preview\b|-alpha\b|-beta\b|-rc\b/i.test(version)) return "preview";
  return "stable";
}

export const releaseChannelOf = (version: string): ReleaseChannel =>
  /-pr\.\d+\.\d+$/.test(version) ? "preview" : cliReleaseChannelOf(version);

export const releaseResourceAttributes = (
  channel: ReleaseChannel,
  operatorAttributes: Readonly<Record<string, unknown>> = {},
) => {
  const operatorValue = (key: string) => {
    const value = operatorAttributes[key];
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  return {
    "t3code.release.channel": operatorValue("t3code.release.channel") ?? channel,
    "deployment.environment.name":
      operatorValue("deployment.environment.name") ??
      (channel === "dev" ? "development" : channel === "preview" ? "staging" : "production"),
  };
};
