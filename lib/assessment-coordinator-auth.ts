import { createPublicKey, verify } from "node:crypto";

export function verifyAssessmentCoordinatorRequest(
  headers: Headers, resource: string, body: string, now = Date.now(),
) {
  const publicKey = process.env.JUMPSERVE_COORDINATOR_SIGNING_PUBLIC_KEY;
  const timestamp = headers.get("x-jumpserve-coordinator-timestamp");
  const signature = headers.get("x-jumpserve-coordinator-signature");
  if (!publicKey || !timestamp || !/^\d{10}$/.test(timestamp) ||
      !signature || !/^[A-Za-z0-9+/]{90,104}={0,2}$/.test(signature)) return false;
  const age = Math.floor(now / 1000) - Number(timestamp);
  if (age < -15 || age > 60) return false;
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return false;
    return verify("sha256", Buffer.from(`jumpserve-assessment-coordinator-v1\n${resource}\n${timestamp}\n${body}`),
      key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}
