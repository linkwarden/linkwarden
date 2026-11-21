export const SIMULATION_STORAGE_KEY = "linkwarden-batch-simulation";
export const SIMULATION_ALARM = "linkwarden-batch-simulation";
export const DEFAULT_SIMULATION_DELAY_SECONDS = 5;

export type SimulationItem = {
  title: string;
  url: string;
  groupName?: string;
  groupColor?: string;
  windowLabel?: string;
};
export type SimulationRequest = {
  items: SimulationItem[];
  collection: { name: string; id?: number; ownerId?: number };
  tags: { name: string; id?: number }[];
  server: string;
  delaySeconds: number;
};
export type SimulationState = SimulationRequest & {
  id: string;
  status: "running" | "complete" | "failed";
  processed: number;
  error?: string;
};
