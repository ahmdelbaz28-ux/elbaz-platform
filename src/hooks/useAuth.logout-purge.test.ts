// @vitest-environment jsdom
/**
 * useAuth logout — the bell-history purge contract (owner directive
 * 2026-12-09): the identity is ending, so EVERY notification-history key on
 * the device (legacy shared key + all per-identity keys) must die with the
 * session, exactly like the chat-history purge it mirrors. Unrelated
 * localStorage keys must survive.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mutateAsync = vi.fn(async () => undefined);
const invalidate = vi.fn(async () => undefined);

vi.mock("@/providers/trpc", () => ({
  trpc: {
    useUtils: () => ({ invalidate }),
    auth: {
      me: { useQuery: () => ({ data: undefined, isLoading: false, error: null, refetch: vi.fn() }) },
      sessionProbe: {
        useQuery: () => ({ data: { authenticated: false }, isSuccess: true, isError: false }),
      },
      logout: {
        useMutation: (_opts?: unknown) => ({ mutateAsync, isPending: false }),
      },
    },
  },
}));

import { useAuth } from "@/hooks/useAuth";
import {
  LEGACY_NOTIFICATION_HISTORY_KEY,
  NOTIFICATION_HISTORY_KEY_PREFIX,
} from "@/lib/notification-history";

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`, JSON.stringify({ v: 1, items: [{}] }));
  localStorage.setItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}42`, JSON.stringify({ v: 1, items: [{}] }));
  localStorage.setItem(LEGACY_NOTIFICATION_HISTORY_KEY, JSON.stringify([{}]));
  localStorage.setItem("elbaz_chat_history:u7", JSON.stringify([]));
  localStorage.setItem("unrelated-app-key", "keep-me");
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});

function renderUseAuth() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderHook(() => useAuth(), {
    wrapper: ({ children }) =>
      createElement(
        QueryClientProvider,
        { client },
        createElement(MemoryRouter, { initialEntries: ["/dashboard"], children }),
      ),
  });
}

describe("useAuth.logout — bell history purge contract", () => {
  it("purges every notification-history key (legacy + per-identity) on logout", async () => {
    const { result } = renderUseAuth();
    await act(async () => {
      await result.current.logout();
    });
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(LEGACY_NOTIFICATION_HISTORY_KEY)).toBeNull();
    expect(localStorage.getItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`)).toBeNull();
    expect(localStorage.getItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}42`)).toBeNull();
    // same contract as the chat-history purge — unrelated keys survive
    expect(localStorage.getItem("unrelated-app-key")).toBe("keep-me");
  });

  it("purges even when the server logout call fails (local identity must still end)", async () => {
    mutateAsync.mockRejectedValueOnce(new Error("network down"));
    const { result } = renderUseAuth();
    await act(async () => {
      await result.current.logout();
    });
    expect(localStorage.getItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`)).toBeNull();
    expect(localStorage.getItem(LEGACY_NOTIFICATION_HISTORY_KEY)).toBeNull();
  });
});
