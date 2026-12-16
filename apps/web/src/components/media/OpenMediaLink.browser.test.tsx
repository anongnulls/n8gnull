import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { OpenMediaLink } from "./OpenMediaLink";

it.each([
  ["http://MEDIA.example:80/a b", "http://media.example/a%20b"],
  ["https://MEDIA.example:443/a/../clip", "https://media.example/clip"],
])("renders the parsed web address for %s", async (src, href) => {
  await using screen = await render(<OpenMediaLink src={src} />);
  const link = screen.container.querySelector("a");
  expect(link?.getAttribute("href")).toBe(href);
  expect(link?.target).toBe("_blank");
  expect(link?.relList.contains("noopener")).toBe(true);
  expect(link?.hasAttribute("download")).toBe(false);
});

it("offers blob URLs as local downloads", async () => {
  const src = "blob:https://media.example/clip";
  await using screen = await render(<OpenMediaLink src={src} fileName="clip.mp4" />);
  const link = screen.container.querySelector("a");
  expect(link?.getAttribute("href")).toBe(src);
  expect(link?.download).toBe("clip.mp4");
  expect(link?.hasAttribute("target")).toBe(false);
});

it.each(["javascript:void(0)", "file:///clip.mp4", "data:text/html,", "https://[", "not a URL"])(
  "does not render a link for %s",
  async (src) => {
    await using screen = await render(<OpenMediaLink src={src} />);
    expect(screen.container.querySelector("a")).toBeNull();
  },
);
