/* n8gnull-server: Locked-down native macOS server helper launcher.
 *
 * Security invariants (parity with Electron runAsNode=false):
 * - NEVER accepts arbitrary script paths (zero nodePassthrough).
 * - NEVER honors env overrides for libnode, server entry, or NODE_OPTIONS.
 * - Strictly executes the bundle's own Contents/Helpers/node on
 *   Contents/Resources/server/bin.mjs (which statically imports egressFirewall
 *   as its first module before loading CLI/server code).
 */

#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

extern char **environ;

static void strip_untrusted_env(void) {
  static const char *const kBlocked[] = {
      "ELECTRON_RUN_AS_NODE",
      "NODE_OPTIONS",
      /* Enable the private profile cache only after the packaged entry is running. */
      "NODE_COMPILE_CACHE",
      "NODE_COMPILE_CACHE_PORTABLE",
      "NODE_COMPILE_CACHE_READONLY",
      "NODE_INSPECT",
      "NODE_INSPECT_BRK",
      "NODE_DEBUG",
      "NODE_EXTRA_CA_CERTS",
      "NODE_USE_ENV_PROXY",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "N8GNULL_SERVER_ENTRY",
      "N8GNULL_NODE_BIN",
      "N8GNULL_WEB_DIST",
      NULL,
  };
  for (size_t i = 0; kBlocked[i] != NULL; i++) {
    unsetenv(kBlocked[i]);
  }

  /* Strip dynamic-linker settings and other applications' runtime overrides. */
  if (environ != NULL) {
    char **keys_to_unset = NULL;
    size_t count = 0;
    size_t cap = 0;
    for (char **ep = environ; *ep != NULL; ep++) {
      const char *entry = *ep;
      if (strncmp(entry, "DYLD_", 5) == 0 || strncmp(entry, "LD_", 3) == 0 ||
          strncmp(entry, "T3CODE_", 7) == 0 || strncmp(entry, "N3CODE_", 7) == 0 ||
          strncmp(entry, "N3_", 3) == 0) {
        const char *eq = strchr(entry, '=');
        size_t key_len = eq ? (size_t)(eq - entry) : strlen(entry);
        char *key = (char *)malloc(key_len + 1);
        if (!key) _exit(1);
        memcpy(key, entry, key_len);
        key[key_len] = '\0';
        if (count == cap) {
          size_t next_cap = cap == 0 ? 16 : cap * 2;
          char **grown = (char **)realloc(keys_to_unset, next_cap * sizeof(char *));
          if (!grown) {
            _exit(1);
          }
          keys_to_unset = grown;
          cap = next_cap;
        }
        keys_to_unset[count++] = key;
      }
    }
    for (size_t i = 0; i < count; i++) {
      unsetenv(keys_to_unset[i]);
      free(keys_to_unset[i]);
    }
    free(keys_to_unset);
  }
}

int main(int argc, char **argv) {
  uint32_t raw_len = 0;
  _NSGetExecutablePath(NULL, &raw_len);
  if (raw_len == 0) {
    fprintf(stderr, "[n8gnull-server] failed to query executable path\n");
    return 1;
  }
  char *raw_path = (char *)malloc((size_t)raw_len + 1);
  if (!raw_path) return 1;
  if (_NSGetExecutablePath(raw_path, &raw_len) != 0) {
    free(raw_path);
    return 1;
  }
  raw_path[raw_len] = '\0';

  char real_exe[PATH_MAX];
  if (realpath(raw_path, real_exe) == NULL) {
    free(raw_path);
    fprintf(stderr, "[n8gnull-server] failed to resolve executable path\n");
    return 1;
  }
  free(raw_path);

  /* Expected layout: <Bundle>.app/Contents/Helpers/n8gnull-server */
  char *slash = strrchr(real_exe, '/');
  if (!slash) return 1;
  *slash = '\0'; /* .../Contents/Helpers */

  char helpers_dir[PATH_MAX];
  snprintf(helpers_dir, sizeof(helpers_dir), "%s", real_exe);

  char *contents_slash = strrchr(real_exe, '/');
  if (!contents_slash) return 1;
  *contents_slash = '\0'; /* .../Contents */

  char node_bin[PATH_MAX];
  char server_entry[PATH_MAX];
  char web_dist[PATH_MAX];
  snprintf(node_bin, sizeof(node_bin), "%s/node", helpers_dir);
  snprintf(server_entry, sizeof(server_entry), "%s/Resources/server/bin.mjs", real_exe);
  snprintf(web_dist, sizeof(web_dist), "%s/Resources/server/client", real_exe);

  if (access(node_bin, X_OK) != 0) {
    fprintf(stderr, "[n8gnull-server] missing bundled node runtime\n");
    return 1;
  }
  if (access(server_entry, R_OK) != 0) {
    fprintf(stderr, "[n8gnull-server] missing bundled server entry\n");
    return 1;
  }

  strip_untrusted_env();

#ifndef N8GNULL_ENABLE_BROWSER_IMPORT
  setenv("N8GNULL_DISABLE_BROWSER_IMPORT", "1", 1);
#endif
  /* Always pin N8GNULL_WEB_DIST to the bundle's immutable client assets (ignore ambient env). */
  setenv("N8GNULL_WEB_DIST", web_dist, 1);

  /* Forward only CLI flags/subcommands AFTER the immutable bundled server_entry. */
  char **child_argv = (char **)calloc((size_t)argc + 2, sizeof(char *));
  if (!child_argv) return 1;
  child_argv[0] = node_bin;
  child_argv[1] = server_entry;
  for (int i = 1; i < argc; i++) {
    child_argv[i + 1] = argv[i];
  }
  child_argv[argc + 1] = NULL;

  execv(node_bin, child_argv);
  perror("[n8gnull-server] execv failed");
  free(child_argv);
  return 127;
}
