import type { NodeServiceHub } from "@/apps/cli/services/NodeServiceHub";
import type { NodeServiceContext } from "@/apps/cli/services/NodeServiceContext";

/**
 * The application identity recorded on remotes and in diagnostics for this
 * application family. It must stay distinct from the headless host's own
 * identifier so that remotes can tell restapi devices apart from other
 * headless compositions.
 */
export const RESTAPI_APPLICATION_ID = "restapi";

export function overrideRestApiApplicationIdentity(serviceHub: NodeServiceHub<NodeServiceContext>): void {
    serviceHub.API.getAppID = () => RESTAPI_APPLICATION_ID;
}
