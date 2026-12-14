import { describe, expect, it } from "vite-plus/test";

import { resolveWindowTitle } from "./branding.logic";

describe.each([true, false])("window titles (desktop %s)", (desktop) => {
  const view = { appDisplayName: "Editor", projectTitle: "Project", threadTitle: "Thread", desktop };

  it("uses the app title only when there is no active project or thread", () => {
    expect(resolveWindowTitle(view)).toBe("Project / Thread");
    expect(resolveWindowTitle({ ...view, threadTitle: " " })).toBe("Project");
    expect(resolveWindowTitle({ ...view, projectTitle: null })).toBe("Thread");
    expect(resolveWindowTitle({ ...view, projectTitle: null, threadTitle: null })).toBe("Editor");
  });

  it("announces status before the active thread and project", () => {
    const screenReader = { threadStatus: "Working" };
    expect(resolveWindowTitle({ ...view, screenReader })).toBe("Working: Thread - Project");
    expect(resolveWindowTitle({ ...view, threadTitle: null, screenReader })).toBe("Working: Project");
  });
});
