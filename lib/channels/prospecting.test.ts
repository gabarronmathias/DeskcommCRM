import { describe, expect, it } from "vitest";
import { CHANNEL_PROVIDER_META, CHANNEL_PROVIDER_WAHA } from "./capabilities";
import { contactSourceMetadataWithChannelLid, isReachoutTimelock, prospectingTransport } from "./prospecting";

describe("transporte de prospecção", () => {
  it("preserva o reconhecimento de restrição temporária", () => {
    expect(isReachoutTimelock("HTTP 463")).toBe(true);
    expect(isReachoutTimelock("reachout timelock")).toBe(true);
    expect(isReachoutTimelock("HTTP 403")).toBe(false);
    expect(isReachoutTimelock("14630")).toBe(false);
  });
  it("só oferece a verificação específica ao transporte correspondente", () => {
    expect(prospectingTransport({ provider: CHANNEL_PROVIDER_META })).toBeNull();
    expect(prospectingTransport({ provider: CHANNEL_PROVIDER_WAHA, waha_session_name: "sessao" })?.sessionRef).toBe("sessao");
  });
  it("mantém o contrato de metadados existente", () => {
    expect(contactSourceMetadataWithChannelLid({ source: "import" }, "123")).toEqual({ source: "import", waha_lid: "123@lid" });
    expect(contactSourceMetadataWithChannelLid({ source: "import", waha_lid: "old" }, null)).toEqual({ source: "import" });
  });
});
