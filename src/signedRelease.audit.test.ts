/// <reference types="vite/client" />

import { describe, expect, it, vi } from 'vitest';

import apk from '../.github/workflows/android-apk.yml?raw';
import ios from '../.github/workflows/ios-device-app.yml?raw';
import { resolveSignedRelease } from '../scripts/resolve-signed-release.mjs';

const tag = '2.0.10';
const ref = `refs/tags/${tag}`;
const tagObject = 'a'.repeat(40);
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
function gitFixture({ tags = candidates, version = tag, validCommit = true } = {}) {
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
    if (args[0] === 'rev-parse') {
      const sha = args.at(-1)!.split('^')[0]!;
      return sha === tagObject ? commit : sha;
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

  it('uses the iOS checker from the verified tag for both the self-test and the build log', () => {
    const checkout = ios.indexOf('git checkout --detach "$commit"');
    const selfTest = ios.indexOf('npm run warnings:ios-self-test');
    expect(selfTest).toBeGreaterThan(checkout);
    expect(ios.indexOf('node scripts/assert-ios-owned-warning-free.mjs ios-xcodebuild.log')).toBeGreaterThan(selfTest);
    expect(ios).not.toContain('policy_commit');
    expect(ios).not.toContain('$RUNNER_TEMP/ios-warning-gate.mjs');
  });

  it.each(['refs/heads/main', 'refs/heads/feature', `refs/heads/${tag}`])('rejects %s before invoking Git', branch => {
    const git = gitFixture();
    expect(() => resolveSignedRelease(git, branch, commit)).toThrow();
    expect(git).not.toHaveBeenCalled();
  });

  it('selects the highest trusted release reachable from main and verifies both signatures', () => {
    const git = gitFixture();
    expect(resolveSignedRelease(git, ref, commit)).toEqual({ tag, commit });
    const calls = git.mock.calls;
    expect(calls.find(args => args[0] === 'for-each-ref')).toEqual(expect.arrayContaining([
      '--merged=refs/remotes/origin/main', '--sort=-version:refname',
    ]));
    for (const [command, target] of [['verify-tag', ref], ['verify-commit', commit]] as const) {
      expect(calls).toContainEqual(expect.arrayContaining([
        command, target, expect.stringMatching(/^gpg\.ssh\.allowedSignersFile=.*mobile-release-signers$/),
      ]));
    }
    expect(git).toHaveBeenCalledWith('rev-parse', commit + '^{commit}');
  });

  it('peels the annotated tag object to the verified commit', () => {
    const git = gitFixture();
    expect(resolveSignedRelease(git, ref, tagObject)).toEqual({ tag, commit });
    expect(git).toHaveBeenCalledWith('rev-parse', tagObject + '^{commit}');
  });

  it('rejects stale tags and moved targets', () => {
    expect(() => resolveSignedRelease(gitFixture(), 'refs/tags/2.0.9', other)).toThrow();
    expect(() => resolveSignedRelease(gitFixture(), ref, other)).toThrow();
  });

  it('never builds main or an older release as a fallback for an invalid target', () => {
    for (const options of [{ tags: '' }, { validCommit: false }, { version: '2.0.9' }]) {
      expect(() => resolveSignedRelease(gitFixture(options), ref, commit)).toThrow();
    }
  });
});
