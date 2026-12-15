import assert from "node:assert/strict";
import { test } from "node:test";
import { getPostLoginPath, getSafeNextPath } from "../lib/auth-redirect.ts";
import { ASSESSMENTS_PATH, MY_ASSESSMENTS_PATH, LEGACY_EXACT_MODULE_ROUTES, LEGACY_MODULE_ROUTES, NEW_ASSESSMENT_PATH, PLATFORM_UPDATES_PATH, TEST_MODULES, getTestModule, getTestModuleForPath, isModuleSectionActive } from "../lib/test-modules.ts";

test("sign-in without a destination returns home", () => {
  for (const next of [null, "", "/", "/login", "/auth/callback?code=expired"]) {
    assert.equal(getPostLoginPath(next), "/");
  }
});

test("sign-in resumes the requested action or result, with the complete query", () => {
  for (const requested of [
    "/research-verification/assessment/paper-id/step/1?chat=1",
    "/research-verification/assessments?page=2&search=cubic%20vs%20bbr",
    NEW_ASSESSMENT_PATH,
  ]) {
    const chooser = new URL(getPostLoginPath(requested), "https://jumpserve.example");
    assert.equal(`${chooser.pathname}${chooser.search}`, requested);
    assert.equal(getTestModuleForPath(requested), getTestModule("research-verification"));
  }
});

test("re-authenticating from a pending module choice preserves the original destination", () => {
  const requested = "/research-ideas/ideas/idea-id?view=methods";
  const chooser = getPostLoginPath(requested);
  assert.equal(getPostLoginPath(chooser), chooser);
  assert.equal(getPostLoginPath(`/?${new URLSearchParams({ next: requested })}`), requested);
  assert.equal(getPostLoginPath("/?next=%2F"), "/");
  assert.equal(getPostLoginPath("/?next=%2F%3Fnext%3D%252Fchat"), "/");
});

test("untrusted redirect targets cannot leave the site or select a module", () => {
  for (const target of [
    "https://example.com/benchmarks", "//example.com/benchmarks", "//[", "javascript:alert(1)",
    "\\\\example.com/benchmarks", "/\\example.com/benchmarks", "benchmarks",
  ]) {
    assert.equal(getSafeNextPath(target), "/");
    assert.equal(getPostLoginPath(target), "/");
    assert.equal(getTestModuleForPath(getSafeNextPath(target)), undefined);
  }
  assert.equal(getPostLoginPath("/?next=https%3A%2F%2Fexample.com"), "/");
});

test("removed modules and their old tools have no navigation or redirect", () => {
  for (const id of ["congestion-control-emulated", "congestion-control-real-world", "ipv6-dns-study",
    "http2-compliance-study", "leo-emergency-failover", "reliable-sketch-study", "propagation-delay-study"]) {
    assert.equal(getTestModule(id), undefined);
    for (const prefix of ["", "/module", "/modules"]) {
      const path = `${prefix}/${id}`;
      assert.equal(getTestModuleForPath(path), undefined);
      assert.equal(getTestModuleForPath(`${path}/chat`), undefined);
      assert.equal(LEGACY_MODULE_ROUTES.some((route) => route.source === path || route.destination === path), false);
    }
  }
  for (const path of ["/test-lookup", "/parent-run/2352", "/aggregate-graphs", "/benchmarks",
    "/chat?parentRunId=2352", "/real-world", "/real-world-reports/job-id", "/api/parent-runs"]) {
    assert.equal(getTestModuleForPath(path), undefined);
  }
});

test("global, unavailable, external and similarly prefixed URLs have no module", () => {
  for (const path of ["/", "/login", "/api/unrelated", "/module/cdn", "/modules/cdn",
    "/research-ideas-other", "//example.com/chat"]) {
    assert.equal(getTestModuleForPath(path), undefined, path);
  }
  assert.equal(getTestModuleForPath(getSafeNextPath("/research-ideas/../login")), undefined);
});

test("paper assessments have a canonical route with direct legacy aliases", () => {
  const paperModule = getTestModule("research-verification");
  assert.equal(paperModule.sections[1].href, ASSESSMENTS_PATH);
  assert.equal(paperModule.sections[1].label, "Assessments");
  assert.equal(ASSESSMENTS_PATH, "/research-verification/assessments");
  assert.ok(isModuleSectionActive(paperModule.sections[1], ASSESSMENTS_PATH));
  for (const prefix of ["", "/module", "/modules"]) {
    for (const suffix of ["test-results", "previous-assessments"]) {
      const old = `${prefix}/research-verification/${suffix}`;
      assert.equal(LEGACY_MODULE_ROUTES.find(r => r.source === old)?.destination, ASSESSMENTS_PATH);
      assert.equal(getTestModuleForPath(old), paperModule);
    }
    assert.equal(LEGACY_EXACT_MODULE_ROUTES.some(r => r.source === `${prefix}/research-verification/assessments`), false);
  }
  assert.equal(getTestModule("research-ideas").sections[2].href, "/research-ideas/test-results");
});
test("paper upload stays on new-assessment while saved detail links resolve to assessment", () => {
  const paperModule = getTestModule("research-verification");
  assert.equal(NEW_ASSESSMENT_PATH, "/research-verification/new-assessment");
  assert.equal(paperModule.sections[0].href, NEW_ASSESSMENT_PATH);
  assert.ok(isModuleSectionActive(paperModule.sections[0], NEW_ASSESSMENT_PATH));
  assert.equal(getPostLoginPath(NEW_ASSESSMENT_PATH + "?source=paper&tag=a%26b&tag=second"), NEW_ASSESSMENT_PATH + "?source=paper&tag=a%26b&tag=second");
  for (const prefix of ["", "/module", "/modules"]) {
    const old = `${prefix}/research-verification/new-study`;
    assert.equal(LEGACY_MODULE_ROUTES.find(r => r.source === old)?.destination, NEW_ASSESSMENT_PATH);
    assert.equal(getTestModuleForPath(old), paperModule);
    for (const path of ["new-assessment", "new-study", "share"]) {
      assert.equal(LEGACY_EXACT_MODULE_ROUTES.find(r => r.source === `${prefix}/research-verification/${path}/:assessmentId`)?.destination, "/research-verification/assessment/:assessmentId");
    }
    assert.equal(LEGACY_EXACT_MODULE_ROUTES.find(r => r.source === `${prefix}/research-verification/share/:assessmentId/paper`)?.destination, "/research-verification/assessment/:assessmentId/paper");
  }
});

test("one Assessments section owns both list scopes and private assessment details", () => {
  const paperModule = getTestModule("research-verification");
  const assessments = paperModule.sections.find(s => s.label === "Assessments");
  assert.equal(paperModule.sections.some(s => s.label === "My Assessments"), false);
  assert.equal(MY_ASSESSMENTS_PATH, "/research-verification/my-assessments");
  assert.equal(isModuleSectionActive(assessments, ASSESSMENTS_PATH), true);
  assert.equal(isModuleSectionActive(assessments, MY_ASSESSMENTS_PATH), true);
  assert.equal(isModuleSectionActive(assessments, ASSESSMENTS_PATH + "/paper-id"), true);
  assert.equal(isModuleSectionActive(assessments, "/research-verification/assessment/paper-id"), false);
  assert.equal(isModuleSectionActive(paperModule.sections[0], "/research-verification/assessment/paper-id"), true);
  for (const suffix of ["workspace", "experiment-design", "design-claim"]) {
    assert.equal(isModuleSectionActive(assessments, `/research-verification/${suffix}/paper-id`), true);
  }
  assert.equal(isModuleSectionActive(assessments, ASSESSMENTS_PATH + "-archive"), false);
  assert.equal(getPostLoginPath(MY_ASSESSMENTS_PATH + "?tag=a%26b&tag=second"), MY_ASSESSMENTS_PATH + "?tag=a%26b&tag=second");
  assert.equal(LEGACY_EXACT_MODULE_ROUTES.some(r => r.source === MY_ASSESSMENTS_PATH), false);
  for (const prefix of ["", "/module", "/modules"]) {
    for (const suffix of ["workspace", "studies", ...(prefix ? ["my-assessments"] : [])]) {
      const old = prefix + "/research-verification/" + suffix;
      assert.equal(LEGACY_EXACT_MODULE_ROUTES.find(r => r.source === old)?.destination, MY_ASSESSMENTS_PATH);
      assert.equal(getTestModuleForPath(old), paperModule);
    }
  }
});

test("module overviews and every navigation section use their top-level namespace", () => {
  for (const testModule of TEST_MODULES) {
    assert.equal(testModule.href, `/${testModule.id}`);
    for (const section of testModule.sections) {
      assert.ok(section.href.startsWith(`${testModule.href}/`));
      assert.equal(getTestModuleForPath(section.href), testModule);
      for (const path of section.paths) assert.ok(path.startsWith(`${testModule.href}/`));
    }
  }
});

test("remaining detail and chat URLs preserve their module and login destination", () => {
  for (const [path, id] of [
    ["/research-verification/assessment/paper-id/step/5?chat=1", "research-verification"],
    ["/research-ideas/ideas/idea-id?view=methods", "research-ideas"],
  ]) {
    assert.equal(getTestModuleForPath(path)?.id, id);
    assert.equal(getPostLoginPath(path), path);
    assert.equal(getPostLoginPath(`/?${new URLSearchParams({ next: path })}`), path);
  }
});

test("legacy overview URLs still identify the intended module", () => {
  for (const testModule of TEST_MODULES) {
    for (const prefix of ["module", "modules"]) {
      assert.equal(getTestModuleForPath(`/${prefix}/${testModule.id}`), testModule);
      assert.equal(getTestModuleForPath(`/${prefix}/${testModule.id}/methods?view=gaps`), testModule);
    }
  }
});

test("platform update history belongs to research verification and keeps legacy links in that module", () => {
  const researchModule = getTestModule("research-verification");
  const section = researchModule.sections.find(section => section.label === "Platform Updates");
  const version = "/skills/generator/published-version";
  assert.equal(section.href, PLATFORM_UPDATES_PATH);
  assert.equal(PLATFORM_UPDATES_PATH, "/research-verification/platform-updates");
  assert.ok(isModuleSectionActive(section, PLATFORM_UPDATES_PATH + version));
  assert.equal(getTestModuleForPath("/platform-updates" + version), researchModule);
  assert.equal(getTestModuleForPath("/platform-updates"), researchModule);
  assert.equal(getTestModuleForPath("/platform-updates-other"), undefined);
});


test("legacy redirects target canonical routes without self-redirects or chains", () => {
  assert.equal(new Set(LEGACY_MODULE_ROUTES.map(route => route.source)).size, LEGACY_MODULE_ROUTES.length);
  for (const { source, destination } of LEGACY_MODULE_ROUTES) {
    assert.notEqual(source, destination);
    assert.ok(!/^\/modules?\//.test(destination));
    assert.ok(!LEGACY_MODULE_ROUTES.some(route => destination === route.source || destination.startsWith(route.source + "/")), destination);
    assert.equal(getTestModuleForPath(source), getTestModuleForPath(destination));
  }
});

test("canonical and legacy routes respect module name boundaries", () => {
  for (const testModule of TEST_MODULES) {
    for (const prefix of ["", "/module", "/modules"]) {
      assert.equal(getTestModuleForPath(`${prefix}/${testModule.id}-other`), undefined);
    }
  }
});
