export const EMULATED_MODULE_PATH = "/congestion-control-emulated";
export const REAL_WORLD_MODULE_PATH = "/congestion-control-real-world";
export const DELAY_STUDY_MODULE_PATH = "/propagation-delay-study";
export const LEO_STUDY_MODULE_PATH = "/leo-emergency-failover";
export const HTTP2_STUDY_MODULE_PATH = "/http2-compliance-study";
export const IPV6_STUDY_MODULE_PATH = "/ipv6-dns-study";
export const RELIABLE_STUDY_MODULE_PATH = "/reliable-sketch-study";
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
const MODULE_PATHS = [EMULATED_MODULE_PATH, REAL_WORLD_MODULE_PATH, DELAY_STUDY_MODULE_PATH,
  LEO_STUDY_MODULE_PATH, HTTP2_STUDY_MODULE_PATH, IPV6_STUDY_MODULE_PATH,
  RELIABLE_STUDY_MODULE_PATH, RESEARCH_WORKFLOW_MODULE_PATH, RESEARCH_IDEAS_MODULE_PATH];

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
  ...["test-lookup", "parent-run", "aggregate-graphs", "benchmarks", "chat", "api/parent-runs"].map((path) => ({
    source: `/${path}`, destination: `${EMULATED_MODULE_PATH}/${path}`,
  })),
  ...["", REAL_WORLD_MODULE_PATH, `/module${REAL_WORLD_MODULE_PATH}`, `/modules${REAL_WORLD_MODULE_PATH}`].flatMap((prefix) => [
    { source: `${prefix}/real-world`, destination: `${REAL_WORLD_MODULE_PATH}/run-a-test` },
    { source: `${prefix}/real-world-reports`, destination: `${REAL_WORLD_MODULE_PATH}/test-results` },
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

export const EMULATED_TESTS_MODULE = {
  id: "congestion-control-emulated",
  name: "Congestion Control Emulated Tests",
  description:
    "Run controlled network experiments and compare congestion control algorithms, throughput, latency, and fairness.",
  status: "available",
  href: EMULATED_MODULE_PATH,
  sections: [
    {
      href: `${EMULATED_MODULE_PATH}/test-lookup`,
      label: "Test Lookup",
      description: "Search individual tests and inspect their run details.",
      paths: [`${EMULATED_MODULE_PATH}/test-lookup`, `${EMULATED_MODULE_PATH}/parent-run`],
    },
    {
      href: `${EMULATED_MODULE_PATH}/aggregate-graphs`,
      label: "Aggregate Graphs",
      description: "Compare emulation metrics across groups of runs.",
      paths: [`${EMULATED_MODULE_PATH}/aggregate-graphs`],
    },
    {
      href: `${EMULATED_MODULE_PATH}/benchmarks`,
      label: "Benchmark History",
      description: "Browse recorded benchmarks; new experiments run locally.",
      paths: [`${EMULATED_MODULE_PATH}/benchmarks`],
    },
    {
      href: `${EMULATED_MODULE_PATH}/chat`,
      label: "Chat with AI",
      description: "Query experiment results and discuss congestion control behavior.",
      paths: [`${EMULATED_MODULE_PATH}/chat`],
    },
  ],
} as const satisfies TestModule;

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
  EMULATED_TESTS_MODULE,
  RESEARCH_VERIFICATION_MODULE,
  RESEARCH_IDEAS_MODULE,
  {
    id: "ipv6-dns-study", name: "IPv6 DNS Study",
    description: "Assess historical DNS over IPv6 measurements, released-code discrepancies, standards wording and evidence limits.",
    status: "available", href: IPV6_STUDY_MODULE_PATH,
    sections: [
      { href: `${IPV6_STUDY_MODULE_PATH}/test-results`, label: "Test Results", description: "Compare archived DNS configurations with published values and coverage.", paths: [`${IPV6_STUDY_MODULE_PATH}/test-results`] },
      { href: `${IPV6_STUDY_MODULE_PATH}/methods`, label: "Methods & Claims", description: "Inspect frozen protocols, controls, discrepancies and limitations.", paths: [`${IPV6_STUDY_MODULE_PATH}/methods`] },
      { href: `${IPV6_STUDY_MODULE_PATH}/literature`, label: "Literature", description: "Inspect direct sources, byte hashes, retrieval attempts and review gaps.", paths: [`${IPV6_STUDY_MODULE_PATH}/literature`] },
      { href: `${IPV6_STUDY_MODULE_PATH}/chat`, label: "Chat with AI", description: "Discuss saved DNS evidence with module-specific read-only tools.", paths: [`${IPV6_STUDY_MODULE_PATH}/chat`] },
    ],
  },
  {
    id: "reliable-sketch-study",
    name: "ReliableSketch Study",
    description: "Assess stream-counting bounds, released CPU behavior, memory accounting, source coverage, and limits of the IMC 2025 reproduction.",
    status: "available",
    href: RELIABLE_STUDY_MODULE_PATH,
    sections: [
      { href: `${RELIABLE_STUDY_MODULE_PATH}/test-results`, label: "Test Results", description: "Compare matched CPU configurations and separate published values from new synthetic measurements.", paths: [`${RELIABLE_STUDY_MODULE_PATH}/test-results`] },
      { href: `${RELIABLE_STUDY_MODULE_PATH}/methods`, label: "Methods & Claims", description: "Inspect frozen protocols, correctness controls, coverage and release limitations.", paths: [`${RELIABLE_STUDY_MODULE_PATH}/methods`] },
      { href: `${RELIABLE_STUDY_MODULE_PATH}/literature`, label: "Literature", description: "Review direct sources, hashes, access attempts and explicit reading gaps.", paths: [`${RELIABLE_STUDY_MODULE_PATH}/literature`] },
      { href: `${RELIABLE_STUDY_MODULE_PATH}/chat`, label: "Chat with AI", description: "Discuss recorded counting evidence with module-specific read-only research tools.", paths: [`${RELIABLE_STUDY_MODULE_PATH}/chat`] },
    ],
  },
  {
    id: "http2-compliance-study",
    name: "HTTP/2 Compliance Study",
    description: "Assess archived protocol measurements, reproduce published counts, and inspect discrepancies, source coverage and independent framing controls.",
    status: "available",
    href: HTTP2_STUDY_MODULE_PATH,
    sections: [
      { href: `${HTTP2_STUDY_MODULE_PATH}/test-results`, label: "Test Results", description: "Compare published results, original classification and evidence-preserving sensitivity.", paths: [`${HTTP2_STUDY_MODULE_PATH}/test-results`] },
      { href: `${HTTP2_STUDY_MODULE_PATH}/methods`, label: "Methods & Claims", description: "Read frozen protocols, validation and claim coverage.", paths: [`${HTTP2_STUDY_MODULE_PATH}/methods`] },
      { href: `${HTTP2_STUDY_MODULE_PATH}/literature`, label: "Literature", description: "Inspect direct references, retrieved versions, hashes and review gaps.", paths: [`${HTTP2_STUDY_MODULE_PATH}/literature`] },
      { href: `${HTTP2_STUDY_MODULE_PATH}/chat`, label: "Chat with AI", description: "Discuss saved HTTP/2 evidence with source and analysis provenance.", paths: [`${HTTP2_STUDY_MODULE_PATH}/chat`] },
    ],
  },
  {
    id: "leo-emergency-failover",
    name: "LEO Emergency Failover Study",
    description: "Reproduce national satellite failover capacity estimates and inspect model discrepancies, placement policies, and source evidence.",
    status: "available",
    href: LEO_STUDY_MODULE_PATH,
    sections: [
      { href: `${LEO_STUDY_MODULE_PATH}/test-results`, label: "Test Results", description: "Compare the paper with recorded capacity simulations and sensitivity experiments.", paths: [`${LEO_STUDY_MODULE_PATH}/test-results`] },
      { href: `${LEO_STUDY_MODULE_PATH}/methods`, label: "Methods & Claims", description: "Inspect the protocol, artifact corrections, and limits of the reproduction.", paths: [`${LEO_STUDY_MODULE_PATH}/methods`] },
      { href: `${LEO_STUDY_MODULE_PATH}/literature`, label: "Literature", description: "Review cited sources, retrieval coverage, and reading notes.", paths: [`${LEO_STUDY_MODULE_PATH}/literature`] },
      { href: `${LEO_STUDY_MODULE_PATH}/chat`, label: "Chat with AI", description: "Discuss saved simulation results and the evidence behind each claim.", paths: [`${LEO_STUDY_MODULE_PATH}/chat`] },
    ],
  },
  {
    id: "propagation-delay-study",
    name: "Propagation Delay Study",
    description: "Assess the NINeS 2026 delay-equalization paper using balanced experiments, matched repetitions, and recorded evidence.",
    status: "available",
    href: DELAY_STUDY_MODULE_PATH,
    sections: [
      { href: `${DELAY_STUDY_MODULE_PATH}/test-results`, label: "Test Results", description: "Inspect delay sensitivity, confidence intervals, and throughput across matched configurations.", paths: [`${DELAY_STUDY_MODULE_PATH}/test-results`] },
      { href: `${DELAY_STUDY_MODULE_PATH}/methods`, label: "Methods & Claims", description: "Read the frozen protocol and the scope of each replication claim.", paths: [`${DELAY_STUDY_MODULE_PATH}/methods`] },
      { href: `${DELAY_STUDY_MODULE_PATH}/literature`, label: "Literature", description: "Review the paper's bibliography, source versions, and reading status.", paths: [`${DELAY_STUDY_MODULE_PATH}/literature`] },
    ],
  },
  {
    id: "congestion-control-real-world",
    name: "Congestion Control Real World Tests",
    description:
      "Measure congestion control across AWS network paths using a server, a shared bottleneck, and independently placed receivers.",
    status: "available",
    href: REAL_WORLD_MODULE_PATH,
    sections: [
      { href: `${REAL_WORLD_MODULE_PATH}/run-a-test`, label: "Local Experiments", description: "Read about local execution and browse historical cloud measurements.", paths: [`${REAL_WORLD_MODULE_PATH}/run-a-test`] },
      { href: `${REAL_WORLD_MODULE_PATH}/test-results`, label: "Test Results", description: "Explore shared measurements and compare matched configurations with replication counts and confidence intervals.", paths: [`${REAL_WORLD_MODULE_PATH}/test-results`] },
      { href: `${REAL_WORLD_MODULE_PATH}/chat`, label: "Chat with AI", description: "Ask about recorded EC2 test results, measurement quality, and matched comparisons.", paths: [`${REAL_WORLD_MODULE_PATH}/chat`] },
    ],
  },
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
