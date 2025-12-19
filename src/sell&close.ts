import dotenv from 'dotenv';
import { Connection, Keypair, VersionedTransaction, PublicKey, Transaction } from '@solana/web3.js';
import { getAssociatedTokenAddress, getAccount, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, createCloseAccountInstruction } from '@solana/spl-token';
import bs58 from 'bs58';

// Load environment variables
dotenv.config();

// Token-2022 Program ID
const TOKEN_2022_PROGRAM_ID = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');

// Jupiter API endpoints
const JUPITER_QUOTE_API = 'https://lite-api.jup.ag/swap/v1/quote';
const JUPITER_SWAP_API = 'https://lite-api.jup.ag/swap/v1/swap';

// WSOL (Wrapped SOL) mint address
const WSOL_MINT = 'So11111111111111111111111111111111111111112';

interface JupiterQuoteResponse {
  inputMint: string;
  inAmount: string;
  outputMint: string;
  outAmount: string;
  otherAmountThreshold: string;
  swapMode: string;
  slippageBps: number;
  platformFee?: any;
  priceImpactPct: string;
  routePlan: any[];
  contextSlot: number;
  timeTaken: number;
}

interface JupiterSwapResponse {
  swapTransaction: string;
  lastValidBlockHeight: number;
  priorityFeeLamports?: number;
}

async function getQuote(
  inputMint: string,
  outputMint: string,
  amount: string,
  slippageBps: number
): Promise<JupiterQuoteResponse> {
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount,
    slippageBps: slippageBps.toString(),
    onlyDirectRoutes: 'false',
    asLegacyTransaction: 'false',
    restrictIntermediateTokens: 'true',
  });

  const url = `${JUPITER_QUOTE_API}?${params.toString()}`;
  console.log(`📊 Fetching quote from: ${url}`);

  const response = await fetch(url);
  
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to get quote: ${response.status} ${response.statusText} - ${errorText}`);
  }

  const quote = await response.json() as JupiterQuoteResponse;
  return quote;
}

async function getSwapTransaction(
  quoteResponse: JupiterQuoteResponse,
  userPublicKey: PublicKey,
  priorityFeeLamports?: number
): Promise<JupiterSwapResponse> {
  const swapRequest = {
    quoteResponse,
    userPublicKey: userPublicKey.toString(),
    dynamicComputeUnitLimit: true,
    dynamicSlippage: {
      maxBps: quoteResponse.slippageBps,
    },
    ...(priorityFeeLamports && {
      prioritizationFeeLamports: {
        priorityLevelWithMaxLamports: {
          maxLamports: priorityFeeLamports,
          priorityLevel: 'veryHigh' as const,
        },
      },
    }),
  };

  console.log(`🔄 Requesting swap transaction...`);

  const response = await fetch(JUPITER_SWAP_API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(swapRequest),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to get swap transaction: ${response.status} ${response.statusText} - ${errorText}`);
  }

  const swapResponse = await response.json() as JupiterSwapResponse;
  return swapResponse;
}

// Helper function to get token account balance, supporting both Token Program and Token-2022
async function getTokenAccountBalance(
  connection: Connection,
  mintAddress: PublicKey,
  ownerPublicKey: PublicKey
): Promise<{ balance: bigint; tokenProgramId: PublicKey; tokenAccount: PublicKey } | null> {
  // Try standard Token Program first
  let tokenAccount = await getAssociatedTokenAddress(
    mintAddress,
    ownerPublicKey,
    false,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID
  );

  try {
    const account = await getAccount(connection, tokenAccount, 'confirmed');
    return {
      balance: BigInt(account.amount.toString()),
      tokenProgramId: TOKEN_PROGRAM_ID,
      tokenAccount: tokenAccount,
    };
  } catch (e) {
    // Try Token-2022
    try {
      tokenAccount = await getAssociatedTokenAddress(
        mintAddress,
        ownerPublicKey,
        false,
        TOKEN_2022_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      );

      const accountInfo = await connection.getAccountInfo(tokenAccount, 'confirmed');
      if (accountInfo === null || !accountInfo.owner.equals(TOKEN_2022_PROGRAM_ID)) {
        return null;
      }

      // Parse balance from account data
      if (accountInfo.data.length >= 72) {
        const amountBytes = Buffer.from(accountInfo.data.slice(64, 72));
        const balance = amountBytes.readBigUInt64LE(0);
        return {
          balance,
          tokenProgramId: TOKEN_2022_PROGRAM_ID,
          tokenAccount: tokenAccount,
        };
      }
      return null;
    } catch (e2) {
      return null;
    }
  }
}

// Helper function to close ATA
async function closeATA(
  connection: Connection,
  tokenAccount: PublicKey,
  tokenProgramId: PublicKey,
  keypair: Keypair
): Promise<boolean> {
  try {
    // Check if account still exists and has 0 balance
    let shouldClose = false;
    
    if (tokenProgramId.equals(TOKEN_PROGRAM_ID)) {
      try {
        const account = await getAccount(connection, tokenAccount, 'confirmed');
        if (account.amount === BigInt(0)) {
          shouldClose = true;
        }
      } catch (e) {
        // Account might already be closed
        return false;
      }
    } else {
      // Token-2022
      const accountInfo = await connection.getAccountInfo(tokenAccount, 'confirmed');
      if (accountInfo === null) {
        return false; // Already closed
      }
      if (accountInfo.data.length >= 72) {
        const amountBytes = Buffer.from(accountInfo.data.slice(64, 72));
        const balance = amountBytes.readBigUInt64LE(0);
        if (balance === BigInt(0)) {
          shouldClose = true;
        }
      }
    }

    if (!shouldClose) {
      return false;
    }

    const programName = tokenProgramId.equals(TOKEN_2022_PROGRAM_ID) ? 'Token-2022' : 'Standard Token';
    console.log(`   📝 Creating close account transaction (${programName})...`);
    
    const closeInstruction = createCloseAccountInstruction(
      tokenAccount,
      keypair.publicKey, // Destination for rent refund
      keypair.publicKey, // Owner
      [],
      tokenProgramId
    );

    const closeTransaction = new Transaction().add(closeInstruction);
    const { blockhash: closeBlockhash, lastValidBlockHeight: closeLastValidBlockHeight } = 
      await connection.getLatestBlockhash('confirmed');
    
    closeTransaction.recentBlockhash = closeBlockhash;
    closeTransaction.feePayer = keypair.publicKey;
    closeTransaction.sign(keypair);

    const closeSignature = await connection.sendRawTransaction(
      closeTransaction.serialize(),
      {
        skipPreflight: false,
        maxRetries: 3,
      }
    );

    console.log(`   ✅ Close transaction sent!`);
    console.log(`   📝 Signature: ${closeSignature}`);
    console.log(`   🔗 Explorer: https://solscan.io/tx/${closeSignature}`);

    // Confirm close transaction
    const closeConfirmation = await connection.confirmTransaction({
      signature: closeSignature,
      blockhash: closeBlockhash,
      lastValidBlockHeight: closeLastValidBlockHeight,
    }, 'confirmed');

    if (closeConfirmation.value.err) {
      console.error(`   ❌ Close transaction failed: ${closeConfirmation.value.err}`);
      return false;
    } else {
      console.log(`   ✅ Token account closed successfully! (${programName})`);
      console.log(`   💰 Rent refunded to wallet`);
      return true;
    }
  } catch (error: any) {
    console.error(`   ⚠️  Failed to close token account: ${error.message}`);
    return false;
  }
}

// Function to swap a single token to SOL
async function swapTokenToSOL(
  connection: Connection,
  keypair: Keypair,
  inputMint: string,
  slippageBps: number
): Promise<{ success: boolean; signature?: string; solReceived?: bigint; error?: string }> {
  try {
    // Get token balance
    const mintPubkey = new PublicKey(inputMint);
    const tokenInfo = await getTokenAccountBalance(connection, mintPubkey, keypair.publicKey);
    
    if (!tokenInfo || tokenInfo.balance === BigInt(0)) {
      return { success: false, error: 'No balance found' };
    }

    const inAmount = tokenInfo.balance.toString();
    console.log(`   💰 Token balance: ${inAmount}`);

    // Get quote
    const quoteResponse = await getQuote(
      inputMint,
      WSOL_MINT,
      inAmount,
      slippageBps
    );

    console.log(`   📊 Quote: ${quoteResponse.outAmount} SOL (Price Impact: ${quoteResponse.priceImpactPct}%)`);

    // Get swap transaction
    const swapResponse = await getSwapTransaction(
      quoteResponse,
      keypair.publicKey,
      1000000 // 0.001 SOL priority fee
    );

    // Sign and send
    const transactionBuffer = Buffer.from(swapResponse.swapTransaction, 'base64');
    const transaction = VersionedTransaction.deserialize(transactionBuffer);
    transaction.sign([keypair]);

    const serializedTransaction = transaction.serialize();
    const signature = await connection.sendRawTransaction(serializedTransaction, {
      skipPreflight: false,
      maxRetries: 3,
    });

    console.log(`   ✅ Swap transaction sent!`);
    console.log(`   📝 Signature: ${signature}`);
    console.log(`   🔗 Explorer: https://solscan.io/tx/${signature}`);

    // Confirm transaction
    const latestBlockhash = await connection.getLatestBlockhash('confirmed');
    const confirmation = await connection.confirmTransaction({
      signature,
      blockhash: latestBlockhash.blockhash,
      lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
    }, 'confirmed');

    if (confirmation.value.err) {
      return { success: false, error: `Transaction failed: ${JSON.stringify(confirmation.value.err)}` };
    }

    // Wait a bit for account to update
    await new Promise(resolve => setTimeout(resolve, 2000));

    // Get SOL balance change
    const solBalanceBefore = await connection.getBalance(keypair.publicKey, 'confirmed');
    await new Promise(resolve => setTimeout(resolve, 1000));
    const solBalanceAfter = await connection.getBalance(keypair.publicKey, 'confirmed');
    const solReceived = BigInt(solBalanceAfter) - BigInt(solBalanceBefore);

    console.log(`   ✅ Swap confirmed! Received: ${solReceived.toString()} lamports (${(Number(solReceived) / 1e9).toFixed(9)} SOL)`);

    // Close ATA
    console.log(`   🗑️  Closing token account...`);
    await closeATA(connection, tokenInfo.tokenAccount, tokenInfo.tokenProgramId, keypair);

    return { success: true, signature, solReceived };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

// Batch function to sell all tokens and close ATAs
async function sellAllTokensAndCloseATAs(): Promise<void> {
  try {
    const privateKeyBase58 = process.env.PRIVATE_KEY;
    const slippageBps = parseInt(process.env.SLIPPAGE_BPS || '50', 10);
    const rpcUrl = process.env.RPC_URL || 'https://api.mainnet-beta.solana.com';

    if (!privateKeyBase58) {
      throw new Error('Missing PRIVATE_KEY environment variable');
    }

    // Parse private key
    let keypair: Keypair;
    try {
      const privateKeyBytes = bs58.decode(privateKeyBase58);
      keypair = Keypair.fromSecretKey(privateKeyBytes);
    } catch (error) {
      throw new Error(`Invalid private key format. Expected base58 encoded string. Error: ${error}`);
    }

    // List of mint addresses to sell
    const mintAddresses = [
      'GWhAtmbR72tXF2Fps1vuHpya7VPkq9Wb63AbH9xGpump',
      '7wTT5wGFRgY21okVnsDmp5hcGw2n8hL1wEAKjS5wpump',
      'GodL6KZ9uuUoQwELggtVzQkKmU1LfqmDokPibPeDKkhF',
      '7L3PEpzNP2ZkoVVuG1gvYCUu5yTf1LFgJkAi3CxNpump',
      '2bNQko1C2wYfexfe9MBnd7SwwaQC6vyEXdhMkhBWEN4d',
      'Do6N8m8ssowyAvXs2tkGKkJ8vaNC8H5oRkMdr9shpump',
      'EfPoo4wWgxKVToit7yX5VtXXBrhao4G8L7vrbKy6pump',
      'HBoNJ5v8g71s2boRivrHnfSB5MVPLDHHyVjruPfhGkvL',
      'CkTFDNGUtw58dBDEnMD9RW3tjTVKaoVXctcXdq8Gpump',
      'AjgSvYmJLhvt3FteiyTqQf8XBj1SVs6T6AmSUfkHpump',
      '8J69rbLTzWWgUJziFY8jeu5tDwEPBwUz4pKBMr5rpump',
      'E9RDcyYa3cQXwq4mmofMfwpWStgGhZbppatdChKDpump',
      'EhzVcKKmGjLk6pD5gLT6ZrTg62bMgPgTSCXXmANnSyQA',
      'H5b4iYiZYycr7fmQ1dMj7hdfLGAEPcDH261K4hugpump',
      'BiGwCbrNetFGJYZMRJiPMEo3vf5XnLp7ibc1CtmuQGW4',
      'J7Dx5yPbPD5e5BmrSvJyi4n4XRUR2kWqWYaxaSWdpump',
      '84XCZT6V4fV1GeLkha5kBYcJzzWPT5aBdF6iPHRopump',
      'EExiSRvSFe5c6HyNKM1hiSx2byqXftKS3TJxefRBpump',
      '8z9uY1aMTQK38SpDVsBb4Rq9jk93VdXJYfLDvFSQpump',
      'EFkLtzrscRqB3k7P35eBEQYqSuCeJ36C34CzivFnpump',
      '9xsF8KqQn7E8cwDS3jL45rZNDQJsCKatHgYH1KV1pump',
    ];

    console.log('🚀 Starting Batch Token Sale');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`📍 Wallet: ${keypair.publicKey.toString()}`);
    console.log(`📦 Tokens to process: ${mintAddresses.length}`);
    console.log(`📉 Slippage: ${slippageBps} bps (${(slippageBps / 100).toFixed(2)}%)`);
    console.log(`🌐 RPC: ${rpcUrl}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

    const connection = new Connection(rpcUrl, 'confirmed');

    // Get initial SOL balance
    const solBalanceBefore = await connection.getBalance(keypair.publicKey, 'confirmed');
    console.log(`💰 Initial SOL balance: ${solBalanceBefore / 1e9} SOL\n`);

    const results: Array<{ mint: string; success: boolean; solReceived?: bigint; error?: string }> = [];
    let totalSolReceived = BigInt(0);

    // Process each token
    for (let i = 0; i < mintAddresses.length; i++) {
      const mint = mintAddresses[i];
      console.log(`\n[${i + 1}/${mintAddresses.length}] Processing: ${mint}`);
      console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

      try {
        // Validate mint address
        new PublicKey(mint);
      } catch (error) {
        console.log(`   ❌ Invalid mint address, skipping...`);
        results.push({ mint, success: false, error: 'Invalid mint address' });
        continue;
      }

      const result = await swapTokenToSOL(connection, keypair, mint, slippageBps);
      
      if (result.success) {
        results.push({ mint, success: true, solReceived: result.solReceived || BigInt(0) });
        totalSolReceived += result.solReceived || BigInt(0);
        console.log(`   ✅ Successfully sold and closed ATA`);
      } else {
        results.push({ mint, success: false, error: result.error || 'Unknown error' });
        console.log(`   ❌ Failed: ${result.error}`);
      }

      // Small delay between swaps to avoid rate limiting
      if (i < mintAddresses.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }

    // Final summary
    console.log('\n\n🎉 Batch Processing Complete!');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    
    const solBalanceAfter = await connection.getBalance(keypair.publicKey, 'confirmed');
    const actualSolIncrease = BigInt(solBalanceAfter) - BigInt(solBalanceBefore);
    
    console.log(`\n📊 Summary:`);
    console.log(`   Total tokens processed: ${mintAddresses.length}`);
    console.log(`   Successful swaps: ${results.filter(r => r.success).length}`);
    console.log(`   Failed swaps: ${results.filter(r => !r.success).length}`);
    console.log(`   Total SOL received: ${totalSolReceived.toString()} lamports (${(Number(totalSolReceived) / 1e9).toFixed(9)} SOL)`);
    console.log(`   Final SOL balance: ${solBalanceAfter / 1e9} SOL`);
    console.log(`   Actual SOL increase: ${actualSolIncrease.toString()} lamports (${(Number(actualSolIncrease) / 1e9).toFixed(9)} SOL)`);

    console.log(`\n📋 Detailed Results:`);
    results.forEach((result, index) => {
      if (result.success) {
        console.log(`   ✅ [${index + 1}] ${result.mint.slice(0, 8)}... - Received: ${(Number(result.solReceived || 0) / 1e9).toFixed(9)} SOL`);
      } else {
        console.log(`   ❌ [${index + 1}] ${result.mint.slice(0, 8)}... - ${result.error}`);
      }
    });

  } catch (error: any) {
    console.error('\n❌ Error in batch processing:');
    console.error(error.message);
    if (error.stack) {
      console.error('\nStack trace:');
      console.error(error.stack);
    }
    process.exit(1);
  }
}

async function performSwap(): Promise<void> {
  try {
    // Validate environment variables
    const baseTokenAddress = process.env.BASE_TOKEN_ADDRESS;
    const quoteTokenAddress = process.env.QUOTE_TOKEN_ADDRESS;
    const privateKeyBase58 = process.env.PRIVATE_KEY;
    const inAmount = process.env.IN_AMOUNT;
    const slippageBps = parseInt(process.env.SLIPPAGE_BPS || '50', 10);
    const rpcUrl = process.env.RPC_URL || 'https://api.mainnet-beta.solana.com';

    if (!baseTokenAddress || !quoteTokenAddress || !privateKeyBase58 || !inAmount) {
      throw new Error('Missing required environment variables. Please check your .env file.');
    }

    // Validate addresses
    try {
      new PublicKey(baseTokenAddress);
      new PublicKey(quoteTokenAddress);
    } catch (error) {
      throw new Error(`Invalid token address: ${error}`);
    }

    // Parse private key
    let keypair: Keypair;
    try {
      const privateKeyBytes = bs58.decode(privateKeyBase58);
      keypair = Keypair.fromSecretKey(privateKeyBytes);
    } catch (error) {
      throw new Error(`Invalid private key format. Expected base58 encoded string. Error: ${error}`);
    }

    console.log('🚀 Starting Jupiter Swap');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`📍 Wallet: ${keypair.publicKey.toString()}`);
    console.log(`📥 Input Token: ${baseTokenAddress}`);
    console.log(`📤 Output Token: ${quoteTokenAddress}`);
    console.log(`💰 Amount: ${inAmount} (smallest units)`);
    console.log(`📉 Slippage: ${slippageBps} bps (${(slippageBps / 100).toFixed(2)}%)`);
    console.log(`🌐 RPC: ${rpcUrl}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

    // Get connection for account info
    const connection = new Connection(rpcUrl, 'confirmed');

    // Check if output is WSOL (native SOL)
    const isOutputWSOL = quoteTokenAddress === WSOL_MINT;

    // Get balance before swap
    let balanceBefore = BigInt(0);
    if (isOutputWSOL) {
      // For WSOL, check native SOL balance
      const solBalanceBefore = await connection.getBalance(keypair.publicKey, 'confirmed');
      balanceBefore = BigInt(solBalanceBefore);
      console.log(`📊 Output SOL balance before swap: ${balanceBefore.toString()} lamports (${(solBalanceBefore / 1e9).toFixed(9)} SOL)`);
    } else {
      // For other tokens, check token account balance
      const outputTokenMint = new PublicKey(quoteTokenAddress);
      const outputTokenAccount = await getAssociatedTokenAddress(
        outputTokenMint,
        keypair.publicKey,
        false,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      );
      try {
        const tokenAccountBefore = await getAccount(connection, outputTokenAccount, 'confirmed');
        balanceBefore = BigInt(tokenAccountBefore.amount.toString());
        console.log(`📊 Output token balance before swap: ${balanceBefore.toString()}`);
      } catch (error) {
        // Account might not exist yet, balance is 0
        console.log(`📊 Output token balance before swap: 0 (account may not exist yet)`);
      }
    }
    console.log('');

    // Step 1: Get quote
    console.log('Step 1: Getting quote from Jupiter...');
    const quoteResponse = await getQuote(
      baseTokenAddress,
      quoteTokenAddress,
      inAmount,
      slippageBps
    );

    console.log('✅ Quote received:');
    console.log(`   Input: ${quoteResponse.inAmount} (${quoteResponse.inputMint})`);
    console.log(`   Output: ${quoteResponse.outAmount} (${quoteResponse.outputMint})`);
    console.log(`   Price Impact: ${quoteResponse.priceImpactPct}%`);
    console.log(`   Route: ${quoteResponse.routePlan.length} step(s)\n`);

    // Step 2: Get swap transaction
    console.log('Step 2: Getting swap transaction...');
    const swapResponse = await getSwapTransaction(
      quoteResponse,
      keypair.publicKey,
      1000000 // 0.001 SOL priority fee
    );

    console.log('✅ Swap transaction received\n');

    // Step 3: Deserialize and sign transaction
    console.log('Step 3: Signing transaction...');
    const transactionBuffer = Buffer.from(swapResponse.swapTransaction, 'base64');
    const transaction = VersionedTransaction.deserialize(transactionBuffer);
    
    transaction.sign([keypair]);
    console.log('✅ Transaction signed\n');

    // Step 4: Send transaction
    console.log('Step 4: Sending transaction to Solana network...');
    
    const serializedTransaction = transaction.serialize();
    const signature = await connection.sendRawTransaction(serializedTransaction, {
      skipPreflight: false,
      maxRetries: 3,
    });

    console.log('✅ Transaction sent!');
    console.log(`📝 Signature: ${signature}`);
    console.log(`🔗 Explorer: https://solscan.io/tx/${signature}\n`);

    // Step 5: Confirm transaction
    console.log('Step 5: Confirming transaction...');
    const latestBlockhash = await connection.getLatestBlockhash('confirmed');
    
    const confirmation = await connection.confirmTransaction({
      signature,
      blockhash: latestBlockhash.blockhash,
      lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
    }, 'confirmed');

    if (confirmation.value.err) {
      console.error('❌ Transaction failed:', confirmation.value.err);
      throw new Error(`Transaction failed: ${JSON.stringify(confirmation.value.err)}`);
    }

    console.log('✅ Transaction confirmed!');
    console.log(`   Slot: ${confirmation.context.slot}`);
    console.log(`   Status: Success`);

    // Step 6: Get exact output amount from account balance
    console.log('\nStep 6: Getting exact output amount from account balance...');
    
    // Wait a bit for account to update
    await new Promise(resolve => setTimeout(resolve, 2000));
    
    let balanceAfter = BigInt(0);
    if (isOutputWSOL) {
      // For WSOL, check native SOL balance
      const solBalanceAfter = await connection.getBalance(keypair.publicKey, 'confirmed');
      balanceAfter = BigInt(solBalanceAfter);
      console.log(`📊 Output SOL balance after swap: ${balanceAfter.toString()} lamports (${(solBalanceAfter / 1e9).toFixed(9)} SOL)`);
    } else {
      // For other tokens, check token account balance
      const outputTokenMint = new PublicKey(quoteTokenAddress);
      const outputTokenAccount = await getAssociatedTokenAddress(
        outputTokenMint,
        keypair.publicKey,
        false,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      );
      try {
        const tokenAccountAfter = await getAccount(connection, outputTokenAccount, 'confirmed');
        balanceAfter = BigInt(tokenAccountAfter.amount.toString());
        console.log(`📊 Output token balance after swap: ${balanceAfter.toString()}`);
      } catch (error) {
        throw new Error(`Failed to get token account balance after swap: ${error}`);
      }
    }

    // Calculate exact amount received
    const exactOutputAmount = balanceAfter - balanceBefore;
    console.log(`✅ Exact output amount received: ${exactOutputAmount.toString()}`);
    console.log(`   Quoted amount: ${quoteResponse.outAmount}`);
    console.log(`   Difference: ${BigInt(quoteResponse.outAmount) - exactOutputAmount} (quoted - actual)`);
    
    if (exactOutputAmount <= 0) {
      throw new Error('No tokens received from swap. Balance did not increase.');
    }

    console.log(`\n🎉 Swap completed successfully!`);
    console.log(`\n📊 Swap Summary:`);
    console.log(`   Input: ${quoteResponse.inAmount} ${quoteResponse.inputMint.slice(0, 8)}...`);
    console.log(`   Output (quoted): ${quoteResponse.outAmount} ${quoteResponse.outputMint.slice(0, 8)}...`);
    console.log(`   Output (actual): ${exactOutputAmount.toString()} ${quoteResponse.outputMint.slice(0, 8)}...`);

    // Step 7: Close input token account if swapping to WSOL
    const isSwappingToWSOL = quoteResponse.outputMint === WSOL_MINT;
    const isSwappingFromToken = quoteResponse.inputMint !== WSOL_MINT;
    
    if (isSwappingToWSOL && isSwappingFromToken) {
      console.log(`\n🗑️  Closing input token account (swapping to WSOL)...`);
      
      try {
        // Get input token account address - try both Token Program and Token-2022
        const inputTokenMint = new PublicKey(quoteResponse.inputMint);
        let inputTokenAccount: PublicKey;
        let tokenProgramId = TOKEN_PROGRAM_ID;
        let shouldClose = false;

        // First, try with standard Token Program
        inputTokenAccount = await getAssociatedTokenAddress(
          inputTokenMint,
          keypair.publicKey,
          false,
          TOKEN_PROGRAM_ID,
          ASSOCIATED_TOKEN_PROGRAM_ID
        );

        try {
          const inputTokenAccountInfo = await getAccount(connection, inputTokenAccount, 'confirmed');
          if (inputTokenAccountInfo.amount === BigInt(0)) {
            shouldClose = true;
            tokenProgramId = TOKEN_PROGRAM_ID;
            console.log(`   ✅ Found Standard Token account with 0 balance, closing...`);
          } else {
            console.log(`   ⚠️  Standard Token account still has balance: ${inputTokenAccountInfo.amount.toString()}, skipping close`);
          }
        } catch (error) {
          // Try Token-2022
          console.log(`   ⚠️  Standard Token account not found, trying Token-2022...`);
          try {
            inputTokenAccount = await getAssociatedTokenAddress(
              inputTokenMint,
              keypair.publicKey,
              false,
              TOKEN_2022_PROGRAM_ID,
              ASSOCIATED_TOKEN_PROGRAM_ID
            );

            const accountInfo = await connection.getAccountInfo(inputTokenAccount, 'confirmed');
            if (accountInfo === null) {
              console.log(`   ⚠️  Token-2022 account also not found or already closed`);
              shouldClose = false;
            } else if (!accountInfo.owner.equals(TOKEN_2022_PROGRAM_ID)) {
              console.log(`   ⚠️  Account exists but not owned by Token-2022 program`);
              shouldClose = false;
            } else {
              // Parse balance from account data
              if (accountInfo.data.length >= 72) {
                const amountBytes = Buffer.from(accountInfo.data.slice(64, 72));
                const balance = amountBytes.readBigUInt64LE(0);
                if (balance === BigInt(0)) {
                  shouldClose = true;
                  tokenProgramId = TOKEN_2022_PROGRAM_ID;
                  console.log(`   ✅ Found Token-2022 account with 0 balance, closing...`);
                } else {
                  console.log(`   ⚠️  Token-2022 account still has balance: ${balance.toString()}, skipping close`);
                }
              } else {
                console.log(`   ⚠️  Token-2022 account data too short, skipping close`);
              }
            }
          } catch (e2: any) {
            console.log(`   ⚠️  Token-2022 account check failed: ${e2.message}`);
            shouldClose = false;
          }
        }

        if (shouldClose) {
          const programName = tokenProgramId.equals(TOKEN_2022_PROGRAM_ID) ? 'Token-2022' : 'Standard Token';
          console.log(`   📝 Creating close account transaction (${programName})...`);
          
          // Create close account transaction
          const closeInstruction = createCloseAccountInstruction(
            inputTokenAccount,
            keypair.publicKey, // Destination for rent refund
            keypair.publicKey, // Owner
            [],
            tokenProgramId
          );

          const closeTransaction = new Transaction().add(closeInstruction);
          const { blockhash: closeBlockhash, lastValidBlockHeight: closeLastValidBlockHeight } = 
            await connection.getLatestBlockhash('confirmed');
          
          closeTransaction.recentBlockhash = closeBlockhash;
          closeTransaction.feePayer = keypair.publicKey;
          closeTransaction.sign(keypair);

          const closeSignature = await connection.sendRawTransaction(
            closeTransaction.serialize(),
            {
              skipPreflight: false,
              maxRetries: 3,
            }
          );

          console.log(`   ✅ Close transaction sent!`);
          console.log(`   📝 Signature: ${closeSignature}`);
          console.log(`   🔗 Explorer: https://solscan.io/tx/${closeSignature}`);

          // Confirm close transaction
          const closeConfirmation = await connection.confirmTransaction({
            signature: closeSignature,
            blockhash: closeBlockhash,
            lastValidBlockHeight: closeLastValidBlockHeight,
          }, 'confirmed');

          if (closeConfirmation.value.err) {
            console.error(`   ❌ Close transaction failed: ${closeConfirmation.value.err}`);
          } else {
            console.log(`   ✅ Input token account closed successfully! (${programName})`);
            console.log(`   💰 Rent refunded to wallet`);
          }
        }
      } catch (error: any) {
        console.error(`   ⚠️  Failed to close input token account: ${error.message}`);
        // Don't throw - this is optional cleanup
      }
    }

  } catch (error: any) {
    console.error('\n❌ Error performing swap:');
    console.error(error.message);
    if (error.stack) {
      console.error('\nStack trace:');
      console.error(error.stack);
    }
    process.exit(1);
  }
}

// Run the batch sell and close operation
sellAllTokensAndCloseATAs();

