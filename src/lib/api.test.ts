import { afterEach, describe, expect, it, vi } from "vitest";
import { getCurrentUser } from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getCurrentUser", () => {
  it("returns the authenticated user for HTTP 200", async () => {
    const data = { user: { id: 1, email: "customer@example.test" } };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(data), { status: 200 })
      )
    );

    await expect(getCurrentUser()).resolves.toEqual(data);
  });

  it("treats HTTP 401 as logged out", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 401 }))
    );

    await expect(getCurrentUser()).resolves.toBeNull();
  });

  it.each([403, 500, 503])(
    "preserves HTTP %i as an authentication-service failure",
    async (status) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(null, { status }))
      );

      await expect(getCurrentUser()).rejects.toThrow(
        `Auth check failed with status ${status}`
      );
    }
  );

  it("propagates network errors and can recover on a later request", async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Network unavailable"))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ user: { id: 2 } }), {
          status: 200,
        })
      );
    vi.stubGlobal("fetch", fetch);

    await expect(getCurrentUser()).rejects.toThrow(
      "Network unavailable"
    );
    await expect(getCurrentUser()).resolves.toEqual({
      user: { id: 2 },
    });
  });
});
