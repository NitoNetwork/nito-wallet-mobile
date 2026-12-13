import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const signers = fileURLToPath(new URL('../.github/mobile-release-signers', import.meta.url));
const verification = [
  '-c', 'gpg.format=ssh',
  '-c', 'gpg.openpgp.program=false',
  '-c', 'gpg.x509.program=false',
  '-c', 'gpg.minTrustLevel=fully',
  '-c', `gpg.ssh.allowedSignersFile=${signers}`,
];
const version = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const objectId = /^[a-f0-9]{40}$/;

export function resolveSignedRelease(git, ref, sha) {
  if (!objectId.test(sha) || (ref !== 'refs/heads/main' && !ref?.startsWith('refs/tags/'))) {
    throw new Error('Dispatch from main or the latest signed release tag.');
  }
  const tags = git(
    'for-each-ref', '--merged=refs/remotes/origin/main', '--sort=-version:refname',
    '--format=%(refname:strip=2) %(objecttype) %(tag) %(*objecttype) %(*objectname)',
    'refs/tags/[0-9]*',
  );
  for (const row of tags.split('\n')) {
    const [tag, type, signedName, targetType, commit] = row.split(' ');
    // Reject lightweight tags, aliases of signed objects and indirect targets.
    if (!version.test(tag) || type !== 'tag' || signedName !== tag ||
        targetType !== 'commit' || !objectId.test(commit)) continue;
    try {
      git(...verification, 'verify-tag', 'refs/tags/' + tag);
    } catch {
      continue;
    }

    // Once a trusted release is found, never fall back to an older version.
    git(...verification, 'verify-commit', commit);
    if (JSON.parse(git('show', commit + ':package.json')).version !== tag) {
      throw new Error('Signed tag and package version differ.');
    }
    if (ref === 'refs/heads/main') {
      git('merge-base', '--is-ancestor', commit, sha);
    } else if (ref !== 'refs/tags/' + tag || git('rev-parse', sha + '^{commit}') !== commit) {
      throw new Error('The requested ref does not match the latest signed release.');
    }
    return { tag, commit };
  }
  throw new Error('No trusted signed release tag found on main.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const git = (...args) => execFileSync('git', args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const { tag, commit } = resolveSignedRelease(git, process.env.GITHUB_REF, process.env.GITHUB_SHA);
  console.error(`Verified Nito Wallet ${tag} at ${commit}`);
  console.log(commit);
}
