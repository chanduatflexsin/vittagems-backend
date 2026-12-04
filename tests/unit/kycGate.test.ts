import { KYCComplianceService } from "../../src/blockchain/KYCComplianceService";

const ADDR = "0x1111111111111111111111111111111111111111";

function liveService(isVerified: boolean) {
  const service = new KYCComplianceService();
  (service as any).mock = false; // exercise the live-mode gate
  const getIdentity = jest
    .spyOn(service, "getIdentity")
    .mockResolvedValue({ validUntil: "0", claimsHash: "0x", isVerified });
  const setIdentity = jest.spyOn(service, "setIdentity");
  return { service, getIdentity, setIdentity };
}

describe("KYCComplianceService.assertVerified (partner KYC gate)", () => {
  it("rejects a partner without active on-chain KYC", async () => {
    const { service } = liveService(false);
    await expect(service.assertVerified(ADDR, "destination partner")).rejects.toMatchObject({
      statusCode: 403,
      code: "KYC_VERIFICATION_REQUIRED",
    });
  });

  it("never auto-attests KYC for an unverified partner", async () => {
    const { service, setIdentity } = liveService(false);
    await service.assertVerified(ADDR).catch(() => undefined);
    expect(setIdentity).not.toHaveBeenCalled();
  });

  it("allows a partner with active on-chain KYC", async () => {
    const { service, getIdentity } = liveService(true);
    await expect(service.assertVerified(ADDR)).resolves.toBeUndefined();
    expect(getIdentity).toHaveBeenCalledWith(ADDR);
  });
});
