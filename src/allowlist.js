#!/usr/bin/env node

/**
 * Script to allowlist a user for permissionless thaw
 *
 * This script:
 * 1. Creates an allow list in the Token ACL Gate program
 * 2. Adds a wallet to the allow list
 * 3. Sets up extra metas to link the list to the mint
 *
 * Environment variables:
 *   AUTHORITY - Path to authority keypair JSON (must be freeze authority)
 *   WALLET    - Wallet address to allowlist
 *   MINT      - Mint address
 *   RPC_URL   - Solana RPC URL (default: https://api.devnet.solana.com)
 *
 * Usage:
 *   AUTHORITY=~/.config/solana/id.json WALLET=<pubkey> MINT=<mint> node src/allowlist.js
 */

import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  SystemProgram,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

// Program IDs
const TOKEN_ACL_PROGRAM_ID = new PublicKey('TACLkU6CiCdkQN2MjoyDkVg2yAH9zkxiHDsiztQ52TP');
const TOKEN_ACL_GATE_PROGRAM_ID = new PublicKey('GATEzzqxhJnsWF6vHRsgtixxSB8PaQdcqGEVTEHWiULz');

// Token ACL Gate instruction discriminators
const CREATE_LIST_DISCRIMINATOR = 0x01;
const ADD_WALLET_DISCRIMINATOR = 0x02;
const SETUP_EXTRA_METAS_DISCRIMINATOR = 0x04;

// List modes
const LIST_MODE_BLOCK = 0;
const LIST_MODE_ALLOW = 1;
const LIST_MODE_ALLOW_ALL_EOAS = 2;

// Seed prefixes
const LIST_CONFIG_SEED = Buffer.from('list_config');
const WALLET_ENTRY_SEED = Buffer.from('wallet_entry');
const THAW_EXTRA_METAS_SEED = Buffer.from('thaw_extra_account_metas');

/**
 * Load keypair from file
 */
function loadKeypair(keypairPath) {
  const resolvedPath = keypairPath.startsWith('~')
    ? path.join(process.env.HOME, keypairPath.slice(1))
    : keypairPath;
  const secretKey = JSON.parse(fs.readFileSync(resolvedPath, 'utf-8'));
  return Keypair.fromSecretKey(Uint8Array.from(secretKey));
}

/**
 * Derive Token ACL MintConfig PDA
 */
function getMintConfigPda(mint) {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from('MINT_CONFIG'), mint.toBuffer()],
    TOKEN_ACL_PROGRAM_ID
  );
  return pda;
}

/**
 * Derive ListConfig PDA for Token ACL Gate
 */
function getListConfigPda(authority, seed) {
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [LIST_CONFIG_SEED, authority.toBuffer(), seed],
    TOKEN_ACL_GATE_PROGRAM_ID
  );
  return { pda, bump };
}

/**
 * Derive WalletEntry PDA for Token ACL Gate
 */
function getUserEntryPda(listConfig, wallet) {
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [WALLET_ENTRY_SEED, listConfig.toBuffer(), wallet.toBuffer()],
    TOKEN_ACL_GATE_PROGRAM_ID
  );
  return { pda, bump };
}

/**
 * Derive Thaw Extra Metas PDA for Token ACL Gate
 */
function getThawExtraMetasPda(mint) {
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [THAW_EXTRA_METAS_SEED, mint.toBuffer()],
    TOKEN_ACL_GATE_PROGRAM_ID
  );
  return { pda, bump };
}

/**
 * Create instruction to create a new list
 */
function createListInstruction(authority, listConfig, mode, seed) {
  // Data: discriminator (1) + mode (1) + seed (32)
  const data = Buffer.alloc(34);
  data.writeUInt8(CREATE_LIST_DISCRIMINATOR, 0);
  data.writeUInt8(mode, 1);
  seed.copy(data, 2);

  return {
    keys: [
      { pubkey: authority, isSigner: true, isWritable: true },
      { pubkey: listConfig, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    programId: TOKEN_ACL_GATE_PROGRAM_ID,
    data,
  };
}

/**
 * Create instruction to add a wallet to the list
 */
function addUserInstruction(authority, listConfig, wallet, walletEntry) {
  const data = Buffer.alloc(1);
  data.writeUInt8(ADD_WALLET_DISCRIMINATOR, 0);

  return {
    keys: [
      { pubkey: authority, isSigner: true, isWritable: true },
      { pubkey: listConfig, isSigner: false, isWritable: true },
      { pubkey: wallet, isSigner: false, isWritable: false },
      { pubkey: walletEntry, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    programId: TOKEN_ACL_GATE_PROGRAM_ID,
    data,
  };
}

/**
 * Create instruction to setup extra metas for the mint
 */
function setupExtraMetasInstruction(authority, mintConfig, mint, extraMetas, listConfigs) {
  const data = Buffer.alloc(1);
  data.writeUInt8(SETUP_EXTRA_METAS_DISCRIMINATOR, 0);

  const keys = [
    { pubkey: authority, isSigner: true, isWritable: true },
    { pubkey: mintConfig, isSigner: false, isWritable: false },
    { pubkey: mint, isSigner: false, isWritable: false },
    { pubkey: extraMetas, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];

  // Add list configs as remaining accounts
  for (const listConfig of listConfigs) {
    keys.push({ pubkey: listConfig, isSigner: false, isWritable: false });
  }

  return {
    keys,
    programId: TOKEN_ACL_GATE_PROGRAM_ID,
    data,
  };
}

async function main() {
  // Configuration
  const RPC_URL = process.env.RPC_URL || 'https://api.devnet.solana.com';
  const AUTHORITY_PATH = process.env.AUTHORITY || '~/.config/solana/id.json';
  const USER_ADDRESS = process.env.USER;
  const MINT_ADDRESS = process.env.MINT;

  if (!USER_ADDRESS) {
    console.error('Error: USER environment variable is required');
    console.error('Usage: AUTHORITY=<path> USER=<pubkey> MINT=<mint> node src/allowlist.js');
    process.exit(1);
  }

  if (!MINT_ADDRESS) {
    console.error('Error: MINT environment variable is required');
    console.error('Usage: AUTHORITY=<path> WALLET=<pubkey> MINT=<mint> node src/allowlist.js');
    process.exit(1);
  }

  const connection = new Connection(RPC_URL, 'confirmed');
  const authority = loadKeypair(AUTHORITY_PATH);
  const user = new PublicKey(USER_ADDRESS);
  const mint = new PublicKey(MINT_ADDRESS);

  console.log('='.repeat(60));
  console.log('Allowlist User for Permissionless Thaw');
  console.log('='.repeat(60));
  console.log(`\nAuthority: ${authority.publicKey.toBase58()}`);
  console.log(`User to allowlist: ${user.toBase58()}`);
  console.log(`Mint: ${mint.toBase58()}`);

  // Generate a random seed for the list (or use a deterministic one)
  const listSeed = crypto.randomBytes(32);
  console.log(`\nList seed: ${listSeed.toString('hex').slice(0, 16)}...`);

  // Derive PDAs
  const mintConfig = getMintConfigPda(mint);
  const { pda: listConfig } = getListConfigPda(authority.publicKey, listSeed);
  const { pda: userEntry } = getUserEntryPda(listConfig, user);
  const { pda: extraMetas } = getThawExtraMetasPda(mint);

  console.log(`\nDerived Accounts:`);
  console.log(`  MintConfig PDA: ${mintConfig.toBase58()}`);
  console.log(`  ListConfig PDA: ${listConfig.toBase58()}`);
  console.log(`  UserEntry PDA: ${userEntry.toBase58()}`);
  console.log(`  ExtraMetas PDA: ${extraMetas.toBase58()}`);

  // Step 1: Create allow list
  console.log('\n' + '-'.repeat(60));
  console.log('Step 1: Creating allow list');
  console.log('-'.repeat(60));

  try {
    const createListTx = new Transaction().add(
      createListInstruction(authority.publicKey, listConfig, LIST_MODE_ALLOW, listSeed)
    );

    const sig1 = await sendAndConfirmTransaction(connection, createListTx, [authority]);
    console.log(`Transaction: ${sig1}`);
    console.log(`Allow list created: ${listConfig.toBase58()}`);
  } catch (error) {
    console.error('Error creating list:', error.message);
    if (error.logs) {
      console.error('\nTransaction logs:');
      error.logs.forEach(log => console.error(`  ${log}`));
    }
    process.exit(1);
  }

  // Step 2: Add user to allow list
  console.log('\n' + '-'.repeat(60));
  console.log('Step 2: Adding user to allow list');
  console.log('-'.repeat(60));

  try {
    const addUserTx = new Transaction().add(
      addUserInstruction(authority.publicKey, listConfig, user, userEntry)
    );

    const sig2 = await sendAndConfirmTransaction(connection, addUserTx, [authority]);
    console.log(`Transaction: ${sig2}`);
    console.log(`User added: ${user.toBase58()}`);
  } catch (error) {
    console.error('Error adding user:', error.message);
    if (error.logs) {
      console.error('\nTransaction logs:');
      error.logs.forEach(log => console.error(`  ${log}`));
    }
    process.exit(1);
  }

  // Step 3: Setup extra metas to link list to mint
  console.log('\n' + '-'.repeat(60));
  console.log('Step 3: Setting up extra metas for mint');
  console.log('-'.repeat(60));

  try {
    const setupMetasTx = new Transaction().add(
      setupExtraMetasInstruction(authority.publicKey, mintConfig, mint, extraMetas, [listConfig])
    );

    const sig3 = await sendAndConfirmTransaction(connection, setupMetasTx, [authority]);
    console.log(`Transaction: ${sig3}`);
    console.log(`Extra metas configured: ${extraMetas.toBase58()}`);
  } catch (error) {
    console.error('Error setting up extra metas:', error.message);
    if (error.logs) {
      console.error('\nTransaction logs:');
      error.logs.forEach(log => console.error(`  ${log}`));
    }
    process.exit(1);
  }

  // Summary
  console.log('\n' + '='.repeat(60));
  console.log('Allowlist Complete!');
  console.log('='.repeat(60));
  console.log(`\nUser ${user.toBase58()}`);
  console.log(`is now allowlisted for mint ${mint.toBase58()}`);
  console.log(`\nThe user can now run permissionless thaw on their token account.`);
  console.log(`\nTest with:`);
  console.log(`  WALLET=<user_keypair_path> MINT=${mint.toBase58()} node src/test-thaw-success.js`);
}

main().catch(console.error);
