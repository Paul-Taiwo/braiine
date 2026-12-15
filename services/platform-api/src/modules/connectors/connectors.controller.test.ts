import { describe, expect, it, vi } from "vitest";
import { ConnectorsController } from "./connectors.controller.js";

describe("connector OAuth callback", () => {
  it("refuses to store a source for a sign-in that started in someone else's session", async () => {
    const createConnectionFromCallback = vi.fn();
    const controller = new ConnectorsController({
      verifyState: () => ({ tenantId: "attacker-tenant", userId: "attacker", kind: "github" }),
      createConnectionFromCallback
    } as never);
    const res = { redirect: vi.fn() };

    await expect(controller.callback("github", "code", "state", {}, { sessionUser: { id: "victim" } } as never, res as never))
      .rejects.toThrow(/session/i);
    expect(createConnectionFromCallback).not.toHaveBeenCalled();
    expect(res.redirect).not.toHaveBeenCalled();
  });
});
