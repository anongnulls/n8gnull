import type { ReactNode } from "react";

export type Msg = string;
export type Part = string;
export type M = <T extends Msg | string | undefined>(
  message: T,
  values?: Record<string, unknown>,
) => T extends undefined ? undefined : string;

export interface GTConfig {
  readonly defaultLocale?: string;
  readonly locales?: ReadonlyArray<string>;
  readonly loadTranslations?: (locale: string) => Promise<unknown>;
  readonly [key: string]: unknown;
}

export interface MsgOptions {
  readonly id?: string;
  readonly context?: string;
  readonly comment?: string;
  readonly [key: string]: unknown;
}

export type InterpolationValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | typeof n
  | Record<string, unknown>;

export type MsgTag = {
  (strings: TemplateStringsArray, ...exprs: ReadonlyArray<InterpolationValue>): Msg;
  (text: string, options?: MsgOptions): Msg;
  (options: MsgOptions): MsgTag;
};

export type PartTag = {
  (strings: TemplateStringsArray, ...exprs: ReadonlyArray<InterpolationValue>): Part;
  (text: string, options?: MsgOptions): Part;
  (options: MsgOptions): PartTag;
};

export type GTFn = {
  (strings: TemplateStringsArray, ...exprs: ReadonlyArray<InterpolationValue>): string;
  (text: string, options?: MsgOptions | Record<string, unknown>): string;
  (options: MsgOptions): GTFn;
};

export declare const msg: MsgTag;
export declare const part: PartTag;
export declare function isMsg(value: unknown): value is Msg;
export declare function n(
  value: number | string | Record<string, number | string>,
  options?: Intl.NumberFormatOptions,
): string;
export declare function plural(
  count: number | Record<string, number>,
  branches: Record<string, Part | Msg | string>,
): Part;
export declare function ordinal(
  count: number | Record<string, number>,
  branches: Record<string, Part | Msg | string>,
): Part;
export declare function select(
  value: string | number | boolean | null | undefined | Record<string, unknown>,
  branches: Record<string, Part | Msg | string>,
): Part;

export declare const mFallback: M;
export declare const m: M;

export declare function initializeGT(config?: GTConfig): Promise<void>;
export declare function getLocale(): string;
export declare function setLocale(locale: string): Promise<void>;
export declare function onLocaleChange(listener: (locale: string) => void): () => void;
export declare function getCurrentMessages(): M | undefined;
export declare function onCurrentMessagesChange(listener: (resolver: M) => void): () => void;
export declare function getTranslationsSnapshot(locale?: string): Promise<Record<string, unknown>>;

export declare function useGT(): GTFn;
export declare function useMessages(): M;
export declare function useLocale(): string;

export declare function GTProvider(props: {
  readonly locale?: string;
  readonly children?: ReactNode;
  readonly [key: string]: unknown;
}): ReactNode;

export declare function T(props: {
  readonly id?: string;
  readonly context?: string;
  readonly comment?: string;
  readonly children?: ReactNode;
  readonly [key: string]: unknown;
}): ReactNode;

export declare function Var(props: {
  readonly name?: string;
  readonly children?: ReactNode;
  readonly [key: string]: unknown;
}): ReactNode;

export declare function Select(props: {
  readonly value?: string | number | null;
  readonly children?: ReactNode;
  readonly [key: string]: ReactNode;
}): ReactNode;
