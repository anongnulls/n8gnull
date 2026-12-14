#include <errno.h>
#include <libsecret/secret.h>
#include <stddef.h>
#include <string.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif

/* Exit codes are consumed by ChromiumKeys.ts. Stdout contains only the secret,
 * with no newline or other framing that could change the derived cookie key. */
enum { KEY_MISSING = 2, KEY_LOCKED = 3, READ_FAILED = 4 };

/* Strict allowlist of Chromium browser libsecret application names. */
static const char *const ALLOWED_APPLICATIONS[] = {
    "chrome",
    "chromium",
    "msedge",
    "brave",
    "opera",
};

#if defined(__GNUC__) || defined(__clang__)
__attribute__((weak)) int n8gnull_browser_secret_allow_test_arg(const char *app) {
    (void)app;
    return 0;
}
#else
static int n8gnull_browser_secret_allow_test_arg(const char *app) {
    (void)app;
    return 0;
}
#endif

static int is_allowed_application(const char *app) {
    if (app == NULL || app[0] == 0) return 0;
    for (size_t i = 0; i < sizeof(ALLOWED_APPLICATIONS) / sizeof(ALLOWED_APPLICATIONS[0]); i++) {
        if (strcmp(app, ALLOWED_APPLICATIONS[i]) == 0) {
            return 1;
        }
    }
    return n8gnull_browser_secret_allow_test_arg(app);
}

static void secure_zero(volatile void *ptr, size_t len) {
    volatile unsigned char *p = (volatile unsigned char *)ptr;
    while (len-- > 0) {
        *p++ = 0;
    }
}

static int write_all_unbuffered(int fd, const void *buf, size_t len) {
    const unsigned char *cursor = (const unsigned char *)buf;
    size_t remaining = len;
    while (remaining > 0) {
        ssize_t written = write(fd, cursor, remaining);
        if (written < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (written == 0) return -1;
        cursor += (size_t)written;
        remaining -= (size_t)written;
    }
    return 0;
}

/* Chromium looks its key up by attributes alone: items written by older
 * libgnome-keyring builds carry no schema name, and SECRET_SCHEMA_NONE would
 * refuse them. DONT_MATCH_NAME keeps the attribute match and drops the name. */
static const SecretSchema chromium_schema = {
    .name = "chrome_libsecret_os_crypt_password_v2",
    .flags = SECRET_SCHEMA_DONT_MATCH_NAME,
    .attributes = {{"application", SECRET_SCHEMA_ATTRIBUTE_STRING}, {NULL, 0}},
};

int main(int argc, char **argv) {
#ifdef __linux__
    /* Prevent core dumps and non-privileged ptrace attachment while handling keyring secrets. */
    (void)prctl(PR_SET_DUMPABLE, 0, 0, 0, 0);
#endif
    if (argc != 2 || !is_allowed_application(argv[1])) return 64;
    g_set_application_name("n8gnull");

    GHashTable *attributes = secret_attributes_build(&chromium_schema, "application", argv[1], NULL);
    if (attributes == NULL) return READ_FAILED;

    GError *error = NULL;
    /* libsecret keeps the normal desktop unlock prompt. A cancelled unlock can
     * still return a locked item, so check the item before reading its value. */
    GList *items = secret_service_search_sync(
        NULL, &chromium_schema, attributes,
        SECRET_SEARCH_UNLOCK | SECRET_SEARCH_LOAD_SECRETS, NULL, &error);
    g_hash_table_unref(attributes);

    int status = READ_FAILED;
    if (error != NULL) {
        if (g_error_matches(error, G_IO_ERROR, G_IO_ERROR_CANCELLED) ||
            g_error_matches(error, G_IO_ERROR, G_IO_ERROR_PERMISSION_DENIED) ||
            g_error_matches(error, G_DBUS_ERROR, G_DBUS_ERROR_ACCESS_DENIED) ||
            g_error_matches(error, SECRET_ERROR, SECRET_ERROR_IS_LOCKED)) {
            status = KEY_LOCKED;
        }
        g_error_free(error);
    } else if (items == NULL) {
        status = KEY_MISSING;
    } else {
        SecretItem *item = SECRET_ITEM(items->data);
        if (secret_item_get_locked(item)) {
            status = KEY_LOCKED;
        } else {
            SecretValue *secret = secret_item_get_secret(item);
            if (secret != NULL) {
                gsize length = 0;
                const gchar *value = secret_value_get(secret, &length);
                if (value == NULL || length == 0) {
                    status = KEY_MISSING;
                } else {
                    /* Copy to a local stack/heap buffer only long enough for unbuffered write,
                     * avoiding libc stdio stdout heap buffering, and zero immediately after. */
                    unsigned char *copy = g_malloc(length);
                    if (copy != NULL) {
                        memcpy(copy, value, length);
                        if (write_all_unbuffered(STDOUT_FILENO, copy, (size_t)length) == 0) {
                            status = 0;
                        }
                        secure_zero(copy, (size_t)length);
                        g_free(copy);
                    }
                }
                secret_value_unref(secret);
            }
        }
    }
    g_list_free_full(items, g_object_unref);
    return status;
}
