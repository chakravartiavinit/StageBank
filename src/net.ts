import { existsSync } from 'node:fs';

// Inside a container, localhost is the container. Requests to the host's apps go to host.docker.internal instead.
const inDocker = process.env.STAGEBANK_IN_DOCKER === '1' || existsSync('/.dockerenv');

/** Rewrite a localhost URL for Docker. Returns the URL to use and a note for the agent when it changed. */
export function hostUrl(url: string): { url: string; note?: string } {
  if (!inDocker || !/^https?:\/\/(localhost|127\.0\.0\.1)([:/]|$)/i.test(url)) return { url };
  return {
    url: url.replace(/\/\/(localhost|127\.0\.0\.1)/i, '//host.docker.internal'),
    note: 'localhost was rewritten to host.docker.internal because Stagebank runs in Docker.',
  };
}

const SECRET_PARAM = /key|token|secret|signature|sig|password|pass|auth|session|credential/i;

/** Copy of a URL that is safe to store: user info and secret-looking query values become ***. */
export function maskUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw;
  }
  if (u.username || u.password) {
    u.username = '***';
    u.password = '';
  }
  for (const k of [...u.searchParams.keys()]) if (SECRET_PARAM.test(k)) u.searchParams.set(k, '***');
  return u.toString();
}
