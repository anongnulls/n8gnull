import { EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import * as DateTime from "effect/DateTime";
import { Option } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import "~/n8gnull-theme.css";
import { applyThemePalette } from "~/themePalette";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { render } from "../../../test/render";
import { FleetDetails, HealthGlyph } from "./EnvironmentsMapDetails";
import {
  buildFleetGraph,
  type FleetEnvironmentInput,
  fleetEnvironmentNodeId,
  fleetStacks,
} from "./environmentsMap.logic";

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
// One linked machine on the map, so a search can reach a node that is not this browser.
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: [
      {
        environmentId: EnvironmentId.make("desk"),
        label: "Desk",
        displayUrl: "http://localhost:12345",
        relayManaged: false,
        pinned: false,
        entry: {
          target: new PrimaryConnectionTarget({
            environmentId: EnvironmentId.make("desk"),
            label: "Desk",
            httpBaseUrl: "http://localhost:12345",
            wsBaseUrl: "ws://localhost:12345/ws",
          }),
          profile: Option.none(),
          enabled: true,
        },
        connection: { phase: "connected", error: null, traceId: null },
        refusedRouteIds: [],
        serverConfig: null,
      },
    ],
    presentationById: new Map(),
  }),
}));

const linkedAt = DateTime.makeUnsafe("2026-11-19T12:00:00.000Z");
const hubLinks: ReadonlyArray<PeerLinkSummary> = Array.from({ length: 10 }, (_, index) => ({
  environmentId: EnvironmentId.make(`vm-${index + 1}`),
  label: `vm-${index + 1}`,
  urls: [],
  access: "approval-required",
  linkedAt,
  expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
}));
const hub: FleetEnvironmentInput = {
  environmentId: EnvironmentId.make("hub"),
  label: "hub",
  machine: "server",
  phase: "connected",
  enabled: true,
  routes: [],
  activeRouteId: null,
  refusedRouteIds: [],
  offersLinks: true,
  canWriteAccess: true,
  hasLinkAddress: true,
  outgoing: { state: "loaded", links: hubLinks },
};

describe("EnvironmentsMap", () => {
  it.each(["light", "dark"] as const)(
    "keeps %s map controls and retry readable across themes",
    async (mode) => {
      const root = document.documentElement;
      const wasDark = root.classList.contains("dark");
      const graph = buildFleetGraph({
        clientLabel: "This browser",
        environments: [],
        connectMachines: [],
        now: linkedAt,
      });
      const retry = vi.fn();
      try {
        root.classList.toggle("dark", mode === "dark");
        applyThemePalette("system", mode);
        await using screen = await render(
          <section id="remote-environments">
            <ToggleGroup defaultValue={["map"]}>
              <Toggle value="map">Map</Toggle>
              <Toggle value="list">List</Toggle>
            </ToggleGroup>
            <div data-surface className="bg-background/50 text-secondary-label" />
            <div data-links className="flex items-center gap-2">
              <HealthGlyph health={{ kind: "unreachable", detail: null }} />
              <HealthGlyph health={{ kind: "failing", detail: "Not responding" }} />
              <HealthGlyph health={{ kind: "expired" }} />
            </div>
            <FleetDetails
              graph={graph}
              stacks={[]}
              environments={[]}
              connectProblem={{ message: "Offline", retry }}
              selection={null}
              found={null}
              onSelect={() => {}}
              onLinkFrom={() => {}}
              onLinkBack={() => {}}
              onToggleStack={() => {}}
              renderSavedEnvironment={() => null}
              renderConnectMachine={() => null}
              onAddEnvironment={() => {}}
            />
          </section>,
        );
        const style = (selector: string, pseudo?: string) =>
          getComputedStyle(screen.container.querySelector(selector)!, pseudo);
        const selected = '[data-slot="toggle"][data-pressed]';
        const idle = '[data-slot="toggle"]:not([data-pressed])';
        const badge = '[role="alert"] [data-fleet-mark]';
        const linkMarks = screen.container.querySelectorAll("[data-links] [data-fleet-mark]");
        const linkIcons = screen.container.querySelectorAll("[data-links] [data-fleet-icon]");
        const checkMap = () => {
          expect(linkIcons.length).toBe(3);
          for (const icon of linkIcons) expect(getComputedStyle(icon).display).toBe("none");
          expect([...linkMarks].map((mark) => mark.textContent)).toEqual(["", "!", "×"]);
          for (const mark of linkMarks) {
            expect(mark.getBoundingClientRect().width).toBeGreaterThan(0);
            if (mark instanceof SVGSVGElement) {
              expect(mark.querySelector("path")).not.toBeNull();
              expect(getComputedStyle(mark).stroke).not.toBe("none");
            } else {
              expect(getComputedStyle(mark).backgroundColor).toBe(style(badge).backgroundColor);
              expect(getComputedStyle(mark).color).toBe(style(badge).color);
            }
          }
          expect(style(selected, "::before").content).toContain("✓");
          expect(style(idle).color).toBe(style("[data-surface]").color);
          // OKLab interpolation can tint a half-transparent white canvas.
          expect(style("[data-surface]").backgroundColor).toBe(
            mode === "dark" ? "color(srgb 0 0 0 / 0.5)" : "color(srgb 1 1 1 / 0.5)",
          );
          expect(screen.container.querySelector(badge)?.textContent).toBe("!");
          expect(style(badge).display).toBe("inline-flex");
          expect(style(badge).color).toBe(getComputedStyle(root).backgroundColor);
          expect(style(badge).backgroundColor).toBe(
            mode === "dark" ? "rgb(255, 255, 255)" : "rgb(0, 0, 0)",
          );
        };
        checkMap();
        await page.getByText("List", { exact: true }).click();
        expect(screen.container.querySelector(selected)?.textContent).toBe("List");
        checkMap();
        applyThemePalette("ocean", mode);
        expect(style(selected, "::before").content).not.toContain("✓");
        expect(style(badge).display).toBe("none");
        for (const mark of linkMarks) expect(getComputedStyle(mark).display).toBe("none");
        for (const icon of linkIcons) expect(icon.getBoundingClientRect().width).toBeGreaterThan(0);
        applyThemePalette("system", mode);
        checkMap();
        await page.getByRole("button", { name: "Try again" }).click();
        expect(retry).toHaveBeenCalledOnce();
      } finally {
        root.classList.toggle("dark", wasDark);
        applyThemePalette("system");
      }
    },
  );

  it("adds a machine known only through a link as that machine, at its address", async () => {
    const vm = EnvironmentId.make("vm-1");
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      environments: [
        {
          ...hub,
          outgoing: {
            state: "loaded",
            links: [{ ...hubLinks[0]!, urls: ["https://vm.example.ts.net"] }],
          },
        },
      ],
      connectMachines: [],
      now: linkedAt,
    });
    const onAddEnvironment = vi.fn();
    await using _screen = await render(
      <FleetDetails
        graph={graph}
        stacks={fleetStacks(graph, new Set())}
        environments={[]}
        connectProblem={null}
        selection={{ kind: "node", id: fleetEnvironmentNodeId(vm) }}
        found={null}
        onSelect={() => {}}
        onLinkFrom={() => {}}
        onLinkBack={() => {}}
        onToggleStack={() => {}}
        renderSavedEnvironment={() => null}
        renderConnectMachine={() => null}
        onAddEnvironment={onAddEnvironment}
      />,
    );

    await page.getByRole("button", { name: "Add environment" }).click();

    // The pairing code goes only to an address that still answers as this machine.
    expect(onAddEnvironment).toHaveBeenCalledWith({
      environmentId: vm,
      label: "vm-1",
      host: "https://vm.example.ts.net",
    });
  });
});
