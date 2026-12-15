// Mock `codex app-server` for Codex CLI sign-in tests. It checks its launch options, appends each
// request to $FIXTURE_CODEX_LOGIN_LOG, writes its PID to $FIXTURE_CODEX_LOGIN_LOG.pid, and follows
// $FIXTURE_CODEX_LOGIN_SCENARIO: "complete" (default), "hang", "deviceCodeDisabled", "rejectApiKey".
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const log = process.env.FIXTURE_CODEX_LOGIN_LOG;
if (!log) throw new Error("Missing test log path.");
const scenario = process.env.FIXTURE_CODEX_LOGIN_SCENARIO ?? "complete";
NodeFS.writeFileSync(`${log}.pid`, String(process.pid));

// Report only the tested properties, never the command line or environment.
const args = process.argv.slice(2);
NodeFS.writeFileSync(
  `${log}.launch`,
  JSON.stringify({
    guarded:
      process.env.GIT_TERMINAL_PROMPT === "0" &&
      process.env.GIT_CONFIG_KEY_0 === "http.proxy" &&
      process.env.GIT_CONFIG_VALUE_0 === "http://127.0.0.1:1",
    pluginsOff: ["connectors", "plugins", "apps"].every((key) => {
      const index = args.lastIndexOf(`features.${key}=false`);
      return (
        index > args.lastIndexOf(`features.${key}=true`) &&
        args[index - 1] === "--config" &&
        !args.includes(`--enable=${key}`) &&
        !args.some((arg, i) => arg === "--enable" && args[i + 1] === key)
      );
    }),
    stdio: args[0] === "app-server" && args.includes("--stdio"),
  }),
);

let signedIn = false;
const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const complete = (loginId) => {
  // A completion for another login comes first; the client must ignore it.
  write({
    method: "account/login/completed",
    params: { loginId: "other-login", success: false, error: "x" },
  });
  signedIn = true;
  write({ method: "account/login/completed", params: { loginId, success: true, error: null } });
};

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === undefined) return;
  NodeFS.appendFileSync(log, `${JSON.stringify({ method, params })}\n`);
  if (id === undefined) return;
  switch (method) {
    case "initialize":
      return write({
        id,
        result: {
          userAgent: "mock-codex/0.174.0",
          codexHome: "/tmp",
          platformFamily: "unix",
          platformOs: "linux",
        },
      });
    case "account/read":
      return write({
        id,
        result: {
          account: signedIn ? { type: "chatgpt", email: "a@example.com", planType: "pro" } : null,
          requiresOpenaiAuth: true,
        },
      });
    case "account/login/start":
      if (params.type === "chatgpt") {
        write({
          id,
          result: {
            type: "chatgpt",
            loginId: "login-browser",
            authUrl: "https://auth.openai.com/oauth/authorize?state=s",
          },
        });
        if (scenario === "complete") complete("login-browser");
        return;
      }
      if (params.type === "chatgptDeviceCode") {
        if (scenario === "deviceCodeDisabled")
          return write({
            id,
            error: {
              code: -32603,
              message:
                "failed to request device code: device code login is not enabled for this Codex server. Use the browser login or verify the server URL.",
            },
          });
        write({
          id,
          result: {
            type: "chatgptDeviceCode",
            loginId: "login-device",
            verificationUrl: "https://auth.openai.com/codex/device",
            userCode: "ABCD-1234",
          },
        });
        if (scenario === "complete") complete("login-device");
        return;
      }
      if (params.type === "apiKey") {
        if (scenario === "rejectApiKey")
          return write({ id, error: { code: -32603, message: `bad key ${params.apiKey}` } });
        signedIn = true;
        return write({ id, result: { type: "apiKey" } });
      }
      return write({ id, error: { code: -32602, message: "unsupported login type" } });
    case "account/login/cancel":
      return write({ id, result: { status: "canceled" } });
    case "account/logout":
      signedIn = false;
      return write({ id, result: {} });
    default:
      return write({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
