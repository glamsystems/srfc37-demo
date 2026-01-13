#!/usr/bin/env node

/**
 * Test permissionless thaw for an allowlisted user
 *
 * Prerequisites:
 *   1. Mint created with DefaultAccountState (frozen)
 *   2. Token ACL configured with gating program
 *   3. Permissionless thaw enabled
 *   4. User added to allowlist via allowlist.js
 *
 * Environment variables:
 *   WALLET  - Path to user keypair JSON (default: ~/.config/solana/id.json)
 *   MINT    - Mint address (required)
 *   RPC_URL - Solana RPC URL (default: https://api.devnet.solana.com)
 */

import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  SystemProgram,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  getAccount,
  ASSOCIATED_TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import fs from 'fs';
import path from 'path';

// Program IDs
const TOKEN_ACL_PROGRAM_ID = new PublicKey('TACLkU6CiCdkQN2MjoyDkVg2yAH9zkxiHDsiztQ52TP');
const TOKEN_ACL_GATE_PROGRAM_ID = new PublicKey('GATEzzqxhJnsWF6vHRsgtixxSB8PaQdcqGEVTEHWiULz');

// Instruction discriminators
const THAW_PERMISSIONLESS_DISCRIMINATOR = 6;

// Seed prefixes
const WALLET_ENTRY_SEED = Buffer.from('wallet_entry');
const THAW_EXTRA_METAS_SEED = Buffer.from('thaw_extra_account_metas');

function getMintConfigPda(mint) {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from('MINT_CONFIG'), mint.toBuffer()],
    TOKEN_ACL_PROGRAM_ID
  );
  return pda;
}

function getFlagAccountPda(tokenAccount) {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from('FLAG_ACCOUNT'), tokenAccount.toBuffer()],
    TOKEN_ACL_PROGRAM_ID
  );
  return pda;
}

function getThawExtraMetasPdaGate(mint) {
  const [pda] = PublicKey.findProgramAddressSync(
    [THAW_EXTRA_METAS_SEED, mint.toBuffer()],
    TOKEN_ACL_GATE_PROGRAM_ID
  );
  return pda;
}

function getWalletEntryPda(listConfig, wallet) {
  const [pda] = PublicKey.findProgramAddressSync(
    [WALLET_ENTRY_SEED, listConfig.toBuffer(), wallet.toBuffer()],
    TOKEN_ACL_GATE_PROGRAM_ID
  );
  return pda;
}

function loadKeypair(keypairPath) {
  const resolvedPath = keypairPath.startsWith('~')
    ? path.join(process.env.HOME, keypairPath.slice(1))
    : keypairPath;
  const secretKey = JSON.parse(fs.readFileSync(resolvedPath, 'utf-8'));
  return Keypair.fromSecretKey(Uint8Array.from(secretKey));
}

/**
 * Parse ExtraAccountMetaList from account data
 */
function parseExtraAccountMetas(data) {
  if (!data || data.length < 16) return [];

  const count = data.readUInt32LE(12);
  const metas = [];
  let offset = 16;

  for (let i = 0; i < count && offset + 35 <= data.length; i++) {
    const discriminator = data.readUInt8(offset);
    const addressConfig = data.slice(offset + 1, offset + 33);
    const isSigner = data.readUInt8(offset + 33) === 1;
    const isWritable = data.readUInt8(offset + 34) === 1;

    metas.push({ discriminator, addressConfig, isSigner, isWritable });
    offset += 35;
  }

  return metas;
}

function createThawPermissionlessInstruction(
  authority,
  mint,
  tokenAccount,
  flagAccount,
  tokenAccountOwner,
  mintConfig,
  gatingProgram,
  extraAccounts = []
) {
  const data = Buffer.alloc(1);
  data.writeUInt8(THAW_PERMISSIONLESS_DISCRIMINATOR, 0);

  const keys = [
    { pubkey: authority, isSigner: true, isWritable: false },
    { pubkey: mint, isSigner: false, isWritable: false },
    { pubkey: tokenAccount, isSigner: false, isWritable: true },
    { pubkey: flagAccount, isSigner: false, isWritable: true },
    { pubkey: tokenAccountOwner, isSigner: false, isWritable: false },
    { pubkey: mintConfig, isSigner: false, isWritable: false },
    { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: gatingProgram, isSigner: false, isWritable: false },
    ...extraAccounts,
  ];

  return {
    keys,
    programId: TOKEN_ACL_PROGRAM_ID,
    data,
  };
}

async function main() {
  const RPC_URL = process.env.RPC_URL || 'https://api.devnet.solana.com';
  const WALLET_PATH = process.env.WALLET || '~/.config/solana/id.json';
  const MINT_ADDRESS = process.env.MINT;

  if (!MINT_ADDRESS) {
    console.error('Error: MINT environment variable is required');
    process.exit(1);
  }

  const connection = new Connection(RPC_URL, 'confirmed');
  const user = loadKeypair(WALLET_PATH);
  const mint = new PublicKey(MINT_ADDRESS);

  console.log('Permissionless Thaw Test');
  console.log('========================');
  console.log(`Mint: ${mint.toBase58()}`);
  console.log(`User: ${user.publicKey.toBase58()}`);

  // Derive PDAs
  const mintConfig = getMintConfigPda(mint);
  const tokenAccount = getAssociatedTokenAddressSync(
    mint,
    user.publicKey,
    false,
    TOKEN_2022_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  const flagAccount = getFlagAccountPda(tokenAccount);
  const thawExtraMetasGate = getThawExtraMetasPdaGate(mint);

  // Check token account status
  console.log('\nChecking token account...');
  let accountData;
  try {
    accountData = await getAccount(connection, tokenAccount, 'confirmed', TOKEN_2022_PROGRAM_ID);
    console.log(`  Frozen: ${accountData.isFrozen}`);

    if (!accountData.isFrozen) {
      console.log('Token account is already unfrozen.');
      process.exit(0);
    }
  } catch (error) {
    console.error('Token account not found. Create one first using test-thaw.js');
    process.exit(1);
  }

  // Fetch and resolve extra accounts
  console.log('\nResolving extra accounts...');
  let extraAccounts = [];

  const gateExtraMetasAccount = await connection.getAccountInfo(thawExtraMetasGate);
  if (!gateExtraMetasAccount) {
    console.error('Extra metas not found. Run allowlist.js first.');
    process.exit(1);
  }

  const metas = parseExtraAccountMetas(gateExtraMetasAccount.data);
  extraAccounts.push({ pubkey: thawExtraMetasGate, isSigner: false, isWritable: false });

  for (const meta of metas) {
    if (meta.discriminator === 0) {
      const listConfig = new PublicKey(meta.addressConfig);
      extraAccounts.push({ pubkey: listConfig, isSigner: false, isWritable: false });

      const walletEntry = getWalletEntryPda(listConfig, user.publicKey);
      extraAccounts.push({ pubkey: walletEntry, isSigner: false, isWritable: false });
    }
  }

  console.log(`  Found ${extraAccounts.length} extra accounts`);

  // Execute permissionless thaw
  console.log('\nExecuting permissionless thaw...');
  try {
    const thawTx = new Transaction().add(
      createThawPermissionlessInstruction(
        user.publicKey,
        mint,
        tokenAccount,
        flagAccount,
        user.publicKey,
        mintConfig,
        TOKEN_ACL_GATE_PROGRAM_ID,
        extraAccounts
      )
    );

    const sig = await sendAndConfirmTransaction(connection, thawTx, [user]);
    console.log(`  Transaction: ${sig}`);

    const updatedAccount = await getAccount(connection, tokenAccount, 'confirmed', TOKEN_2022_PROGRAM_ID);
    console.log(`\nResult: Frozen = ${updatedAccount.isFrozen}`);

    if (!updatedAccount.isFrozen) {
      console.log('\nSUCCESS! Token account is now unfrozen.');
    }
  } catch (error) {
    console.error('\nPermissionless thaw failed:', error.message);
    if (error.logs) {
      console.error('\nLogs:');
      error.logs.forEach(log => console.error(`  ${log}`));
    }
    process.exit(1);
  }
}

main().catch(console.error);
