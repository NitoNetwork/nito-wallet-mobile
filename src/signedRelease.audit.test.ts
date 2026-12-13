/// <reference types="vite/client" />

import { describe, expect, it, vi } from 'vitest';

import apk from '../.github/workflows/android-apk.yml?raw';
import ios from '../.github/workflows/ios-device-app.yml?raw';
import { resolveSignedRelease } from '../scripts/resolve-signed-release.mjs';

const main = 'refs/heads/main';
const tag = '2.0.10';
const ref = `refs/tags/${tag}`;
const head = 'a'.repeat(40);
const commit = 'b'.repeat(40);
const other = 'c'.repeat(40);
const candidates = [
  '4.0.0 commit   ', // Lightweight.
  `3.1.0 tag 3.1.0 tag ${other}`, // Indirect.
  `3.0.0 tag 2.0.10 commit ${commit}`, // Alias of a signed tag.
  `2.0.11 tag 2.0.11 commit ${other}`, // Untrusted.
  `${tag} tag ${tag} commit ${commit}`,
  `2.0.9 tag 2.0.9 commit ${other}`,
].join('\n');

// Model Git results without depending on the developer's checkout, keys or agent.
function gitFixture({ tags = candidates, version = tag, validCommit = true, ancestor = true } = {}) {
  return vi.fn((...args: string[]) => {
    if (args[0] === 'for-each-ref') return tags;
    if (args.includes('verify-tag')) {
      if (args.at(-1) === 'refs/tags/2.0.11') throw new Error('Untrusted tag');
      return '';
    }
    if (args.includes('verify-commit')) {
      if (!validCommit && args.at(-1) === commit) throw new Error('Untrusted commit');
      return '';
    }
    if (args[0] === 'show' && args[1] === `${commit}:package.json`) return JSON.stringify({ version });
    if (args[0] === 'show' && args[1] === `${other}:package.json`) return JSON.stringify({ version: '2.0.9' });
    if (args[0] === 'rev-parse') return args.at(-1)!.split('^')[0]!;
    if (args[0] === 'merge-base') {
      if (!ancestor && args[2] === commit) throw new Error('Unrelated history');
      return '';
    }
    throw new Error(`Unexpected git command: ${args.join(' ')}`);
  });
}

describe('signed mobile builds', () => {
  it('checks out the verified commit before setting up either build', () => {
    for (const workflow of [apk, ios]) {
      expect(workflow).toContain('fetch-depth: 0');
      expect(workflow).toContain('persist-credentials: false');
      const resolve = workflow.indexOf('commit="$(node scripts/resolve-signed-release.mjs)"');
      const checkout = workflow.indexOf('git checkout --detach "$commit"');
      expect(resolve).toBeGreaterThan(0);
      expect(checkout).toBeGreaterThan(resolve);
      expect(workflow.indexOf('actions/setup-node@')).toBeGreaterThan(checkout);
    }
  });

  it('uses the same signed iOS checker for the self-test and the build log outside the tagged tree', () => {
    const checkout = ios.indexOf('git checkout --detach "$commit"');
    const verify = ios.indexOf('verify-commit "$policy_commit"');
    const extract = ios.indexOf('git show "${policy_commit}:scripts/assert-ios-owned-warning-free.mjs" > "$RUNNER_TEMP/ios-warning-gate.mjs"');
    expect(ios).toContain('git rev-parse "${GITHUB_SHA}^{commit}"');
    expect(ios).toContain('gpg.ssh.allowedSignersFile="$PWD/.github/mobile-release-signers"');
    expect(verify).toBeGreaterThan(checkout);
    expect(extract).toBeGreaterThan(verify);
    expect(ios.indexOf('node "$RUNNER_TEMP/ios-warning-gate.mjs" --self-test')).toBeGreaterThan(extract);
    expect(ios).toContain('node "$RUNNER_TEMP/ios-warning-gate.mjs" ios-xcodebuild.log');
  });

  it('selects the highest trusted release reachable from main and verifies both signatures', () => {
    const git = gitFixture();
    expect(resolveSignedRelease(git, main, head)).toEqual({ tag, commit });
    const calls = git.mock.calls;
    expect(calls.find(args => args[0] === 'for-each-ref')).toEqual(expect.arrayContaining([
      '--merged=refs/remotes/origin/main', '--sort=-version:refname',
    ]));
    for (const [command, target] of [['verify-tag', ref], ['verify-commit', commit]] as const) {
      expect(calls).toContainEqual(expect.arrayContaining([
        command, target, expect.stringMatching(/^gpg\.ssh\.allowedSignersFile=.*mobile-release-signers$/),
      ]));
    }
    expect(git).toHaveBeenCalledWith('merge-base', '--is-ancestor', commit, head);
  });

  it('accepts a dispatch from the exact latest signed tag', () => {
    expect(resolveSignedRelease(gitFixture(), ref, commit)).toEqual({ tag, commit });
  });

  it('rejects stale tags, moved targets and unrelated branches', () => {
    expect(() => resolveSignedRelease(gitFixture(), 'refs/tags/2.0.9', other)).toThrow();
    expect(() => resolveSignedRelease(gitFixture(), ref, other)).toThrow();
    expect(() => resolveSignedRelease(gitFixture(), 'refs/heads/feature', commit)).toThrow();
  });

  it('never builds main or an older release as a fallback for an invalid target', () => {
    for (const options of [{ tags: '' }, { validCommit: false }, { version: '2.0.9' }, { ancestor: false }]) {
      expect(() => resolveSignedRelease(gitFixture(options), main, head)).toThrow();
    }
  });
});
