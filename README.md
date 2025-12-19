# Jupiter Swap

A standalone utility to swap tokens on Solana using Jupiter Aggregator API.

## Setup

1. Install dependencies:
```bash
npm install
```

2. Create a `.env` file (copy from `.env.example`):
```bash
cp .env.example .env
```

3. Configure your `.env` file:
```env
BASE_TOKEN_ADDRESS=So11111111111111111111111111111111111111112
QUOTE_TOKEN_ADDRESS=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
PRIVATE_KEY=your_base58_private_key_here
IN_AMOUNT=100000000
SLIPPAGE_BPS=50
```

## Environment Variables

- `BASE_TOKEN_ADDRESS`: Input token mint address (e.g., SOL: `So11111111111111111111111111111111111111112`)
- `QUOTE_TOKEN_ADDRESS`: Output token mint address (e.g., USDC: `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`)
- `PRIVATE_KEY`: Your wallet's private key in base58 format
- `IN_AMOUNT`: Amount to swap in smallest unit (e.g., for SOL: 100000000 = 0.1 SOL if 9 decimals)
- `SLIPPAGE_BPS`: Slippage tolerance in basis points (50 = 0.5%, 100 = 1%)
- `RPC_URL`: (Optional) Solana RPC endpoint (defaults to mainnet)

## Usage

### Development (TypeScript)
```bash
npm run dev
```

### Production (Compiled)
```bash
npm run build
npm start
```

### Direct Run
```bash
npm run swap
```

## How to Get Your Private Key

### From Phantom Wallet:
1. Open Phantom
2. Settings → Security & Privacy → Export Private Key
3. Copy the base58 encoded string

### From Solana CLI:
```bash
solana-keygen recover 'prompt://?full-path=/path/to/keypair.json'
```

## Example

Swap 0.1 SOL to USDC:
```env
BASE_TOKEN_ADDRESS=So11111111111111111111111111111111111111112
QUOTE_TOKEN_ADDRESS=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
IN_AMOUNT=100000000
SLIPPAGE_BPS=50
```

## Security Warning

⚠️ **NEVER commit your `.env` file to git!** It contains your private key.

The `.gitignore` file is configured to exclude `.env` files.

## Network

This project is configured for **Solana Mainnet** by default.

To use a different network, set the `RPC_URL` environment variable.

## License

MIT

