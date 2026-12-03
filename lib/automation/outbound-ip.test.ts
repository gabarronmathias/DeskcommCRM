import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as DnsPromises from "node:dns/promises";

const dnsMock = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof DnsPromises>();
  return {
    ...actual,
    lookup: dnsMock.lookup,
    default: { ...actual, lookup: dnsMock.lookup },
  };
});

import { assertDestinoResolvidoSeguro, ipEhEspecial } from "./outbound-ip";

describe("guard de destino após resolução DNS", () => {
  beforeEach(() => dnsMock.lookup.mockReset());

  it("aceita hostname cujo resultado é exclusivamente público", async () => {
    dnsMock.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    await expect(assertDestinoResolvidoSeguro("media.example.test")).resolves.toBeUndefined();
    expect(dnsMock.lookup).toHaveBeenCalledWith("media.example.test", { all: true });
  });

  it("recusa hostname que resolva para qualquer IP privado", async () => {
    dnsMock.lookup.mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ]);
    await expect(assertDestinoResolvidoSeguro("rebind.example.test")).rejects.toThrow("unsafe_url:private_ip");
  });

  it("falha fechado quando a resolução DNS falha ou não retorna endereços", async () => {
    dnsMock.lookup.mockRejectedValueOnce(new Error("temporary resolver failure"));
    await expect(assertDestinoResolvidoSeguro("missing.example.test")).rejects.toThrow("unsafe_url:dns_failed");

    dnsMock.lookup.mockResolvedValueOnce([]);
    await expect(assertDestinoResolvidoSeguro("empty.example.test")).rejects.toThrow("unsafe_url:dns_empty");
  });

  it("julga IPs literais sem DNS", async () => {
    await expect(assertDestinoResolvidoSeguro("93.184.216.34")).resolves.toBeUndefined();
    await expect(assertDestinoResolvidoSeguro("127.0.0.1")).rejects.toThrow("unsafe_url:private_ip");
    expect(dnsMock.lookup).not.toHaveBeenCalled();
    expect(ipEhEspecial("10.0.0.5")).toBe(true);
  });
});
