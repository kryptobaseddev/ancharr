import { assessTopology as assessAll } from "#/lib/topology/assess";
import type { Conclusion, TopologyInput } from "#/lib/topology/types";

export type { Conclusion };
export type Assess = (input: TopologyInput) => Conclusion[];

/**
 * The one place the curator touches the topology assessment. What it could not tell is
 * information: it is never reported as a problem here, whatever its severity.
 */
export const assessTopology: Assess = (input) =>
	assessAll(input).filter(({ code }) => !/-(?:unknown|silent)$/.test(code));
