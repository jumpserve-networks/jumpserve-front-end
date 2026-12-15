export const RESEARCH_WORKFLOW_MODULE_PATH = "/research-verification";
export const NEW_ASSESSMENT_PATH = `${RESEARCH_WORKFLOW_MODULE_PATH}/new-assessment`;
export const ASSESSMENTS_PATH = `${RESEARCH_WORKFLOW_MODULE_PATH}/assessments`;
export const IN_PROGRESS_ASSESSMENTS_PATH = `${RESEARCH_WORKFLOW_MODULE_PATH}/in-progress/assessments`;
export const PLATFORM_UPDATES_PATH = `${RESEARCH_WORKFLOW_MODULE_PATH}/platform-updates`;
export const SYNTHETIC_BATCH_START_PATH = `${RESEARCH_WORKFLOW_MODULE_PATH}/api/synthetic-batch/start`;
export const TRAINING_BATCH_STATUS_API_PATH = `${RESEARCH_WORKFLOW_MODULE_PATH}/api/synthetic-batch`;
export const TRAINING_BATCHES_PATH = `${RESEARCH_WORKFLOW_MODULE_PATH}/training-batches`;
export const TRAINING_BATCH_PATH = `${RESEARCH_WORKFLOW_MODULE_PATH}/training-batch`;
export const ASSESSMENT_PATH = `${RESEARCH_WORKFLOW_MODULE_PATH}/assessment`;
export const ASSESSMENT_CHAT_API_PATH = `${RESEARCH_WORKFLOW_MODULE_PATH}/api/assessment-chat`;
export const PRIVATE_ASSESSMENTS_API_PATH = `${RESEARCH_WORKFLOW_MODULE_PATH}/api/private-assessments`;
export const MY_ASSESSMENTS_PATH = `${RESEARCH_WORKFLOW_MODULE_PATH}/my-assessments`;
export const RESEARCH_IDEAS_MODULE_PATH = "/research-ideas";

// Keep saved links and old bookmarks usable after moving module pages.
const MODULE_PATHS = [RESEARCH_WORKFLOW_MODULE_PATH, RESEARCH_IDEAS_MODULE_PATH];

// Saved owner-list links open My Assessments. Exact matches keep workspace
// details on their existing routes.
export const LEGACY_EXACT_MODULE_ROUTES = [RESEARCH_WORKFLOW_MODULE_PATH, `/module${RESEARCH_WORKFLOW_MODULE_PATH}`, `/modules${RESEARCH_WORKFLOW_MODULE_PATH}`]
  .flatMap(prefix => [
    ...["workspace", "studies", ...(prefix === RESEARCH_WORKFLOW_MODULE_PATH ? [] : ["my-assessments"])]
      .map(path => ({ source: `${prefix}/${path}`, destination: MY_ASSESSMENTS_PATH })),
    ...["new-assessment", "new-study", "assessments", "studies", "share"].map(path => ({ source: `${prefix}/${path}/:assessmentId`, destination: `${ASSESSMENT_PATH}/:assessmentId` })),
    { source: `${prefix}/share/:assessmentId/paper`, destination: `${ASSESSMENT_PATH}/:assessmentId/paper` },
  ]);

export const LEGACY_MODULE_ROUTES = [
  { source: "/platform-updates", destination: PLATFORM_UPDATES_PATH },
  { source: "/experiment-queue", destination: `${RESEARCH_WORKFLOW_MODULE_PATH}/experiment-queue` },
  ...[RESEARCH_WORKFLOW_MODULE_PATH, `/module${RESEARCH_WORKFLOW_MODULE_PATH}`, `/modules${RESEARCH_WORKFLOW_MODULE_PATH}`].map(prefix => ({ source: `${prefix}/new-study`, destination: NEW_ASSESSMENT_PATH })),
  ...[RESEARCH_WORKFLOW_MODULE_PATH, `/module${RESEARCH_WORKFLOW_MODULE_PATH}`, `/modules${RESEARCH_WORKFLOW_MODULE_PATH}`].flatMap(prefix => ["previous-assessments", "test-results"].map(path => ({ source: `${prefix}/${path}`, destination: ASSESSMENTS_PATH }))),
  ...[RESEARCH_WORKFLOW_MODULE_PATH, `/module${RESEARCH_WORKFLOW_MODULE_PATH}`, `/modules${RESEARCH_WORKFLOW_MODULE_PATH}`].flatMap(prefix => [
    { source: `${prefix}/studies`, destination: ASSESSMENTS_PATH },
    { source: `${prefix}/api/studies`, destination: `${RESEARCH_WORKFLOW_MODULE_PATH}/api/assessments` },
  ]),
  // Specific pathway and tool aliases must precede the broad namespace redirects.
  ...[RESEARCH_WORKFLOW_MODULE_PATH, `/module${RESEARCH_WORKFLOW_MODULE_PATH}`, `/modules${RESEARCH_WORKFLOW_MODULE_PATH}`].flatMap((prefix) => [
    { source: `${prefix}/new-idea`, destination: `${RESEARCH_IDEAS_MODULE_PATH}/new-idea` },
    { source: `${prefix}/ideas`, destination: `${RESEARCH_IDEAS_MODULE_PATH}/ideas` },
  ]),
  ...MODULE_PATHS.flatMap((destination) => [
    { source: `/module${destination}`, destination },
    { source: `/modules${destination}`, destination },
  ]),
];

export type TestModuleSection = {
  href: string;
  label: string;
  description: string;
  paths: readonly string[];
  descendantPaths?: readonly string[];
};

export type TestModule = {
  id: string;
  name: string;
  description: string;
  status: "available" | "coming-soon";
  href: string;
  sections: readonly TestModuleSection[];
};

export const RESEARCH_VERIFICATION_MODULE = {
  id: "research-verification", name: "Verify Existing Claims",
  description: "Assess claims in academic papers with versioned sources, documented protocols, recorded measurements and clear evidence gaps.",
  status: "available", href: RESEARCH_WORKFLOW_MODULE_PATH,
  sections: [
    { href: NEW_ASSESSMENT_PATH, label: "Assess a Paper", description: "Assess a paper locally in Claude Code or Codex and share selected results on JumpServe.", paths: [NEW_ASSESSMENT_PATH, ASSESSMENT_PATH] },
    { href: ASSESSMENTS_PATH, label: "Assessments", description: "Browse submitted paper assessments, recorded progress and evidence.", paths: [ASSESSMENTS_PATH, MY_ASSESSMENTS_PATH, IN_PROGRESS_ASSESSMENTS_PATH, `${RESEARCH_WORKFLOW_MODULE_PATH}/workspace`, `${RESEARCH_WORKFLOW_MODULE_PATH}/experiment-design`, `${RESEARCH_WORKFLOW_MODULE_PATH}/design-claim`] },
    { href: TRAINING_BATCHES_PATH, label: "Training Batches", description: "Start and monitor synthetic paper assessments.", paths: [TRAINING_BATCHES_PATH], descendantPaths: [TRAINING_BATCH_PATH] },
    { href: PLATFORM_UPDATES_PATH, label: "Platform Updates", description: "Browse published revisions of the Generator, Verifier, and Coach instructions.", paths: [PLATFORM_UPDATES_PATH] },
    { href: `${RESEARCH_WORKFLOW_MODULE_PATH}/methods`, label: "Verification Methods", description: "Choose appropriate checks and understand validation criteria.", paths: [`${RESEARCH_WORKFLOW_MODULE_PATH}/methods`] },
  ],
} as const satisfies TestModule;

export const RESEARCH_IDEAS_MODULE = {
  id: "research-ideas", name: "Develop a New Idea",
  description: "Develop a research hypothesis, refine a research plan with the AI guide, and run experiments with preserved methods and measurements.",
  status: "available", href: RESEARCH_IDEAS_MODULE_PATH,
  sections: [
    { href: `${RESEARCH_IDEAS_MODULE_PATH}/new-idea`, label: "Develop an Idea", description: "Start with a question or research hypothesis and plan an experiment.", paths: [`${RESEARCH_IDEAS_MODULE_PATH}/new-idea`, `${RESEARCH_IDEAS_MODULE_PATH}/ideas`] },
    { href: `${RESEARCH_IDEAS_MODULE_PATH}/workspace`, label: "My Ideas", description: "Resume your saved plans, reviews and experiment evidence.", paths: [`${RESEARCH_IDEAS_MODULE_PATH}/workspace`] },
    { href: `${RESEARCH_IDEAS_MODULE_PATH}/test-results`, label: "Experiment Results", description: "Read recorded experiment results and their evidence limits.", paths: [`${RESEARCH_IDEAS_MODULE_PATH}/test-results`, `${RESEARCH_IDEAS_MODULE_PATH}/studies`] },
    { href: `${RESEARCH_IDEAS_MODULE_PATH}/methods`, label: "Idea Development Methods", description: "Understand planning, fresh reviews, protocol readiness and experiment execution.", paths: [`${RESEARCH_IDEAS_MODULE_PATH}/methods`] },
  ],
} as const satisfies TestModule;

export const TEST_MODULES: readonly TestModule[] = [
  RESEARCH_VERIFICATION_MODULE,
  RESEARCH_IDEAS_MODULE,
];

export function getTestModule(id: string) {
  return TEST_MODULES.find((module) => module.id === id);
}

export function isModuleSectionActive(section: TestModuleSection, pathname: string) {
  return pathname === section.href || section.paths.some((path) => pathname === path || pathname.startsWith(`${path}/`)) || section.descendantPaths?.some(path => pathname.startsWith(`${path}/`)) === true;
}

// Resolve legacy next destinations as well as canonical module routes.
export function getTestModuleForPath(path: string) {
  if (!path.startsWith("/") || path.startsWith("//") || /[\\\s]/.test(path)) return undefined;
  let pathname = path.split(/[?#]/, 1)[0];
  const legacy = LEGACY_EXACT_MODULE_ROUTES.find(({ source }) => pathname === source) ?? LEGACY_MODULE_ROUTES.find(({ source }) => pathname === source || pathname.startsWith(`${source}/`));
  if (legacy) pathname = legacy.destination + pathname.slice(legacy.source.length);
  return TEST_MODULES.find(
    (module) => module.status === "available" && (
      pathname === module.href ||
      pathname.startsWith(`${module.href}/`) ||
      module.sections.some((section) => isModuleSectionActive(section, pathname))
    ),
  );
}
