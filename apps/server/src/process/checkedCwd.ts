// Check "." in the child, after chdir, while the parent holds the directory open.
// A renamed parent or an alias swap cannot redirect a command to a new directory.
// No user-controlled data is interpolated into the script.
export const CHECKED_CWD_REFUSED = 125;
export const checkedCwdCommand = (
  platform: NodeJS.Platform,
  identity: string,
  executable: string,
  args: ReadonlyArray<string>,
) => {
  const stat = platform === "darwin" ? "/usr/bin/stat -f %d:%i ." : "/usr/bin/stat -c %d:%i .";
  return {
    command: "/bin/sh",
    args: [
      "-c",
      `actual=$(${stat}) && [ "$actual" = "$1" ] || exit ${CHECKED_CWD_REFUSED}; shift; exec "$@"`,
      "checked-cwd",
      identity,
      executable,
      ...args,
    ],
  };
};
