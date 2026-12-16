// Verify from the actual child cwd after chdir. A clone also depends on the
// parents of that directory, which can move during hooks or launcher setup.
// Pass identities and executable arguments as data, never as shell source.
export const CHECKED_CWD_REFUSED = 125;
export const checkedCwdCommand = (
  platform: NodeJS.Platform,
  identity: string,
  executable: string,
  args: ReadonlyArray<string>,
  parents: readonly string[] = [],
) => {
  const stat = platform === "darwin" ? "/usr/bin/stat -f %d:%i" : "/usr/bin/stat -c %d:%i";
  return {
    command: "/bin/sh",
    args: [
      "-c",
      `dir=.
remaining=$1
shift
while [ "$remaining" -gt 0 ]; do
  actual=$(${stat} "$dir") && [ "$actual" = "$1" ] || exit ${CHECKED_CWD_REFUSED}
  dir="$dir/.."
  remaining=$((remaining - 1))
  shift
done
exec "$@"`,
      "checked-cwd",
      String(parents.length + 1),
      identity,
      ...parents.toReversed(),
      executable,
      ...args,
    ],
  };
};
