import * as btc from '@scure/btc-signer';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

import type {
  NativeAddressRequest,
  NativeDerivedAddress,
  NitoWalletCryptoApi,
  TransparentScriptType,
} from '../native/nitoWalletCryptoContract';
import { NITO_ADDRESS_NETWORK, scriptPubKeyForNitoAddress } from '../network/electrum';

export type HdBranch = 'external' | 'internal';
export type HdAccountKey = 'legacy' | 'nested' | 'bech32' | 'taproot';

export type HdAccountTemplate = Readonly<{
  key: HdAccountKey;
  label: string;
  accountPath: string;
  scriptType: TransparentScriptType;
}>;

export type HdAddressSequence = Readonly<{
  accountKey: HdAccountKey;
  branch: HdBranch;
}>;

export type HdScanRequirement = HdAddressSequence & Readonly<{
  highestIssuedIndex: number;
}>;

export type IssuedHdAddress = HdAddressSequence & Readonly<{
  index: number;
  path: string;
  address: string;
  scriptType: TransparentScriptType;
}>;

export type KnownHdAddress = HdAddressSequence & Readonly<{
  index: number;
  used: boolean;
}>;

export const DEFAULT_HD_GAP_LIMIT = 20;
export const DEFAULT_RECEIVE_ACCOUNT_KEY: HdAccountKey = 'taproot';

export const HD_ACCOUNT_TEMPLATES: readonly HdAccountTemplate[] = [
  { key: 'legacy', label: 'Legacy', accountPath: "m/44'/0'/0'", scriptType: 'p2pkh' },
  { key: 'nested', label: 'P2SH', accountPath: "m/49'/0'/0'", scriptType: 'p2sh-p2wpkh' },
  { key: 'bech32', label: 'Bech32', accountPath: "m/84'/0'/0'", scriptType: 'p2wpkh' },
  { key: 'taproot', label: 'Taproot', accountPath: "m/86'/0'/0'", scriptType: 'p2tr' },
] as const;

export const hdAccountTemplate = (accountKey: HdAccountKey): HdAccountTemplate => {
  const template = HD_ACCOUNT_TEMPLATES.find((candidate) => candidate.key === accountKey);
  if (!template) throw new Error('Unsupported HD address family.');
  return template;
};

export const deriveHdPath = (
  accountKey: HdAccountKey,
  branch: HdBranch,
  index: number,
): string => {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new Error('Invalid HD address index.');
  }
  return `${hdAccountTemplate(accountKey).accountPath}/${branch === 'external' ? 0 : 1}/${index}`;
};

export const verifyDerivedAddress = (
  results: readonly NativeDerivedAddress[],
  { path, scriptType }: NativeAddressRequest,
): NativeDerivedAddress => {
  const [derived] = results;
  const inconsistent = () => new Error('HD address derivation returned an inconsistent result.');
  if (
    results.length !== 1 || !derived || derived.path !== path || derived.scriptType !== scriptType
    || !/^(02|03)[0-9a-f]{64}$/iu.test(derived.publicKeyHex)
  ) throw inconsistent();

  try {
    const key = hexToBytes(derived.publicKeyHex);
    const network = NITO_ADDRESS_NETWORK;
    const payment = scriptType === 'p2pkh' ? btc.p2pkh(key, network)
      : scriptType === 'p2sh-p2wpkh' ? btc.p2sh(btc.p2wpkh(key, network), network)
      : scriptType === 'p2wpkh' ? btc.p2wpkh(key, network)
      : btc.p2tr(key.subarray(1), undefined, network);
    const expectedScript = bytesToHex(payment.script);
    if (
      derived.address !== payment.address
      || derived.scriptHex.toLowerCase() !== expectedScript
      || bytesToHex(scriptPubKeyForNitoAddress(derived.address)) !== expectedScript
    ) throw inconsistent();
  } catch {
    throw inconsistent();
  }
  return derived;
};

export const deriveHdAddress = async (
  mnemonic: string,
  accountKey: HdAccountKey,
  branch: HdBranch,
  index: number,
  crypto: NitoWalletCryptoApi,
): Promise<IssuedHdAddress> => {
  const template = hdAccountTemplate(accountKey);
  const path = deriveHdPath(accountKey, branch, index);
  const request = { path, scriptType: template.scriptType };
  const derived = verifyDerivedAddress(await crypto.deriveAddresses(mnemonic, [request]), request);
  return {
    accountKey,
    branch,
    index,
    path,
    address: derived.address,
    scriptType: template.scriptType,
  };
};

export const highestUsedHdIndex = (
  addresses: readonly KnownHdAddress[],
  sequence: HdAddressSequence,
): number => addresses.reduce((highest, address) => (
  address.accountKey === sequence.accountKey
  && address.branch === sequence.branch
  && address.used
    ? Math.max(highest, address.index)
    : highest
), -1);

export const assertGapSafeIssuedIndex = ({
  addresses,
  sequence,
  index,
  gapLimit = DEFAULT_HD_GAP_LIMIT,
}: {
  addresses: readonly KnownHdAddress[];
  sequence: HdAddressSequence;
  index: number;
  gapLimit?: number;
}): void => {
  const highestUsed = highestUsedHdIndex(addresses, sequence);
  const highestRecoverable = highestUsed + gapLimit;
  if (index > highestRecoverable) {
    throw new Error('HD_ADDRESS_GAP_LIMIT_REACHED');
  }
};
