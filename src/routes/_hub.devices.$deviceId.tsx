import { createFileRoute } from "@tanstack/react-router";
import { parseDeviceDetailSource } from "#/components/hub-navigation";

export const Route = createFileRoute("/_hub/devices/$deviceId")({
	ssr: false,
	validateSearch: (search) => ({
		from: parseDeviceDetailSource(search.from),
	}),
});
