// n8gnull removes upstream T3 GitHub star prompt and canvas-confetti dependency.
export function startGitHubStarPromptSync(): () => void {
  return () => {};
}

export function recordPromptSent(_envId?: unknown): void {}

export function GitHubStarPrompt(): null {
  return null;
}

export default GitHubStarPrompt;
