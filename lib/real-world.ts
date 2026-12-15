export const REAL_WORLD_CCAS = ["cubic", "bbr", "reno"] as const;
export const REAL_WORLD_INSTANCE_TYPES = ["t3.small", "t3.medium", "t3.large"] as const;
const REAL_WORLD_DEFAULT_INSTANCE_TYPE = "t3.medium";
export type Placement = { region: string; zone_id: string; instance_type: string };
export type PlacementUpdate = Placement | ((current: Placement) => Placement);
export type AwsRegion = { region: string; enabled: boolean; opt_in_status: string };
export type AwsZone = { zone_id: string; name: string; type: string; available: boolean; reason: string | null; instance_types: string[] };
export type RealWorldConfig = {
  server: Placement; bottleneck: Placement; receivers: Placement[];
  cca: typeof REAL_WORLD_CCAS[number]; duration_seconds: number; rate_mbit: number; buffer_kbytes: number; notes: string;
};
export const emptyPlacement = (): Placement => ({ region: "", zone_id: "", instance_type: REAL_WORLD_DEFAULT_INSTANCE_TYPE });
function isRealWorldInstanceType(instanceType: string): boolean {
  return REAL_WORLD_INSTANCE_TYPES.some((allowed) => allowed === instanceType);
}
export function isRealWorldZoneAvailable(zone: AwsZone, instanceType: string = REAL_WORLD_DEFAULT_INSTANCE_TYPE): boolean {
  return zone.available && isRealWorldInstanceType(instanceType) && zone.instance_types.includes(instanceType);
}
export function placementWithInstanceType(value: Placement, instanceType: string, zones: AwsZone[]): Placement {
  if (!isRealWorldInstanceType(instanceType) || instanceType === value.instance_type) return value;
  const keepZone = zones.some((zone) => zone.zone_id === value.zone_id && isRealWorldZoneAvailable(zone, instanceType));
  return { ...value, instance_type: instanceType, zone_id: keepZone ? value.zone_id : "" };
}
export function placementInRegion(value: Placement, region: string, regions: AwsRegion[]): Placement {
  if (region === value.region || !regions.some((item) => item.region === region && item.enabled)) return value;
  return { ...value, region, zone_id: "" };
}
export function placementWithAvailableZone(value: Placement, region: string, zones: AwsZone[], sample: number): Placement {
  if (!region || value.region !== region) return value;
  const available = zones.filter((zone) => isRealWorldZoneAvailable(zone, value.instance_type));
  if (available.some((zone) => zone.zone_id === value.zone_id)) return value;
  const zone_id = available[Math.floor(sample * available.length)]?.zone_id ?? "";
  return zone_id === value.zone_id ? value : { ...value, zone_id };
}
export function updateRealWorldPlacement(config: RealWorldConfig, machine: "server" | "bottleneck" | number, update: PlacementUpdate): RealWorldConfig {
  const current = typeof machine === "number" ? config.receivers[machine] : config[machine];
  if (!current) return config;
  const next = typeof update === "function" ? update(current) : update;
  if (next === current) return config;
  return typeof machine === "number"
    ? { ...config, receivers: config.receivers.map((receiver, index) => index === machine ? next : receiver) }
    : { ...config, [machine]: next };
}
