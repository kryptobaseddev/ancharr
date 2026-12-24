import type { Job } from "#/components/action-journal";

/** The server chooses the tools and their arguments for each step. */
export const setupSteps = [
	{
		id: "knowledge",
		title: "Seed the knowledge base",
		description:
			"Save a setup runbook with the current inventory counts and next steps. Existing entries stay intact.",
	},
	{
		id: "connections",
		title: "Review connections",
		description:
			"Check saved readings for failed connections and unhealthy devices. Add and verify providers yourself in Connections.",
	},
	{
		id: "network",
		title: "Assess the network",
		description:
			"Check the inventory for duplicate IP addresses, domains and missing hosts. This uses saved data only. DNS settings stay unchanged.",
	},
	{
		id: "config",
		title: "Check configuration",
		description:
			"Look for stale readings and differences between recorded containers and saved Docker readings.",
	},
	{
		id: "routines",
		title: "Run enabled routines",
		description:
			"Run all enabled checks once using the saved inventory and readings. The next run follows the existing interval. Review findings in Briefing.",
	},
] as const;

export type SetupStepId = (typeof setupSteps)[number]["id"];

export interface SetupStep {
	id: SetupStepId;
	title: string;
	description: string;
	job: Job | null;
}

/** Guidance is display-only. Only the accompanying job can be approved. */
export interface SetupProgress {
	steps: SetupStep[];
	guidance?: string;
}
