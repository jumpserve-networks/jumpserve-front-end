import { Sha256 } from '@aws-sdk/checksums/sha';
import { fromInstanceMetadata } from '@smithy/credential-provider-imds';
import { SignatureV4 } from '@smithy/signature-v4';

export class AssessmentCoordinatorRequestError extends Error {}

export function assessmentCoordinatorPost(endpoint, { credentials = fromInstanceMetadata(), fetchRequest = fetch } = {}) {
  const url = new URL(endpoint);
  const host = /^[a-z0-9]+\.execute-api\.([a-z0-9-]+)\.amazonaws\.com$/.exec(url.hostname);
  if (url.protocol !== 'https:' || !host || url.port || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/assessment-coordinator') {
    throw new Error('Set JUMPSERVE_COORDINATOR_API_URL to the assessment coordinator API output.');
  }
  const signer = new SignatureV4({ credentials, region: host[1], service: 'execute-api', sha256: Sha256 });

  return async (input, _legacyKey, timeoutMs = 30_000, { signal, retry = true } = {}) => {
    const body = JSON.stringify(input);
    const post = async () => {
      const signed = await signer.sign({
        protocol: url.protocol, hostname: url.hostname, method: 'POST', path: url.pathname, body,
        headers: { host: url.hostname, 'content-type': 'application/json' },
      });
      const timeout = AbortSignal.timeout(timeoutMs);
      return fetchRequest(url, { method: 'POST', headers: signed.headers, body, redirect: 'error',
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
    };
    let response = await post().catch(() => null);
    // Retry the same operation and lease when the reply may have been lost.
    if (retry && !signal?.aborted && (!response || response.status >= 500)) {
      response = await post().catch(() => {
        throw new AssessmentCoordinatorRequestError('Could not reach the assessment coordinator API with the EC2 role.');
      });
    }
    if (!response) throw new AssessmentCoordinatorRequestError('The coordinator API did not confirm the request.');
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new AssessmentCoordinatorRequestError(`Assessment coordinator API returned HTTP ${response.status}.`);
    return result;
  };
}
