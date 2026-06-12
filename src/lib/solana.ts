import {
  Connection,
  Keypair,
  PublicKey,
  ComputeBudgetProgram,
  TransactionInstruction,
  Transaction,
} from "@solana/web3.js";
import DLMM from "@meteora-ag/dlmm";
import { Raydium } from "@raydium-io/raydium-sdk-v2";
import { BN } from "bn.js";
import dotenv from "dotenv";
import bs58 from "bs58";
import { randomUUID } from "crypto";

dotenv.config();

const RAYDIUM_PROGRAM_ID = new PublicKey(
  "HWy1jotHpo6UqeQxx49dpYYdQB8wj9Qk9MdxwjLvDHB8"
);

type RouteQuote = {
  dex: "meteora" | "raydium" | "mock";
  price: number;
  outAmount: InstanceType<typeof BN>;
  data: any;
};

class VirtualAMM {
  getQuote(amountIn: number, inputMint: string, outputMint: string) {
    const baseReserve = 1_000_000 + Math.random() * 500_000;
    const quoteReserve = 1_500_000 + Math.random() * 200_000;

    const k = baseReserve * quoteReserve;

    const feeRate = 0.003;
    const amountInWithFee = amountIn * (1 - feeRate);
    const newBaseReserve = baseReserve + amountInWithFee;
    const newQuoteReserve = k / newBaseReserve;
    const amountOut = quoteReserve - newQuoteReserve;

    const marketPrice = quoteReserve / baseReserve;
    const executionPrice = amountOut / amountIn;
    const priceImpact =
      Math.abs((executionPrice - marketPrice) / marketPrice) * 100;

    return {
      outAmount: amountOut,
      price: executionPrice,
      impact: priceImpact,
      fee: amountIn * feeRate,
      k: k,
    };
  }
}

export class DexHandler {
  connection: Connection;
  wallet: Keypair;
  raydium: Raydium | undefined;
  virtualPool: VirtualAMM;

  constructor() {
    this.connection = new Connection(
      process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
      "confirmed"
    );
    this.virtualPool = new VirtualAMM();

    const pkString = process.env.WALLET_PRIVATE_KEY!;
    try {
      let secretKey: Uint8Array;
      if (pkString.includes("[")) {
        secretKey = Uint8Array.from(JSON.parse(pkString));
      } else {
        secretKey = bs58.decode(pkString);
      }
      this.wallet = Keypair.fromSecretKey(secretKey);
    } catch (e) {
      console.error("Invalid Private Key format in .env");
      process.exit(1);
    }
  }

  async initRaydium() {
    if (this.raydium) return;
    this.raydium = await Raydium.load({
      owner: this.wallet,
      connection: this.connection,
      cluster: "devnet",
      disableFeatureCheck: true,
      blockhashCommitment: "finalized",
    });
  }

  async getDynamicPriorityFee(): Promise<TransactionInstruction> {
    try {
      const recentFees = await this.connection.getRecentPrioritizationFees();
      if (recentFees.length === 0) {
        return ComputeBudgetProgram.setComputeUnitPrice({
          microLamports: 5000,
        });
      }
      const sortedFees = recentFees
        .map((x) => x.prioritizationFee)
        .sort((a, b) => a - b);
      const medianFee = sortedFees[Math.floor(sortedFees.length / 2)];
      const finalFee = Math.min(Math.max(medianFee, 5000), 100000);
      console.log(
        `   [Fees] Dynamic Priority: ${finalFee} microLamports (Median of last 20 slots)`
      );
      return ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: finalFee,
      });
    } catch (error) {
      return ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5000 });
    }
  }

  async getMeteoraCandidates(
    amount: number,
    inputMint: string,
    outputMint: string,
    isExpired: { value: boolean }
  ): Promise<RouteQuote[]> {
    console.log(`   [Meteora] Scanning DLMM Pools...`);
    try {
      const pools = await DLMM.getLbPairs(this.connection, {
        cluster: "devnet",
        params: { limit: 20 },
      } as any);

      if (isExpired.value) return [];

      const validPools = pools.filter((p: any) => {
        if (!p.account) return false;
        const tX = p.account.tokenXMint.toString();
        const tY = p.account.tokenYMint.toString();
        return (
          (tX === inputMint && tY === outputMint) ||
          (tX === outputMint && tY === inputMint)
        );
      });

      console.log(
        `   [Meteora] Found ${validPools.length} matching pools (checking liquidity now...)`
      );
      const candidates: RouteQuote[] = [];

      for (const pool of validPools.slice(0, 3)) {
        if (isExpired.value) break;
        try {
          const dlmm = await DLMM.create(
            this.connection,
            new PublicKey(pool.publicKey),
            { cluster: "devnet" }
          );
          const binArrays = await dlmm.getBinArrayForSwap(false, 20);
          const inAmountBN = new BN(Math.floor(amount * 1_000_000_000));
          const quote = await dlmm.swapQuote(
            inAmountBN,
            false,
            new BN(10_000_000),
            binArrays
          );

          const outDecimal = Number(quote.outAmount) / 1_000_000_000;
          console.log(
            `      [Meteora] Pool ${pool.publicKey
              .toBase58()
              .slice(0, 6)}... : Quote ${outDecimal.toFixed(6)}`
          );

          candidates.push({
            dex: "meteora",
            price: outDecimal,
            outAmount: quote.outAmount,
            data: {
              poolAddress: pool.publicKey,
              quote,
              inAmountBN,
              inputMint,
              outputMint,
            },
          });
        } catch (e: any) {
          console.log(
            `      [Meteora] Pool ${pool.publicKey
              .toBase58()
              .slice(0, 6)}... Empty/Error: ${e.message}`
          );
          continue;
        }
      }
      return candidates;
    } catch (e) {
      return [];
    }
  }

  async getRaydiumCandidates(
    amount: number,
    inputMint: string,
    outputMint: string,
    isExpired: { value: boolean }
  ): Promise<RouteQuote[]> {
    console.log(`   [Raydium] Scanning AMM Pools...`);
    try {
      await this.initRaydium();
      const accounts = await this.connection.getProgramAccounts(
        RAYDIUM_PROGRAM_ID,
        { filters: [{ dataSize: 752 }] }
      );

      if (isExpired.value) return [];

      const matches = [];
      for (const acc of accounts) {
        const data = acc.account.data;
        const mintA = new PublicKey(data.subarray(400, 432)).toBase58();
        const mintB = new PublicKey(data.subarray(432, 464)).toBase58();
        if (
          (mintA === inputMint && mintB === outputMint) ||
          (mintA === outputMint && mintB === inputMint)
        ) {
          matches.push({ id: acc.pubkey.toBase58(), mintA, mintB });
        }
      }
      console.log(`   [Raydium] Found ${matches.length} active pools.`);

      const candidates: RouteQuote[] = [];
      for (const poolData of matches.slice(0, 3)) {
        if (isExpired.value) break;
        try {
          const poolInfo = await this.raydium!.liquidity.getRpcPoolInfo(
            poolData.id
          );

          if (!poolInfo || !poolInfo.baseMint || !poolInfo.quoteMint) continue;

          const amountIn = new BN(Math.floor(amount * 1_000_000_000));
          const poolKeys: any = {
            ...poolInfo,
            id: new PublicKey(poolData.id),
            programId: RAYDIUM_PROGRAM_ID,
            baseMint: poolInfo.baseMint,
            quoteMint: poolInfo.quoteMint,
          };

          const { amountOut } = await this.raydium!.liquidity.computeAmountOut({
            poolInfo: poolKeys,
            amountIn,
            mintIn: new PublicKey(inputMint),
            mintOut: new PublicKey(outputMint),
            slippage: 0.1,
          });

          const outDecimal = Number(amountOut) / 1_000_000_000;
          console.log(`      [Raydium] Quote: ${outDecimal.toFixed(6)}`);
          candidates.push({
            dex: "raydium",
            price: outDecimal,
            outAmount: amountOut,
            data: {
              pool: poolKeys,
              amountIn,
              minAmountOut: new BN(0),
              inputMint,
            },
          });
        } catch (e) {
          continue;
        }
      }
      return candidates;
    } catch (e) {
      return [];
    }
  }

  async executeMockSwap(
    amount: number,
    inputMint: string,
    outputMint: string
  ): Promise<{ txHash: string; price: number; dex: string }> {
    const quote = this.virtualPool.getQuote(amount, inputMint, outputMint);
    const mockTx = `mock_tx_${randomUUID().replace(/-/g, "")}`.substring(0, 64);

    console.log(`\n[Virtual AMM] Engaged Fallback Execution Protocol`);
    console.log(`   ──────────────────────────────────────────────────`);
    console.log(`   Math Model    : Constant Product (k = x * y)`);
    console.log(`   Liquidity K   : ${quote.k.toExponential(4)}`);
    console.log(`   Fee (0.3%)    : ${quote.fee.toFixed(6)}`);
    console.log(`   Price Impact  : ${quote.impact.toFixed(4)}%`);
    console.log(`   Execution Px  : ${quote.price.toFixed(6)}`);
    console.log(`   ──────────────────────────────────────────────────`);
    console.log(`   Constructing Virtual Transaction...`);

    await new Promise((resolve) => setTimeout(resolve, 2000));

    return { txHash: mockTx, price: quote.price, dex: "mock-engine" };
  }

  async executeSwap(
    orderId: string,
    amount: number,
    inputMint: string,
    outputMint: string
  ): Promise<{ txHash: string; price: number; dex: string }> {
    console.log(`\n[Router] Scanning liquidity for Order ${orderId}...`);

    const expired = { value: false };

    try {
      const [meteora, raydium] = await Promise.all([
        this.withTimeout(
          this.getMeteoraCandidates(amount, inputMint, outputMint, expired),
          5000
        ),
        this.withTimeout(
          this.getRaydiumCandidates(amount, inputMint, outputMint, expired),
          5000
        ),
      ]);

      if (!meteora && !raydium) expired.value = true;

      const safeMeteora = meteora || [];
      const safeRaydium = raydium || [];
      const allRoutes = [...safeMeteora, ...safeRaydium].sort((a, b) =>
        b.outAmount.sub(a.outAmount).toNumber()
      );

      if (allRoutes.length > 0) {
        console.log(
          `   Best Route: ${allRoutes[0].dex.toUpperCase()} @ ${allRoutes[0].price.toFixed(
            4
          )}`
        );
        console.log(
          `\nAttempting Execution via ${allRoutes[0].dex.toUpperCase()}...`
        );

        if (allRoutes[0].dex === "meteora")
          return await this.executeMeteora(allRoutes[0]);
        if (allRoutes[0].dex === "raydium")
          return await this.executeRaydium(allRoutes[0]);
      }
    } catch (e) {
      console.log("   Real execution logic failed.");
    }

    expired.value = true;
    console.log(
      "Real-time liquidity unreachable (Timeout/Congestion). Switching to Virtual AMM."
    );
    return await this.executeMockSwap(amount, inputMint, outputMint);
  }

  private withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
    return Promise.race([
      promise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
    ]);
  }

  private async executeMeteora(
    route: RouteQuote
  ): Promise<{ txHash: string; price: number; dex: string }> {
    const { poolAddress, inAmountBN, inputMint, outputMint } = route.data;
    const dlmm = await DLMM.create(
      this.connection,
      new PublicKey(poolAddress),
      { cluster: "devnet" }
    );

    await dlmm.refetchStates();
    const binArrays = await dlmm.getBinArrayForSwap(false, 20);
    const freshQuote = await dlmm.swapQuote(
      inAmountBN,
      false,
      new BN(10_000_000),
      binArrays
    );

    const swapTx = await dlmm.swap({
      inToken: new PublicKey(inputMint),
      outToken: new PublicKey(outputMint),
      inAmount: inAmountBN,
      minOutAmount: new BN(0),
      lbPair: dlmm.pubkey,
      user: this.wallet.publicKey,
      binArraysPubkey: freshQuote.binArraysPubkey,
    });

    const transaction = new Transaction();

    const priorityIx = await this.getDynamicPriorityFee();
    transaction.add(priorityIx);

    transaction.add(...swapTx.instructions);

    const latestBlockhash = await this.connection.getLatestBlockhash();
    transaction.recentBlockhash = latestBlockhash.blockhash;
    transaction.feePayer = this.wallet.publicKey;

    const signature = await this.connection.sendTransaction(
      transaction,
      [this.wallet],
      { skipPreflight: false }
    );
    await this.connection.confirmTransaction(
      { signature, ...latestBlockhash },
      "confirmed"
    );

    return { txHash: signature, price: route.price, dex: "meteora" };
  }

  private async executeRaydium(
    route: RouteQuote
  ): Promise<{ txHash: string; price: number; dex: string }> {
    if (!this.raydium) await this.initRaydium();
    const { pool, poolInfo, amountIn, minAmountOut, inputMint } = route.data;

    const { execute } = await this.raydium!.liquidity.swap({
      poolInfo: { ...pool, ...poolInfo },
      amountIn: amountIn,
      amountOut: minAmountOut,
      fixedSide: "in",
      inputMint: inputMint,
      txVersion: 0,
    });

    const result = await execute({ sendAndConfirm: true });
    return { txHash: result.txId, price: route.price, dex: "raydium" };
  }
}
