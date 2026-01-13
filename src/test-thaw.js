#!/usr/bin/env node

/**
 * Test permissionless thaw failure for a non-allowlisted user
 *
 * This script demonstrates that users who are NOT on the allowlist
 * cannot thaw their token accounts.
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
  createAssociatedTokenAccountInstruction,
  getAccount,
  ASSOCIATED_TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import fs from 'fs';
import path from 'path';

// Program IDs
const TOKEN_ACL_PROGRAM_ID = new PublicKey('TACLkU6CiCdkQN2MjoyDkVg2yAH9zkxiHDsiztQ52TP');
const TOKEN_ACL_GATE_PROGRAM_ID = new PublicKey('GATEzzqxhJnsWF6vHRsgtixxSB8PaQdcqGEVTEHWiULz');

const THAW_PERMISSIONLESS_DISCRIMINATOR = 6;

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

function loadKeypair(keypairPath) {
  const resolvedPath = keypairPath.startsWith('~')
    ? path.join(process.env.HOME, keypairPath.slice(1))
    : keypairPath;
  const secretKey = JSON.parse(fs.readFileSync(resolvedPath, 'utf-8'));
  return Keypair.fromSecretKey(Uint8Array.from(secretKey));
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

  console.log('Permissionless Thaw Test (Expected Failure)');
  console.log('============================================');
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

  // Step 1: Create token account if needed
  console.log('\nStep 1: Creating token account (frozen by default)...');
  try {
    const existingAccount = await connection.getAccountInfo(tokenAccount);

    if (existingAccount) {
      console.log('  Token account already exists');
      const accountData = await getAccount(connection, tokenAccount, 'confirmed', TOKEN_2022_PROGRAM_ID);
      console.log(`  Frozen: ${accountData.isFrozen}`);
    } else {
      const createAtaTx = new Transaction().add(
        createAssociatedTokenAccountInstruction(
          user.publicKey,
          tokenAccount,
          user.publicKey,
          mint,
          TOKEN_2022_PROGRAM_ID,
          ASSOCIATED_TOKEN_PROGRAM_ID
        )
      );

      const sig = await sendAndConfirmTransaction(connection, createAtaTx, [user]);
      console.log(`  Transaction: ${sig}`);

      const accountData = await getAccount(connection, tokenAccount, 'confirmed', TOKEN_2022_PROGRAM_ID);
      console.log(`  Token account created, Frozen: ${accountData.isFrozen}`);
    }
  } catch (error) {
    console.error('Error creating token account:', error.message);
    process.exit(1);
  }

  // Step 2: Attempt permissionless thaw (should fail)
  console.log('\nStep 2: Attempting permissionless thaw (expected to FAIL)...');
  console.log('  User is NOT on the allow list');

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
        []
      )
    );

    const sig = await sendAndConfirmTransaction(connection, thawTx, [user]);
    console.log('WARNING: Thaw succeeded unexpectedly!');
    console.log(`  Transaction: ${sig}`);
  } catch (error) {
    console.log('\nEXPECTED FAILURE - Permissionless thaw was denied!');
    console.log(`Error: ${error.message}`);

    console.log('\nThis is the expected behavior. The user cannot thaw their');
    console.log('token account because they are not on the allow list.');
    console.log('\nTo allow this user to thaw, run:');
    console.log(`  AUTHORITY=<authority_keypair> USER=${user.publicKey.toBase58()} MINT=${mint.toBase58()} node src/allowlist.js`);
  }
}

main().catch(console.error);
