export const SKILL_ROLES = ["generator", "verifier", "coach"] as const;
export type SkillRole = typeof SKILL_ROLES[number];

export const SKILL_LABELS: Record<SkillRole, string> = {
  generator: "Generator",
  verifier: "Verifier",
  coach: "Coach",
};

export type PublishedSkillInstructions = {
  role: SkillRole;
  version_id: string;
  version_number?: number;
  sha256: string;
  instructions: string;
};

export type SkillInstructionRevision = {
  role: SkillRole;
  version_id: string;
  version_number: number;
  first_published_at: string;
  last_published_at: string;
  active: boolean;
};

export function isSkillRole(role: unknown): role is SkillRole {
  return SKILL_ROLES.some(value => value === role);
}
