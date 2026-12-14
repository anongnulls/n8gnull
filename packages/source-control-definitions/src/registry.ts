import {
  changeRequestUrlBelow,
  localChangeRequestHost,
  makeSourceControlDefinitionRegistry,
  parseChangeRequestPath,
  parseGitRemoteHost,
  remoteWebOrigin,
  type SourceControlDefinition,
  type SourceControlDefinitionRegistry,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
} from "@t3tools/source-control-core/shared/definition";

// These local grammars let a thread retain a link even when there is no remote
// integration. None of the URL readers performs I/O or provides account access.
function below(route: string): SourceControlDefinition["changeRequestUrl"] {
  return ({ host, repository, number, remoteUrl, webUrl }) => {
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    const base = webUrl ?? remoteWebOrigin(host, remoteUrl) + "/" + repository;
    try {
      const url = new URL(base);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
      return changeRequestUrlBelow(url.origin + url.pathname, route + "/" + number);
    } catch {
      return null;
    }
  };
}

const github = localChangeRequestHost("github", "GitHub", {
  parseChangeRequestUrl: (url) =>
    parseChangeRequestPath(url, /^\/([^/]+\/[^/]+)\/pull\/(\d+)(?:\/|$)/u),
  changeRequestUrl: below("pull"),
  changeRequestUrlFromReferenceAutolink(url) {
    if (url.username || url.password) return null;
    if (!url.hostname.endsWith(".ghe.com") && !url.hostname.split(".").includes("github"))
      return null;
    const match = /^\/([^/]+\/[^/]+)\/issues\/(\d+)(?:\/|$)/u.exec(url.pathname);
    if (!match) return null;
    const candidate = new URL(url);
    candidate.pathname = "/" + match[1] + "/pull/" + match[2];
    return candidate.toString();
  },
});

const gitlab = localChangeRequestHost("gitlab", "GitLab", {
  parseChangeRequestUrl: (url) =>
    parseChangeRequestPath(url, /^\/([^/]+(?:\/[^/]+)+)\/-\/merge_requests\/(\d+)(?:\/|$)/u),
  changeRequestUrl: below("-/merge_requests"),
  changeRequestUrlFromReferenceAutolink: (url) =>
    gitlab.parseChangeRequestUrl(url) ? url.href : null,
});

const gitcafe = localChangeRequestHost("gitcafe", "GitCafe", {
  parseChangeRequestUrl: (url) =>
    ["git.cafe", "staging.git.cafe"].includes(url.hostname)
      ? parseChangeRequestPath(url, /^\/([^/]+\/[^/]+)\/pulls?\/(\d+)(?:\/|$)/u)
      : null,
  changeRequestUrl: below("pulls"),
});

const forgejo = localChangeRequestHost("forgejo", "Forgejo", {
  parseChangeRequestUrl(url) {
    const link = parseChangeRequestPath(url, /^\/([^/]+(?:\/[^/]+)+)\/pulls\/(\d+)(?:\/|$)/u);
    return link === null ? null : { ...link, authority: url.host };
  },
  changeRequestUrl: below("pulls"),
});

const bitbucket = localChangeRequestHost("bitbucket", "Bitbucket", {
  parseChangeRequestUrl: (url) =>
    url.hostname.split(".").includes("bitbucket")
      ? parseChangeRequestPath(url, /^\/([^/]+\/[^/]+)\/pull-requests\/(\d+)(?:\/|$)/u)
      : null,
  changeRequestUrl: below("pull-requests"),
});

const azure = localChangeRequestHost("azure-devops", "Azure DevOps", {
  parseChangeRequestUrl(url) {
    const link = parseChangeRequestPath(
      url,
      /^\/((?:[^/]+\/)*_git\/[^/]+)\/pullrequest\/(\d+)(?:\/|$)/u,
    );
    return link === null || !url.port ? link : { ...link, authority: url.host };
  },
  changeRequestUrl: below("pullrequest"),
  repositorySelector: (identity) =>
    identity.name ?? identity.displayName?.split("/").at(-1) ?? null,
  repositoryKeyFromRemote(key) {
    const match =
      /^(ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)\/v3\/([^/]+)\/([^/]+)\/([^/]+)$/u.exec(
        key,
      );
    if (!match) return null;
    const base =
      match[1] === "ssh.dev.azure.com"
        ? "dev.azure.com/" + match[2]
        : match[2] + ".visualstudio.com";
    return base + "/" + match[3] + "/_git/" + match[4];
  },
});

const origin = localChangeRequestHost("cursor-origin", "Cursor Origin", {
  parseChangeRequestUrl(url) {
    if (url.hostname !== "cursor.com" && url.hostname !== "www.cursor.com") return null;
    const link = parseChangeRequestPath(url, /^\/codebase\/([^/]+\/[^/]+)\/pull\/(\d+)(?:\/|$)/u);
    return (
      link && {
        ...link,
        host: "origin.cursor.com",
        repositoryUrl:
          "https://cursor.com/codebase/" + new URL(link.repositoryUrl).pathname.slice(1),
      }
    );
  },
  changeRequestUrl: (input) =>
    below("pull")({ ...input, webUrl: "https://cursor.com/codebase/" + input.repository }),
});

const tanstack = localChangeRequestHost("tanstack-source", "TanStack Source", {
  canonicalRepositoryKey(key) {
    if (!key.startsWith("source.tanstack.com/")) return null;
    return key.replace(/^(source\.tanstack\.com\/)(?:@|%40)/iu, "$1").replace(/\.private$/iu, "");
  },
  parseChangeRequestUrl(url) {
    if (url.hostname !== "source.tanstack.com") return null;
    const link = parseChangeRequestPath(url, /^\/(?:@|%40)?([^/@%]+\/[^/]+)\/pull\/(\d+)(?:\/|$)/u);
    if (link === null) return null;
    return {
      ...link,
      repository: link.repository.replace(/\.private$/iu, ""),
      repositoryUrl:
        url.origin +
        "/@" +
        new URL(link.repositoryUrl).pathname.slice(1).replace(/\.private$/iu, ""),
    };
  },
  changeRequestUrl: (input) =>
    below("pull")({
      ...input,
      webUrl: "https://source.tanstack.com/@" + input.repository.replace(/\.private$/iu, ""),
    }),
});

// Specific hosts take precedence over self-hosted GitHub and Forgejo routes.
const links = makeSourceControlDefinitionRegistry([
  gitcafe,
  tanstack,
  origin,
  azure,
  gitlab,
  github,
  forgejo,
  bitbucket,
]);

export function canonicalizeGitCafePullRequestUrl(url: string): string {
  const request = links.parseChangeRequestUrl(url);
  return request?.definition === gitcafe ? (gitcafe.changeRequestUrl(request.link) ?? url) : url;
}

// These spellings are for local Git mirrors only. Do not expose them as fetch
// capabilities on the provider registry.
export function localChangeRequestHeadRef(kind: string) {
  if (kind === github.kind || kind === tanstack.kind)
    return (number: number) => `refs/pull/${number}/head`;
  if (kind === gitlab.kind) return (number: number) => `refs/merge-requests/${number}/head`;
  return undefined;
}

export function localCompanionKind(url: string) {
  return parseGitRemoteHost(url)?.host === "source.tanstack.com" ? tanstack.kind : undefined;
}

// Parse pasted checkout commands as text. Never execute them.
export function localChangeRequestArgument(value: string): string {
  return (
    /^(?:(?:gh|cafe|fj|origin)\s+pr|glab\s+mr)\s+checkout\s+(\S+)$/iu.exec(value)?.[1] ?? value
  );
}

// Keep the default PR vocabulary without claiming a particular hosting service.
const defaultTerms = { ...UNKNOWN_SOURCE_CONTROL_CLIENT, changeRequest: github.changeRequest };

export const builtInSourceControlDefinitions: SourceControlDefinitionRegistry = {
  ...makeSourceControlDefinitionRegistry([]),
  // Only the link and local comparison methods are exposed. A local parser
  // must never appear in the provider, credential, or publishing menus.
  get: (kind) => (kind == null ? defaultTerms : links.get(kind)),
  parseChangeRequestUrl: links.parseChangeRequestUrl,
  findByChangeRequestUrl: links.findByChangeRequestUrl,
  hostLabelForChangeRequestUrl: links.hostLabelForChangeRequestUrl,
  isSameChangeRequest: links.isSameChangeRequest,
  changeRequestUrlFromReferenceAutolink: links.changeRequestUrlFromReferenceAutolink,
  canonicalRepositoryKey: links.canonicalRepositoryKey,
  findByRepositoryKey: links.findByRepositoryKey,
  repositoryKeyFromRemote: links.repositoryKeyFromRemote,
  repositorySelector: links.repositorySelector,
};
