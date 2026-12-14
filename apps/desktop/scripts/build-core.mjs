#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const desktopDir = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(new URL(import.meta.url))),
  "..",
);
const coreDir = NodePath.resolve(desktopDir, "core");
const outDir = NodePath.resolve(coreDir, ".scriptc");
const genDir = NodePath.resolve(desktopDir, "generated");
NodeFS.mkdirSync(outDir, { recursive: true });
NodeFS.mkdirSync(genDir, { recursive: true });

const profile = NodePath.resolve(coreDir, "profile.json");
const libOut = NodePath.resolve(outDir, "core.host.lib.a");

console.log(`[desktop:build-core] compiling ${profile} -> ${libOut}`);
NodeChildProcess.execFileSync("scriptc", ["build", "--lib", "--profile", profile, "-o", libOut], {
  cwd: coreDir,
  stdio: "inherit",
});

const contractPath = NodePath.resolve(outDir, "app.contract.json");
const contract = JSON.parse(NodeFS.readFileSync(contractPath, "utf8"));
const buildIdHex = `0x${String(contract.build_id).replace(/^0x/, "")}ULL`;

const header = `/* Auto-generated from app.contract.json (build_id=${contract.build_id}) — do not edit by hand. */
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define CORE_EXPECTED_BUILD_ID ${buildIdHex}

typedef void (*core_panic_sink_t)(void *ctx, const uint8_t *msg, size_t len, uint64_t addr);

extern uint32_t core_abi_version(void);
extern uint64_t core_build_id(void);
extern void core_set_panic_sink(core_panic_sink_t sink, void *ctx);
extern void core_init(void);
extern void core_collect(void);
extern void core_reset_results(void);
extern void core_get_state_json(const uint8_t **out_ptr, size_t *out_len);
extern void core_dispatch_json(const uint8_t *raw_ptr, size_t raw_len, const uint8_t **out_ptr, size_t *out_len);
extern void core_reset_state_json(const uint8_t **out_ptr, size_t *out_len);
extern void core_build_backend_bootstrap_json(
    double port,
    const uint8_t *host_ptr, size_t host_len,
    const uint8_t *home_ptr, size_t home_len,
    const uint8_t *token_ptr, size_t token_len,
    const uint8_t **out_ptr, size_t *out_len);
extern void core_normalize_preview_url(const uint8_t *url_ptr, size_t url_len, const uint8_t **out_ptr, size_t *out_len);

#ifdef __cplusplus
}
#endif
`;

const headerPath = NodePath.resolve(genDir, "core_abi.h");
NodeFS.writeFileSync(headerPath, header, "utf8");
console.log(`[desktop:build-core] generated ${headerPath} (build_id=${contract.build_id})`);
