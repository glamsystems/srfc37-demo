#!/usr/bin/env node

import { Command } from 'commander';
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
  createInitializeMintInstruction,
  createInitializeDefaultAccountStateInstruction,
  ExtensionType,
  getMintLen,
  AccountState,
} from '@solana/spl-token';
import fs from 'fs';
import path from 'path';

// Program IDs
const TOKEN_ACL_PROGRAM_ID = new PublicKey('TACLkU6CiCdkQN2MjoyDkVg2yAH9zkxiHDsiztQ52TP');
const TOKEN_ACL_GATE_PROGRAM_ID = new PublicKey('GATEzzqxhJnsWF6vHRsgtixxSB8PaQdcqGEVTEHWiULz');

/**
 * Derive the MintConfig PDA for a given mint
 */
function getMintConfigPda(mint) {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from('MINT_CONFIG'), mint.toBuffer()],
    TOKEN_ACL_PROGRAM_ID
  );
  return pda;
}

/**
 * Load keypair from file path or use default Solana CLI keypair
 */
function loadKeypair(keypairPath) {
  const resolvedPath = keypairPath.startsWith('~')
    ? path.join(process.env.HOME, keypairPath.slice(1))
    : keypairPath;

  const secretKey = JSON.parse(fs.readFileSync(resolvedPath, 'utf-8'));
  return Keypair.fromSecretKey(Uint8Array.from(secretKey));
}

/**
 * Create instruction to initialize Token ACL MintConfig
 */
function createTokenAclConfigInstruction(
  payer,
  authority,
  mint,
  mintConfig,
  gatingProgram
) {
  // Instruction data: discriminator (1 byte) + gating_program (32 bytes)
  const data = Buffer.alloc(33);
  data.writeUInt8(0, 0); // CreateConfig discriminator
  gatingProgram.toBuffer().copy(data, 1);

  return {
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: mintConfig, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    programId: TOKEN_ACL_PROGRAM_ID,
    data,
  };
}

/**
 * Create instruction to set the gating program
 */
function createSetGatingProgramInstruction(
  authority,
  mintConfig,
  newGatingProgram
) {
  // Instruction data: discriminator (1 byte) + new_gating_program (32 bytes)
  const data = Buffer.alloc(33);
  data.writeUInt8(2, 0); // SetGatingProgram discriminator
  newGatingProgram.toBuffer().copy(data, 1);

  return {
    keys: [
      { pubkey: authority, isSigner: true, isWritable: false },
      { pubkey: mintConfig, isSigner: false, isWritable: true },
    ],
    programId: TOKEN_ACL_PROGRAM_ID,
    data,
  };
}

/**
 * Create instruction to toggle permissionless thaw/freeze
 */
function createTogglePermissionlessInstruction(
  authority,
  mintConfig,
  freezeEnabled,
  thawEnabled
) {
  // Instruction data: discriminator (1 byte) + freezeEnabled (1 byte) + thawEnabled (1 byte)
  const data = Buffer.alloc(3);
  data.writeUInt8(8, 0); // TogglePermissionlessInstructions discriminator
  data.writeUInt8(freezeEnabled ? 1 : 0, 1);
  data.writeUInt8(thawEnabled ? 1 : 0, 2);

  return {
    keys: [
      { pubkey: authority, isSigner: true, isWritable: false },
      { pubkey: mintConfig, isSigner: false, isWritable: true },
    ],
    programId: TOKEN_ACL_PROGRAM_ID,
    data,
  };
}

const program = new Command();

program
  .name('srfc37-demo')
  .description('Demo CLI for sRFC37 Token ACL implementation')
  .version('1.0.0');

program
  .command('create-mint')
  .description('Create a new Token-2022 mint with default frozen accounts')
  .option('-k, --keypair <path>', 'Path to payer keypair', '~/.config/solana/id.json')
  .option('-u, --url <url>', 'Solana RPC URL', 'https://api.devnet.solana.com')
  .option('-d, --decimals <number>', 'Token decimals', '9')
  .action(async (options) => {
    try {
      const connection = new Connection(options.url, 'confirmed');
      const payer = loadKeypair(options.keypair);
      const mintKeypair = Keypair.generate();
      const decimals = parseInt(options.decimals);

      console.log('Creating Token-2022 mint with Default Account State extension...');
      console.log(`Payer: ${payer.publicKey.toBase58()}`);
      console.log(`Mint: ${mintKeypair.publicKey.toBase58()}`);

      // Calculate space needed for mint with DefaultAccountState extension
      const mintLen = getMintLen([ExtensionType.DefaultAccountState]);
      const lamports = await connection.getMinimumBalanceForRentExemption(mintLen);

      const transaction = new Transaction().add(
        // Create account for mint
        SystemProgram.createAccount({
          fromPubkey: payer.publicKey,
          newAccountPubkey: mintKeypair.publicKey,
          space: mintLen,
          lamports,
          programId: TOKEN_2022_PROGRAM_ID,
        }),
        // Initialize DefaultAccountState extension (frozen by default)
        createInitializeDefaultAccountStateInstruction(
          mintKeypair.publicKey,
          AccountState.Frozen,
          TOKEN_2022_PROGRAM_ID
        ),
        // Initialize mint
        createInitializeMintInstruction(
          mintKeypair.publicKey,
          decimals,
          payer.publicKey, // mint authority
          payer.publicKey, // freeze authority
          TOKEN_2022_PROGRAM_ID
        )
      );

      const signature = await sendAndConfirmTransaction(
        connection,
        transaction,
        [payer, mintKeypair]
      );

      console.log('\nMint created successfully!');
      console.log(`Signature: ${signature}`);
      console.log(`Mint address: ${mintKeypair.publicKey.toBase58()}`);
      console.log(`\nNext step: Run 'delegate-freeze' to delegate freeze authority to Token ACL`);
    } catch (error) {
      console.error('Error creating mint:', error.message);
      process.exit(1);
    }
  });

program
  .command('delegate-freeze')
  .description('Delegate freeze authority to Token ACL program and create config')
  .requiredOption('-m, --mint <address>', 'Mint address')
  .option('-k, --keypair <path>', 'Path to authority keypair', '~/.config/solana/id.json')
  .option('-u, --url <url>', 'Solana RPC URL', 'https://api.devnet.solana.com')
  .option('-g, --gating-program <address>', 'Initial gating program (default: system program for none)')
  .action(async (options) => {
    try {
      const connection = new Connection(options.url, 'confirmed');
      const authority = loadKeypair(options.keypair);
      const mint = new PublicKey(options.mint);
      const mintConfig = getMintConfigPda(mint);
      const gatingProgram = options.gatingProgram
        ? new PublicKey(options.gatingProgram)
        : SystemProgram.programId; // Zero address equivalent

      console.log('Delegating freeze authority to Token ACL program...');
      console.log(`Mint: ${mint.toBase58()}`);
      console.log(`Authority: ${authority.publicKey.toBase58()}`);
      console.log(`MintConfig PDA: ${mintConfig.toBase58()}`);
      console.log(`Token ACL Program: ${TOKEN_ACL_PROGRAM_ID.toBase58()}`);

      // Create the MintConfig account (this also transfers freeze authority internally)
      const transaction = new Transaction().add(
        createTokenAclConfigInstruction(
          authority.publicKey,
          authority.publicKey,
          mint,
          mintConfig,
          gatingProgram
        )
      );

      const signature = await sendAndConfirmTransaction(
        connection,
        transaction,
        [authority]
      );

      console.log('\nFreeze authority delegated successfully!');
      console.log(`Signature: ${signature}`);
      console.log(`MintConfig: ${mintConfig.toBase58()}`);
      console.log(`\nNext step: Run 'set-gate' to configure the gating program`);
    } catch (error) {
      console.error('Error delegating freeze authority:', error.message);
      process.exit(1);
    }
  });

program
  .command('set-gate')
  .description('Set the gating program for permissionless thaw/freeze')
  .requiredOption('-m, --mint <address>', 'Mint address')
  .option('-k, --keypair <path>', 'Path to authority keypair', '~/.config/solana/id.json')
  .option('-u, --url <url>', 'Solana RPC URL', 'https://api.devnet.solana.com')
  .option('-g, --gating-program <address>', 'Gating program address', TOKEN_ACL_GATE_PROGRAM_ID.toBase58())
  .action(async (options) => {
    try {
      const connection = new Connection(options.url, 'confirmed');
      const authority = loadKeypair(options.keypair);
      const mint = new PublicKey(options.mint);
      const mintConfig = getMintConfigPda(mint);
      const gatingProgram = new PublicKey(options.gatingProgram);

      console.log('Setting gating program...');
      console.log(`Mint: ${mint.toBase58()}`);
      console.log(`MintConfig: ${mintConfig.toBase58()}`);
      console.log(`Gating Program: ${gatingProgram.toBase58()}`);

      const transaction = new Transaction().add(
        createSetGatingProgramInstruction(
          authority.publicKey,
          mintConfig,
          gatingProgram
        )
      );

      const signature = await sendAndConfirmTransaction(
        connection,
        transaction,
        [authority]
      );

      console.log('\nGating program set successfully!');
      console.log(`Signature: ${signature}`);
      console.log(`\nThe Token ACL Gate program (${gatingProgram.toBase58()}) is now configured.`);
      console.log('Users can use permissionless thaw/freeze based on the gate program logic.');
    } catch (error) {
      console.error('Error setting gating program:', error.message);
      process.exit(1);
    }
  });

program
  .command('enable-permissionless')
  .description('Enable permissionless thaw and/or freeze for a mint')
  .requiredOption('-m, --mint <address>', 'Mint address')
  .option('-k, --keypair <path>', 'Path to authority keypair', '~/.config/solana/id.json')
  .option('-u, --url <url>', 'Solana RPC URL', 'https://api.devnet.solana.com')
  .option('--thaw', 'Enable permissionless thaw', false)
  .option('--freeze', 'Enable permissionless freeze', false)
  .action(async (options) => {
    try {
      const connection = new Connection(options.url, 'confirmed');
      const authority = loadKeypair(options.keypair);
      const mint = new PublicKey(options.mint);
      const mintConfig = getMintConfigPda(mint);

      const thawEnabled = options.thaw;
      const freezeEnabled = options.freeze;

      if (!thawEnabled && !freezeEnabled) {
        console.log('Please specify --thaw and/or --freeze to enable');
        process.exit(1);
      }

      console.log('Enabling permissionless operations...');
      console.log(`Mint: ${mint.toBase58()}`);
      console.log(`MintConfig: ${mintConfig.toBase58()}`);
      console.log(`Thaw enabled: ${thawEnabled}`);
      console.log(`Freeze enabled: ${freezeEnabled}`);

      const transaction = new Transaction().add(
        createTogglePermissionlessInstruction(
          authority.publicKey,
          mintConfig,
          freezeEnabled,
          thawEnabled
        )
      );

      const signature = await sendAndConfirmTransaction(
        connection,
        transaction,
        [authority]
      );

      console.log('\nPermissionless operations enabled!');
      console.log(`Signature: ${signature}`);
    } catch (error) {
      console.error('Error enabling permissionless:', error.message);
      if (error.logs) {
        console.error('\nTransaction logs:');
        error.logs.forEach(log => console.error(log));
      }
      process.exit(1);
    }
  });

program
  .command('info')
  .description('Display program IDs and configuration info')
  .action(() => {
    console.log('sRFC37 Token ACL Configuration');
    console.log('='.repeat(50));
    console.log(`\nToken ACL Program ID:`);
    console.log(`  ${TOKEN_ACL_PROGRAM_ID.toBase58()}`);
    console.log(`\nToken ACL Gate Program ID:`);
    console.log(`  ${TOKEN_ACL_GATE_PROGRAM_ID.toBase58()}`);
    console.log(`\nToken-2022 Program ID:`);
    console.log(`  ${TOKEN_2022_PROGRAM_ID.toBase58()}`);
    console.log(`\nUsage:`);
    console.log('  1. create-mint           - Create a Token-2022 mint with default frozen accounts');
    console.log('  2. delegate-freeze       - Create config and delegate freeze authority to Token ACL');
    console.log('  3. set-gate              - Configure the gating program');
    console.log('  4. enable-permissionless - Enable permissionless thaw/freeze');
  });

program.parse();
