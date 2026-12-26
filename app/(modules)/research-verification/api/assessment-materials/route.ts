import { getGoogleUser } from "@/lib/auth";
import { claimIdPattern, githubMaterialRepository, MAX_CLARIFICATION_LENGTH, MAX_MATERIAL_CLAIMS, parseMaterialFile, parseMaterialRepository } from "@/lib/assessment-materials";
import { RepositorySnapshotError } from "@/lib/assessment-materials-github";
import { checkAssessmentText } from "@/lib/jumpserve-assessment-bundle";
import { BoundedBodyError, readBoundedBody } from "@/lib/jumpserve-mcp-oauth";
import { assessmentMaterialsAvailable, queueAssessmentWithMaterials, reserveAssessmentMaterialFile, uploadedAssessmentStartsEnabled } from "@/lib/jumpserve-mcp-store";
import { DEFAULT_EXPERIMENT_MINUTES, EXPERIMENT_TIME_ERROR, isAssessmentVisibility, isExperimentMinutes } from "@/lib/local-assessment-source";
import { isResearchId } from "@/lib/research-experiment-queue";

export const runtime = "nodejs";

function reply(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" } });
}

export async function POST(request: Request) {
  if (!uploadedAssessmentStartsEnabled()) return reply({ error: "Supporting materials are unavailable here." }, 404);
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  try {
    const owner = token && await getGoogleUser(token);
    if (!owner) return reply({ error: "Sign in with Google to provide supporting materials." }, 401);
    if (!await assessmentMaterialsAvailable()) return reply({ error: "Supporting materials are unavailable here." }, 404);
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return reply({ error: "A JSON request is required." }, 415);
    }
    const input = JSON.parse(await readBoundedBody(request, 16_384));
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        !isResearchId(input.source_id) || !isResearchId(input.assessment_id)) {
      return reply({ error: "A valid assessment is required." }, 400);
    }
    const { action, source_id: sourceId, assessment_id: assessmentId } = input;
    const file = parseMaterialFile(input.file);
    if (input.file !== undefined && !file) return reply({ error: "Choose a supporting file up to 32 MB with a simple filename." }, 400);
    if (action === "upload" && file) {
      const ticket = await reserveAssessmentMaterialFile(owner.id, sourceId, assessmentId, file);
      return ticket ? reply(ticket) : reply({ error: "Assessment not found." }, 404);
    }
    if (action !== "start") return reply({ error: "Choose a valid materials operation." }, 400);
    const visibility = input.visibility === undefined ? "private" : input.visibility;
    if (!isAssessmentVisibility(visibility)) return reply({ error: "Choose public or private assessment visibility." }, 400);
    const maxExperimentMinutes = input.max_experiment_minutes === undefined ? DEFAULT_EXPERIMENT_MINUTES : input.max_experiment_minutes;
    if (!isExperimentMinutes(maxExperimentMinutes)) return reply({ error: EXPERIMENT_TIME_ERROR }, 400);

    const repository = parseMaterialRepository(input.repository);
    if (input.repository !== undefined && !repository) {
      return reply({ error: "Use an HTTPS code link. GitHub snapshots require a full 40-character commit SHA." }, 400);
    }
    const github = repository && githubMaterialRepository(repository.url);
    if (repository && !github && !file) return reply({ error: "Attach a copy of the code for links outside GitHub." }, 400);
    const repositoryToken = input.repository_token;
    if (repositoryToken !== undefined && (!github || typeof repositoryToken !== "string" ||
        !/^(?:github_pat_|ghs_)[A-Za-z0-9_]{20,250}$/.test(repositoryToken))) {
      return reply({ error: "Use a GitHub fine-grained access token or a GitHub App installation token with Contents read access." }, 400);
    }
    const clarification = input.clarification;
    if (clarification !== undefined && (typeof clarification !== "string" || clarification.length > MAX_CLARIFICATION_LENGTH)) {
      return reply({ error: "Enter a setup clarification of up to 2,000 characters." }, 400);
    }
    try {
      if (clarification) checkAssessmentText(clarification);
    } catch {
      return reply({ error: "Keep credentials and private access URLs out of the setup clarification." }, 400);
    }
    const ids: unknown = input.claim_ids ?? [];
    if (!Array.isArray(ids) || ids.length > MAX_MATERIAL_CLAIMS || ids.some(id => typeof id !== "string" || !claimIdPattern.test(id)) ||
        new Set(ids).size !== ids.length || (ids.length > 0) !== (sourceId !== assessmentId)) {
      return reply({ error: "Select the untested or inconclusive claims to resume." }, 400);
    }
    if (!file && !repository && !clarification) return reply({ error: "Provide a code link, a file, or a setup clarification." }, 400);
    const result = await queueAssessmentWithMaterials(owner.id, sourceId, assessmentId, {
      ...(file && { file }), ...(repository && { repository }), ...(clarification && { clarification }),
    }, ids, visibility, repositoryToken, maxExperimentMinutes);
    if (!result) return reply({ error: "Assessment not found or its source PDF is unavailable." }, 404);
    if (result === "conflict") return reply({ error: "This assessment already has different inputs. Open its progress or start a new follow-up." }, 409);
    if (result === "visibility_conflict") return reply({ error: "This assessment already has a different visibility setting. Open its progress or start a new assessment." }, 409);
    if (result === "experiment_time_conflict") return reply({ error: "This assessment already has a different experiment time limit. Open it to see its progress." }, 409);
    if (result === "invalid_file") return reply({ error: "The supporting file could not be verified. Upload it again." }, 400);
    if (result === "invalid_claims") return reply({ error: "Only the selected assessment’s untested or inconclusive claims can be resumed." }, 400);
    return reply({ status: result }, 202);
  } catch (error) {
    if (error instanceof RepositorySnapshotError) return reply({ error: error.message }, 422);
    if (error instanceof BoundedBodyError) return reply({ error: "Invalid supporting materials request." }, error.status);
    if (error instanceof SyntaxError) return reply({ error: "Invalid supporting materials request." }, 400);
    return reply({ error: "JumpServe could not prepare the assessment with these inputs. Try again." }, 503);
  }
}
