import { describe, expect, it, vi } from "vitest";
import { runDeviceAcceptance, type DeviceAcceptancePort, type DeviceAcceptanceView } from "./deviceAcceptance";

type ControlledPort = DeviceAcceptancePort & {
    view: ReturnType<typeof vi.fn>;
};

function makePort(view: DeviceAcceptanceView | undefined): ControlledPort {
    return { view: vi.fn(async () => view) } as ControlledPort;
}

const DEVICE_NAME = "restapi-unit-device";

const ACCEPTED: DeviceAcceptanceView = {
    remoteLocked: false,
    remoteCleaned: false,
    remoteLockedAndDeviceNotAccepted: false,
    tweakSettingsMismatched: false,
};

describe("runDeviceAcceptance", () => {
    it("accepts a remote which accepts this device and matches its configuration", async () => {
        const port = makePort(ACCEPTED);
        const outcome = await runDeviceAcceptance(port, DEVICE_NAME);
        expect(outcome).toBeUndefined();
    });

    it("refuses when the acceptance state is unknown", async () => {
        const port = makePort(undefined);
        const outcome = await runDeviceAcceptance(port, DEVICE_NAME);
        expect(outcome).toContain("acceptance state for this device is unknown");
    });

    it("refuses when the locked remote does not accept this device, naming the device", async () => {
        const port = makePort({ ...ACCEPTED, remoteLocked: true, remoteLockedAndDeviceNotAccepted: true });
        const outcome = await runDeviceAcceptance(port, DEVICE_NAME);
        expect(outcome).toContain(DEVICE_NAME);
        expect(outcome).toContain("does not accept this device");
    });

    it("refuses a locked remote which has accepted this device", async () => {
        const port = makePort({ ...ACCEPTED, remoteLocked: true });
        const outcome = await runDeviceAcceptance(port, DEVICE_NAME);
        expect(outcome).toContain("locked");
        expect(outcome).not.toContain("does not accept this device");
    });

    it("refuses a cleaned remote", async () => {
        const port = makePort({ ...ACCEPTED, remoteCleaned: true });
        const outcome = await runDeviceAcceptance(port, DEVICE_NAME);
        expect(outcome).toContain("cleaned");
        expect(outcome).toContain("fresh set-up URI");
    });

    it("refuses a remote whose tune values do not match", async () => {
        const port = makePort({ ...ACCEPTED, tweakSettingsMismatched: true });
        const outcome = await runDeviceAcceptance(port, DEVICE_NAME);
        expect(outcome).toContain("tune values do not match");
    });

    it("prefers the device-acceptance refusal over the lock classification", async () => {
        const port = makePort({ ...ACCEPTED, remoteLocked: true, remoteLockedAndDeviceNotAccepted: true });
        const outcome = await runDeviceAcceptance(port, DEVICE_NAME);
        expect(outcome).toContain("does not accept this device");
        expect(outcome).not.toContain("Resolve the remote's lock");
    });

    it("prefers the cleaned-remote refusal over a tune mismatch", async () => {
        const port = makePort({ ...ACCEPTED, remoteCleaned: true, tweakSettingsMismatched: true });
        const outcome = await runDeviceAcceptance(port, DEVICE_NAME);
        expect(outcome).toContain("cleaned");
    });
});
