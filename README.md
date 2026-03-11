# Crypto Payment System with Moralis Streams

A real-time crypto payment system that lets merchants accept ETH payments on Ethereum Sepolia testnet. Uses Moralis Streams API for webhook-based transaction monitoring and the Moralis Wallet API as a fallback verification method.

## How It Works

### Payment Flow

```
1. Merchant enters wallet address + ETH amount
                    │
2. Server creates/reuses a Moralis Stream for that wallet
                    │
3. QR code is generated (ethereum: URI with address + amount)
                    │
4. Customer scans QR code and sends ETH from their wallet
                    │
5. Moralis detects the transaction on-chain
                    │
   ┌────────────────┴────────────────┐
   │                                 │
6a. Unconfirmed webhook fires  →  Status: DETECTED
   │                                 │
6b. Block confirmations pass  →  Status: CONFIRMING
   │                                 │
6c. Confirmed webhook fires   →  Status: COMPLETE
   │                                 │
   └─────── OR ──────────────────────┘
                    │
7. Fallback: merchant pastes tx hash → server calls Moralis Wallet API to verify
```

### Payment Statuses

| Status | Meaning |
|--------|---------|
| **Waiting** | Payment created, monitoring for incoming transactions |
| **Detected** | Unconfirmed transaction seen in the mempool/new block |
| **Confirming** | Transaction is in a block, waiting for on-chain confirmations |
| **Complete** | Transaction confirmed — payment is finalized |

### Stream Reuse

Streams are persistent and reused across payments. When a new payment is created:

1. Check if a stream already exists for that wallet address (local cache)
2. If not cached, query Moralis API for existing streams tagged `crypto-payments`
3. If a matching stream exists, add the address to it
4. If no stream exists, create a new one

This avoids hitting stream limits and reduces API calls.

## Architecture

```
Browser                    Express Server                Moralis
┌──────────────┐      ┌─────────────────────┐      ┌──────────────┐
│ Payment Form │─────>│ POST /api/payment   │─────>│ Streams API  │
│              │      │  - stream mgmt      │      │ PUT/POST     │
│ QR Code      │      │  - QR generation    │      │              │
│              │      │                     │      │              │
│ Status UI    │<─SSE─│ GET /api/:id/sse    │      │              │
│ (live)       │      │                     │<─────│ POST /webhook│
│              │      │                     │      │ (real-time)  │
│ Manual       │─────>│ POST /api/verify/:id│─────>│ Wallet API   │
│ Verify       │      │  - fallback check   │      │ (getTransaction)
└──────────────┘      └─────────────────────┘      └──────────────┘
```

**Key technologies:**
- **Moralis Streams API** — real-time blockchain event webhooks
- **Moralis Wallet API** — on-demand transaction lookup (fallback)
- **Server-Sent Events (SSE)** — push status updates to the browser
- **QR Code** — `ethereum:` URI for wallet apps to scan

## Setup

### Prerequisites

- Node.js 18+
- A Moralis API key ([get one free](https://admin.moralis.com/register))
- An ngrok tunnel (or any public URL) for receiving webhooks

### Install

```bash
npm install
```

### Configure

Edit the `.env` file:

```env
MORALIS_API_KEY=your_moralis_api_key_here
WEBHOOK_BASE_URL=your-ngrok-subdomain.ngrok-free.dev
```

The `WEBHOOK_BASE_URL` is the public hostname where Moralis sends webhook POST requests. If using ngrok:

```bash
ngrok http 3000
```

Then copy the hostname (without `https://`) into `WEBHOOK_BASE_URL`.

### Run

```bash
npm start
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/payment` | Create a new payment (wallet address + amount) |
| `GET` | `/api/payment/:id` | Get payment status by ID |
| `GET` | `/api/payment/:id/sse` | SSE stream for live status updates |
| `POST` | `/api/verify/:id` | Manually verify a payment with a tx hash |
| `POST` | `/webhook` | Moralis Streams webhook receiver |

### Create Payment Request

```json
POST /api/payment
{
  "walletAddress": "0x742d35Cc6634C0532925a3b844Bc9e7595f2bD18",
  "amountEth": "0.01"
}
```

### Create Payment Response

```json
{
  "paymentId": "550e8400-e29b-41d4-a716-446655440000",
  "walletAddress": "0x742d35cc6634c0532925a3b844bc9e7595f2bd18",
  "amountEth": 0.01,
  "amountWei": "10000000000000000",
  "qrCode": "data:image/png;base64,...",
  "status": "waiting"
}
```

### Manual Verification Request

```json
POST /api/verify/:paymentId
{
  "txHash": "0xabc123..."
}
```

## Demo Walkthrough

1. **Start the server** — `npm start` boots Express on port 3000
2. **Open the UI** — navigate to `http://localhost:3000`
3. **Enter payment details** — paste a Sepolia wallet address and an ETH amount (e.g. `0.01`)
4. **Click "Generate Payment"** — the server creates a Moralis Stream (or reuses one), then displays a QR code
5. **Send Sepolia ETH** — scan the QR with a wallet app (MetaMask mobile, etc.) or send manually to the displayed address
6. **Watch the status update live** — the status badge progresses through Waiting → Detected → Confirming → Complete as Moralis webhooks arrive
7. **Fallback option** — if webhooks don't fire, paste the transaction hash and click "Verify Manually" to confirm via the Moralis Wallet API

## Project Structure

```
moralis-payment-strems/
├── server.js          # Express backend — routes, stream mgmt, webhook handler
├── public/
│   └── index.html     # Frontend — payment form, QR display, live status
├── .env               # API key and webhook URL config
├── package.json       # Dependencies and scripts
└── README.md          # This file
```
