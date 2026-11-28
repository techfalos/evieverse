import { createPrivateKey, createPublicKey } from 'node:crypto';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { base58, bech32, bech32m, createBase58check } from '@scure/base';
import type { PayoutNetwork } from './config.js';

/**
 * What the server takes of a wallet, and what it refuses.
 *
 * A server that offers incentives (src/incentives.ts) pays nobody itself: its admins do, from
 * wallets of their own. So all it needs of a creator's wallet is where to pay, which is a public
 * receiving address: what a block explorer shows of the wallet to anyone, and what nothing can be
 * taken from a wallet with. That is all it stores (`payout_addresses`). It has no private key, no
 * seed phrase and nothing to sign with, of a creator or of its operator, so there is nothing here
 * for a break-in to take that moves funds.
 *
 * What is left to guard against is a person pasting the wrong thing. An address is held to the
 * form of its network before it is stored, checksum and all, so what gets through is an address
 * and nothing else:
 *
 *   bitcoin   mainnet only. Base58Check with the version of a P2PKH address (1...) or a P2SH one
 *             (3...), or a segwit address (bc1...): witness version 0 in Bech32 with a program of
 *             20 or 32 bytes, or version 1 (taproot) in Bech32m with one of 32. A private key in
 *             its export format (WIF) is Base58Check too, with another version and length, and
 *             is refused, as are testnet's addresses.
 *   evm       `0x` and 40 hex digits, of which a mixed-case one has to carry its EIP-55 checksum.
 *             A private key is 64 hex digits, and is refused. So is the zero address, which
 *             nobody holds. It is kept with its checksum's case, however it was sent.
 *   solana    Base58 of exactly 32 bytes. A wallet's exported secret key is 64 bytes, and is
 *             refused. A bare 32-byte seed, which few wallets show, has the form of an address,
 *             and can't be told from one: nothing in the 32 bytes says which it is.
 *
 * A seed phrase is words with spaces between them, and is no address of any of the three.
 *
 * Whoever calls these says nothing of the text that was refused: not in the response, not in a
 * log (see the routes in routes/incentives.ts). A refused request is not written to the audit log
 * either, which keeps the bodies of the requests that went through alone (src/audit.ts).
 *
 * The same care goes to the one other thing an admin pastes: the id of the transaction that paid
 * a payout (see transactionId).
 */

/** The longest text looked at as an address or as a transaction's id: anything longer is neither. */
const MAX_CHARS = 128;

/** The version byte of a Bitcoin mainnet address to a public key's hash (P2PKH), which is written starting with 1. */
const BITCOIN_P2PKH = 0x00;
/** The version byte of a Bitcoin mainnet address to a script's hash (P2SH), which is written starting with 3. */
const BITCOIN_P2SH = 0x05;
/** What a Bitcoin mainnet segwit address starts with, before the 1 that separates it from its data. */
const BITCOIN_HRP = 'bc';

/** Base58Check as Bitcoin writes it: Base58 of the bytes and the first four of their double SHA-256. */
const base58check = createBase58check(sha256);

/** What goes before the 32 bytes of an Ed25519 private key in its PKCS #8 form, which is the form Node reads one in. */
const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');

/** A Bitcoin mainnet address as it is kept, or null for a text that isn't one. */
function bitcoinAddress(text: string): string | null {
  if (/^bc1/i.test(text)) {
    // A segwit address is all in one case, and kept in lower case.
    if (text !== text.toLowerCase() && text !== text.toUpperCase()) return null;
    const lower = text.toLowerCase();
    // Each witness version in its own encoding (BIP 173, BIP 350), and with a program of its own length.
    for (const { coder, version, lengths } of [
      { coder: bech32, version: 0, lengths: [20, 32] },
      { coder: bech32m, version: 1, lengths: [32] },
    ]) {
      try {
        const { prefix, words } = coder.decode(lower);
        if (prefix !== BITCOIN_HRP || words[0] !== version) continue;
        if (lengths.includes(coder.fromWords(words.slice(1)).length)) return lower;
      } catch {
        // Not this encoding: its checksum is the other's, or it is neither.
      }
    }
    return null;
  }
  try {
    const bytes = base58check.decode(text);
    return bytes.length === 21 && (bytes[0] === BITCOIN_P2PKH || bytes[0] === BITCOIN_P2SH) ? text : null;
  } catch {
    return null;
  }
}

/** An EVM address with its EIP-55 checksum's case, or null for a text that isn't one. */
function evmAddress(text: string): string | null {
  if (!/^0x[0-9a-fA-F]{40}$/.test(text)) return null;
  const digits = text.slice(2);
  const lower = digits.toLowerCase();
  if (/^0+$/.test(lower)) return null;
  // EIP-55: a letter is upper case where the digit at its place in the Keccak-256 of the lower-case address is 8 or more.
  const hash = Buffer.from(keccak_256(Buffer.from(lower, 'ascii'))).toString('hex');
  const checksummed = [...lower].map((digit, i) => (parseInt(hash[i]!, 16) >= 8 ? digit.toUpperCase() : digit)).join('');
  // All in one case, it carries no checksum to hold it to. Mixed, it does.
  if (digits !== lower && digits !== digits.toUpperCase() && digits !== checksummed) return null;
  return `0x${checksummed}`;
}

/** The bytes a Base58 text of Solana's stands for, or null for one that isn't Base58. */
function solanaBytes(text: string): Uint8Array | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(text)) return null;
  try {
    return base58.decode(text);
  } catch {
    return null;
  }
}

/** A Solana address as it is kept, or null for a text that isn't one. */
function solanaAddress(text: string): string | null {
  return solanaBytes(text)?.length === 32 ? text : null;
}

/**
 * Whether 64 bytes are a Solana wallet's secret key as wallets export one: the 32 bytes of the
 * private key and then the public key they give. A transaction's signature is 64 bytes too, and
 * this is what tells the two apart.
 */
function isSolanaKeypair(bytes: Uint8Array): boolean {
  try {
    const secret = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, bytes.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
    const { x } = createPublicKey(secret).export({ format: 'jwk' });
    return typeof x === 'string' && Buffer.from(x, 'base64url').equals(Buffer.from(bytes.subarray(32)));
  } catch {
    return false;
  }
}

/**
 * The public receiving address `text` is on `network`, as the server keeps it, or null for
 * anything else: an address of another network, one with a wrong checksum, a private key, a
 * seed phrase. Spaces around it are no part of it. See the top of this file for what each
 * network's address is held to.
 */
export function payoutAddress(network: PayoutNetwork, text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CHARS) return null;
  switch (network) {
    case 'bitcoin':
      return bitcoinAddress(trimmed);
    case 'evm':
      return evmAddress(trimmed);
    case 'solana':
      return solanaAddress(trimmed);
  }
}

/**
 * The id of a transaction on `network`, as the server keeps the one an admin says paid a payout,
 * or null for a text that isn't one:
 *
 *   bitcoin   64 hex digits, kept in lower case
 *   evm       `0x` and 64 hex digits, kept in lower case. The `0x` is asked for: a block explorer
 *             shows a transaction's hash with it, and a wallet exports a private key, which is
 *             64 hex digits too, without it
 *   solana    Base58 of the 64 bytes of a signature, and not a wallet's exported secret key,
 *             which is 64 bytes as well (see isSolanaKeypair)
 *
 * That keeps out what an admin is most likely to paste by mistake, an address or an exported
 * key. It can't keep out every secret: 32 bytes of hex are a transaction's hash or a private
 * key, and nothing in them says which.
 */
export function transactionId(network: PayoutNetwork, text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CHARS) return null;
  switch (network) {
    case 'bitcoin':
      return /^[0-9a-fA-F]{64}$/.test(trimmed) ? trimmed.toLowerCase() : null;
    case 'evm':
      return /^0x[0-9a-fA-F]{64}$/.test(trimmed) ? trimmed.toLowerCase() : null;
    case 'solana': {
      const bytes = solanaBytes(trimmed);
      return bytes?.length === 64 && !isSolanaKeypair(bytes) ? trimmed : null;
    }
  }
}
