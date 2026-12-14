const fs = require("node:fs");
const path = require("node:path");

// Make changes to the local dependency source so rebuilds include them.
const FORK_APPS = ["apps/web"];

function localDependencyPatches(patchedDependencies) {
  if (!patchedDependencies) return [];
  const forks = FORK_APPS.flatMap((app) => {
    const manifestPath = path.join(__dirname, app, "package.json");
    // Release staging installs a partial workspace without every app.
    if (!fs.existsSync(manifestPath)) return [];
    const { dependencies = {} } = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return Object.keys(dependencies).filter((name) =>
      /^(?:file|link):deps\//.test(String(dependencies[name])),
    );
  });
  return Object.keys(patchedDependencies).filter((key) =>
    forks.some((name) => key === name || key.startsWith(`${name}@`)),
  );
}

module.exports = {
  hooks: {
    updateConfig(config) {
      const forkPatches = localDependencyPatches(config.patchedDependencies);
      if (forkPatches.length > 0) {
        throw new Error(
          `pnpm-workspace.yaml patches ${forkPatches.join(", ")}, which is maintained in ` +
            "an app's deps directory. Edit the source there (deps/README.md).",
        );
      }
      // Windows installs need Linux x64 glibc binaries because WSL shares node_modules.
      // Keep other platforms native; release scripts set their own architectures.
      // oxlint-disable-next-line t3code/no-global-process-runtime -- pnpm loads this file before any Effect runtime exists.
      if (process.platform !== "win32") return config;
      return {
        ...config,
        supportedArchitectures: {
          os: ["current", "linux"],
          cpu: ["current", "x64"],
          libc: ["current", "glibc"],
        },
      };
    },
  },
};
