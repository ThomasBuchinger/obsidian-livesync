/**
 * The acceptance-related fields of the core's view of the active replicator,
 * narrowed to the classifications this check needs.
 */
export interface DeviceAcceptanceView {
    readonly remoteLocked: boolean;
    readonly remoteCleaned: boolean;
    readonly remoteLockedAndDeviceNotAccepted: boolean;
    readonly tweakSettingsMismatched: boolean;
}

export interface DeviceAcceptancePort {
    /** Read the core's acceptance view, or undefined when it is unavailable. */
    view(): Promise<DeviceAcceptanceView | undefined>;
}

/**
 * Classify the remote's acceptance state for this device.
 *
 * It answers with an actionable failure message, or with undefined when the
 * remote accepts this device and its configuration matches.
 */
export async function runDeviceAcceptance(port: DeviceAcceptancePort, deviceName: string): Promise<string | undefined> {
    const view = await port.view();
    if (view === undefined) {
        return "The remote's acceptance state for this device is unknown. Let the orchestrator restart restapi, or inspect the remote's device list.";
    }
    if (view.remoteLockedAndDeviceNotAccepted) {
        return `The remote does not accept this device ('${deviceName}') yet. Accept '${deviceName}' from an existing set-up device, or resolve the remote's state, and let the orchestrator restart restapi.`;
    }
    if (view.remoteLocked) {
        return "The remote database is locked. Resolve the remote's lock on an existing set-up device, and let the orchestrator restart restapi.";
    }
    if (view.remoteCleaned) {
        return "The remote database has been cleaned. Re-run the set-up with a fresh set-up URI, and let the orchestrator restart restapi.";
    }
    if (view.tweakSettingsMismatched) {
        return "The remote's tune values do not match this device's configuration. Align the tweaks on an existing set-up device, and let the orchestrator restart restapi.";
    }
    return undefined;
}
