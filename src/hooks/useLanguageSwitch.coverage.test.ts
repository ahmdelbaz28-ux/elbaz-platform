// @vitest-environment jsdom
/**
 * Coverage tests for src/hooks/useLanguageSwitch.ts — the ONE language toggle
 * handler (owner brief 2026-12-28): switching language also moves the URL to
 * the /ar/ twin of the current page when one exists, and back to the English
 * route when leaving an /ar/ URL. Pages without an Arabic twin keep their URL.
 * react-router v7 navigate() returns a Promise that the hook deliberately does
 * not await (fire-and-forget) — these tests prove the navigation happens.
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ lang: "en" as "en" | "ar", setLang: vi.fn() }));

vi.mock("@/hooks/useTranslation", () => ({
  useTranslation: () => ({ lang: state.lang, setLang: state.setLang, t: (key: string) => key, dir: state.lang === "ar" ? "rtl" : "ltr" }),
}));

import { useLanguageSwitch } from "./useLanguageSwitch";

/** Renders the current pathname inside the router so the test can read it. */
function PathProbe() {
  return createElement("span", { "data-testid": "path" }, useLocation().pathname);
}

function mount(path: string) {
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(MemoryRouter, { initialEntries: [path] }, children, createElement(PathProbe));
  const rendered = renderHook(() => useLanguageSwitch(), { wrapper });
  const currentPath = () => document.querySelector('[data-testid="path"]')?.textContent;
  return { ...rendered, currentPath };
}

beforeEach(() => {
  state.setLang = vi.fn();
});

afterEach(() => cleanup());

describe("useLanguageSwitch — URL moves with the language", () => {
  it("switches en → ar on a page with an Arabic twin and navigates to /ar/…", () => {
    state.lang = "en";
    const { result, currentPath } = mount("/about");
    act(() => result.current());
    expect(state.setLang).toHaveBeenCalledWith("ar");
    expect(currentPath()).toBe("/ar/about");
  });

  it("switches ar → en on an /ar/ URL and navigates back to the English route", () => {
    state.lang = "ar";
    const { result, currentPath } = mount("/ar/about");
    act(() => result.current());
    expect(state.setLang).toHaveBeenCalledWith("en");
    expect(currentPath()).toBe("/about");
  });

  it("keeps the URL when the page has no Arabic twin (detail slugs)", () => {
    state.lang = "en";
    const { result, currentPath } = mount("/articles/etap-guide");
    act(() => result.current());
    expect(state.setLang).toHaveBeenCalledWith("ar");
    expect(currentPath()).toBe("/articles/etap-guide");
  });

  it("maps the home page to /ar (no trailing slash)", () => {
    state.lang = "en";
    const { result, currentPath } = mount("/");
    act(() => result.current());
    expect(currentPath()).toBe("/ar");
  });
});
