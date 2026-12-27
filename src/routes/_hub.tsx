import { createFileRoute } from "@tanstack/react-router";
import { Hub } from "#/components/hub";

export const Route = createFileRoute("/_hub")({ component: Hub });
