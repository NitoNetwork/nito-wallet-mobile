import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const logPath = process.argv[2];
const warningPattern = /\bwarning:/i;
const correctedDependencyDiagnostics = [
  /unknown warning group: '(?:ImplicitStrongCapture|NoUsage)'/i,
  /cannot find protocol (?:declaration|definition) for 'RCTBridgeModule'/i,
  /class '(?:InvalidImageException|PasteFailureException)' must restate inherited '@unchecked Sendable' conformance/i,
];
const categories = [
  {
    name: 'dependency source',
    pattern: /(?:\/node_modules\/|\/ios\/Pods\/)/,
  },
  {
    name: 'Apple toolchain',
    pattern: /(?:\/Applications\/Xcode[^/]*\.app\/|\/Library\/Developer\/CommandLineTools\/|appintentsmetadataprocessor.*warning: Metadata extraction skipped|search path '\/var\/run\/com\.apple\.security\.cryptexd\/.*\/Metal\.xctoolchain\/usr\/lib\/swift\/iphoneos' not found)/i,
  },
  {
    name: 'React Native archive',
    pattern: /libtool: warning: '[^']+\.o' has no symbols/i,
  },
  {
    name: 'generated JavaScript bundle',
    pattern: /\/main\.jsbundle:\d+:\d+: warning:/i,
  },
  {
    name: 'dependency build phase',
    pattern: /warning: Run script build phase .*\(in target .* from project 'Pods'\)/i,
  },
  {
    name: 'known dependency continuation',
    pattern: /warning: (?:pointer is missing a nullability type specifier|block pointer is missing a nullability type specifier|cannot find protocol (?:declaration|definition) for 'RCTHostDelegate'|'RCTRootView' is deprecated|implicit conversion loses integer precision: '(?:int64_t|i64)' \(aka 'long long'\) to 'int')/i,
  },
];

function classifyWarning(line) {
  if (!warningPattern.test(line)) return null;
  if (correctedDependencyDiagnostics.some((pattern) => pattern.test(line))) {
    return 'corrected dependency regression';
  }
  return categories.find(({ pattern }) => pattern.test(line))?.name ?? 'Nito project or unknown';
}

function normalizeLogLines(lines) {
  const normalized = [];

  for (const line of lines) {
    const previousIndex = normalized.length - 1;
    const previous = normalized[previousIndex];

    // Xcode can wrap a Hermes diagnostic anywhere in the location or just
    // before "warning:". Only join adjacent fragments of a complete bundle
    // diagnostic, never a project path followed by an unrelated warning.
    if (previous && /^\s*\/[^:]*\/main[^/]*$/i.test(previous) && !warningPattern.test(previous)) {
      const joined = previous.trimEnd() + line.trimStart();
      const bundle = joined.match(/^(\s*\/[^:]*\/main\.jsbundle:\d+:\d+:)\s*(warning:.*)$/i);
      if (bundle && (!/^\s*warning:/i.test(line) ||
          /^warning:\s+the variable "[^"]+" was not declared in\b/i.test(bundle[2]))) {
        normalized[previousIndex] = `${bundle[1]} ${bundle[2]}`;
        continue;
      }
    }

    normalized.push(line);
  }

  return normalized;
}

function runSelfTest() {
  const cases = [
    ['/repo/node_modules/react-native/Foo.mm:1: warning: upstream', 'dependency source'],
    ["libtool: warning: '/tmp/ReactNative/Foo.o' has no symbols", 'React Native archive'],
    ['/repo/ios/main.jsbundle:1:2: warning: standard global', 'generated JavaScript bundle'],
    ["warning: Run script build phase '[CP-User] Hermes' will be run during every build (in target 'hermes-engine' from project 'Pods')", 'dependency build phase'],
    ["warning: cannot find protocol definition for 'RCTHostDelegate'", 'known dependency continuation'],
    ["warning: implicit conversion loses integer precision: 'i64' (aka 'long long') to 'int'", 'known dependency continuation'],
    ["<unknown>:0: warning: unknown warning group: 'ImplicitStrongCapture'", 'corrected dependency regression'],
    ["<unknown>:0: warning: unknown warning group: 'NoUsage' [#UnknownWarningGroup]", 'corrected dependency regression'],
    ["/repo/node_modules/expo-modules-core/ios/Legacy/ModuleRegistryAdapter/EXModuleRegistryHolderReactModule.h:8:59: warning: cannot find protocol definition for 'RCTBridgeModule'", 'corrected dependency regression'],
    ["/repo/ios/Pods/ExpoClipboard/ClipboardExceptions.swift:5:22: warning: class 'InvalidImageException' must restate inherited '@unchecked Sendable' conformance", 'corrected dependency regression'],
    ["/repo/node_modules/expo-clipboard/ios/ClipboardExceptions.swift:11:22: warning: class 'PasteFailureException' must restate inherited '@unchecked Sendable' conformance", 'corrected dependency regression'],
    ["/repo/ios/NitoWallet.xcodeproj: warning: search path '/var/run/com.apple.security.cryptexd/mnt/com.apple.MobileAsset.MetalToolchain-v1/Metal.xctoolchain/usr/lib/swift/iphoneos' not found", 'Apple toolchain'],
    ['/repo/src/wallet.ts:12: warning: unsafe operation', 'Nito project or unknown'],
    ["/repo/ios/NitoWallet.xcodeproj: warning: ignoring duplicate libraries: '-lc++'", 'Nito project or unknown'],
    ['warning: an unrecognized diagnostic must fail closed', 'Nito project or unknown'],
  ];

  for (const [line, expected] of cases) {
    const actual = classifyWarning(line);
    if (actual !== expected) {
      throw new Error(`iOS warning classifier self-test failed: expected "${expected}", got "${actual}" for: ${line}`);
    }
  }

  const location = '/repo/ios-build/Build/Products/Release-iphoneos/main.jsbundle:34179:19:';
  const diagnostic = 'warning: the variable "URL" was not declared in function "getBundleUrl"';
  const wrappedCases = [
    [['/repo/ios/main.jsbun', 'dle:31530:25: warning: the variable "TextDecoder" was not declared in anonymous function'], ['generated JavaScript bundle']],
    [[location + ' ', diagnostic], ['generated JavaScript bundle']],
    [[location, '  ' + diagnostic], ['generated JavaScript bundle']],
    [[location.slice(0, -5), location.slice(-5) + ' ' + diagnostic], ['generated JavaScript bundle']],
    [[location, diagnostic, 'warning: unexpected'], ['generated JavaScript bundle', 'Nito project or unknown']],
    [[location, 'warning: unexpected'], ['Nito project or unknown']],
    [[location, '', diagnostic], ['Nito project or unknown']],
    [[location, "warning: unknown warning group: 'NoUsage'"], ['corrected dependency regression']],
    [['/repo/ios/main.jsbundle:34179:', diagnostic], ['Nito project or unknown']],
    [['/repo/src/main.ts:34179:19:', diagnostic], ['Nito project or unknown']],
    [[diagnostic], ['Nito project or unknown']],
  ];
  for (const [lines, expected] of wrappedCases) {
    const actual = normalizeLogLines(lines).map(classifyWarning).filter(Boolean);
    if (actual.length !== expected.length || actual.some((value, i) => value !== expected[i])) {
      throw new Error(`iOS warning classifier self-test failed for: ${lines.join(' | ')}`);
    }
  }

  console.log(`iOS warning classifier self-test passed (${cases.length + wrappedCases.length} cases).`);
}

if (logPath === '--self-test') {
  runSelfTest();
  process.exit(0);
}

if (!logPath) {
  throw new Error('Usage: node scripts/assert-ios-owned-warning-free.mjs <xcode-log> | --self-test');
}

const lines = normalizeLogLines(readFileSync(logPath, 'utf8').split(/\r?\n/));
const warnings = lines.filter((line) => warningPattern.test(line));
const classified = warnings.map((line) => ({ line, category: classifyWarning(line) }));
const ownedWarnings = classified.filter(
  ({ category }) =>
    category === 'Nito project or unknown' || category === 'corrected dependency regression',
);

if (ownedWarnings.length > 0) {
  console.error(`Project warning gate failed for ${basename(logPath)} (${ownedWarnings.length} owned or unknown warning(s)):`);
  for (const { line } of ownedWarnings) console.error(line);
  process.exit(1);
}

if (warnings.length === 0) {
  console.log(`No warnings found in ${basename(logPath)}.`);
  process.exit(0);
}

const counts = new Map();
for (const { category } of classified) {
  counts.set(category, (counts.get(category) ?? 0) + 1);
}

console.log(`Audited ${warnings.length} upstream/toolchain warning(s); no Nito project warnings found.`);
for (const [category, count] of [...counts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  console.log(`- ${category}: ${count}`);
}
