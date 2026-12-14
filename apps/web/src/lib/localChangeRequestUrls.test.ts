import {
  appSignInTargetForRemote,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import { describe, expect, it } from "vite-plus/test";

describe("local change request URLs", () => {
  it("retains repository spelling without enabling app sign-in", () => {
    const target = appSignInTargetForRemote("git@github.com:Example/Project.git");
    expect(target?.input.repository).toBe("Example/Project");
    expect(target?.appSignIn).toBeNull();
    expect(appSignInTargetForRemote("https://example.org/Example/Project.git")).toBeNull();
  });

  it.each([
    ["github", "https://github.com/acme/site/pull/42"],
    ["gitlab", "https://git.example.org/acme/nested/site/-/merge_requests/42"],
    ["forgejo", "https://code.example.org:8080/acme/site/pulls/42"],
    ["bitbucket", "https://bitbucket.org/acme/site/pull-requests/42"],
    ["gitcafe", "https://git.cafe/acme/site/pull/42"],
    ["tanstack-source", "https://source.tanstack.com/@acme/site.private/pull/42"],
    ["cursor-origin", "https://cursor.com/codebase/acme/site/pull/42"],
    ["azure-devops", "https://dev.azure.com/acme/team/_git/site/pullrequest/42"],
  ])("recognizes %s locally without attaching a provider", (kind, url) => {
    const parsed = sourceControlClients.parseChangeRequestUrl(url);
    expect(parsed?.definition.kind).toBe(kind);
    expect(parsed?.link.number).toBe(42);
    expect(parsed?.definition.credentials).toBeUndefined();
    expect(parsed?.definition.changeRequestActions.size).toBe(0);
    expect(sourceControlClients.find(kind)).toBeUndefined();
    expect(sourceControlClients.mediaUrl(url)).toBeNull();
    expect(sourceControlClients.definitions).toHaveLength(0);
  });

  it("keeps local URL identities distinct by server and unifies companion repositories", () => {
    expect(
      sourceControlClients.isSameChangeRequest(
        "https://code.example.org:8080/acme/site/pulls/42",
        "https://code.example.org:8081/acme/site/pulls/42",
      ),
    ).toBe(false);
    expect(
      sourceControlClients.canonicalRepositoryKey("source.tanstack.com/@acme/site.private"),
    ).toBe("source.tanstack.com/acme/site");
    expect(
      sourceControlClients.parseChangeRequestUrl("https://user@example.org/acme/site/pull/42"),
    ).toBeNull();
  });
});
