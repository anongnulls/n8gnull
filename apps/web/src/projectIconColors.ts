import type { ProjectIconColor } from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";

export const PROJECT_ICON_COLORS: ReadonlyArray<{
  readonly value: ProjectIconColor;
  readonly label: string | Msg;
  readonly className: string;
  readonly swatchClassName: string;
}> = [
  {
    value: "gray",
    label: msg({ context: "colour name, project icon colour" })`Gray`,
    className: "text-muted-foreground",
    swatchClassName: "bg-muted-foreground",
  },
  {
    value: "red",
    label: msg({ context: "colour name, project icon colour" })`Red`,
    className: "text-red-500",
    swatchClassName: "bg-red-500",
  },
  {
    value: "orange",
    label: msg({ context: "colour name, project icon colour" })`Orange`,
    className: "text-orange-500",
    swatchClassName: "bg-orange-500",
  },
  {
    value: "amber",
    label: msg({ context: "colour name, project icon colour" })`Amber`,
    className: "text-amber-500",
    swatchClassName: "bg-amber-500",
  },
  {
    value: "yellow",
    label: msg({ context: "colour name, project icon colour" })`Yellow`,
    className: "text-yellow-500",
    swatchClassName: "bg-yellow-500",
  },
  {
    value: "lime",
    label: msg({ context: "colour name, project icon colour" })`Lime`,
    className: "text-lime-500",
    swatchClassName: "bg-lime-500",
  },
  {
    value: "green",
    label: msg({ context: "colour name, project icon colour" })`Green`,
    className: "text-green-500",
    swatchClassName: "bg-green-500",
  },
  {
    value: "emerald",
    label: msg({ context: "colour name, project icon colour" })`Emerald`,
    className: "text-emerald-500",
    swatchClassName: "bg-emerald-500",
  },
  {
    value: "teal",
    label: msg({ context: "colour name, project icon colour" })`Teal`,
    className: "text-teal-500",
    swatchClassName: "bg-teal-500",
  },
  {
    value: "cyan",
    label: msg({ context: "colour name, project icon colour" })`Cyan`,
    className: "text-cyan-500",
    swatchClassName: "bg-cyan-500",
  },
  {
    value: "sky",
    label: msg({ context: "colour name, project icon colour" })`Sky`,
    className: "text-sky-500",
    swatchClassName: "bg-sky-500",
  },
  {
    value: "blue",
    label: msg({ context: "colour name, project icon colour" })`Blue`,
    className: "text-blue-500",
    swatchClassName: "bg-blue-500",
  },
  {
    value: "indigo",
    label: msg({ context: "colour name, project icon colour" })`Indigo`,
    className: "text-indigo-500",
    swatchClassName: "bg-indigo-500",
  },
  {
    value: "violet",
    label: msg({ context: "colour name, project icon colour" })`Violet`,
    className: "text-violet-500",
    swatchClassName: "bg-violet-500",
  },
  {
    value: "purple",
    label: msg({ context: "colour name, project icon colour" })`Purple`,
    className: "text-purple-500",
    swatchClassName: "bg-purple-500",
  },
  {
    value: "fuchsia",
    label: msg({ context: "colour name, project icon colour" })`Fuchsia`,
    className: "text-fuchsia-500",
    swatchClassName: "bg-fuchsia-500",
  },
  {
    value: "pink",
    label: msg({ context: "colour name, project icon colour" })`Pink`,
    className: "text-pink-500",
    swatchClassName: "bg-pink-500",
  },
  {
    value: "rose",
    label: msg({ context: "colour name, project icon colour" })`Rose`,
    className: "text-rose-500",
    swatchClassName: "bg-rose-500",
  },
];

const PROJECT_ICON_COLOR_CLASSES = Object.fromEntries(
  PROJECT_ICON_COLORS.map(({ value, className }) => [value, className]),
) as Record<ProjectIconColor, string>;

export function projectIconColorClassName(color: ProjectIconColor): string {
  return PROJECT_ICON_COLOR_CLASSES[color];
}
